import AppKit
import Foundation
import WebKit
import os.log
import Security

private let serverLog = Logger(subsystem: "com.mdeditor.app", category: "ServerManager")

// MARK: - Errors and replies

nonisolated enum ServerError: LocalizedError {
    case didNotStart(String)
    case rejected(String)
    case connectionLost

    var errorDescription: String? {
        switch self {
        case .didNotStart(let detail):
            return "The Markdown Editor helper did not start.\n\(detail)"
        case .rejected(let message):
            return message
        case .connectionLost:
            return "The Markdown Editor helper stopped unexpectedly. It restarts automatically; try again."
        }
    }
}

nonisolated struct HelperReply {
    let status: Int
    let headers: [String: String]
    let body: Data
}

/// The kind of path the helper was handed: "file" or "dir".
struct OpenedPath: Sendable {
    let path: String
    let kind: String
}

// MARK: - XPC connection

/// Calls resume a continuation at most once, even if both the reply and the error handler fire.
private nonisolated final class OneShot<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<T, Error>?
    init(_ continuation: CheckedContinuation<T, Error>) { self.continuation = continuation }
    func succeed(_ value: T) { take()?.resume(returning: value) }
    func fail(_ error: Error) { take()?.resume(throwing: error) }
    private func take() -> CheckedContinuation<T, Error>? {
        lock.lock(); defer { lock.unlock() }
        let c = continuation
        continuation = nil
        return c
    }
}

/// The connection to `MDEditorHelper.xpc`.
///
/// launchd starts the service on the first message, keeps ONE instance for this app (so every tab
/// and file shares one server), and restarts it if it crashes. After a restart the new instance
/// has not been told its configuration yet, so `started` is cleared on interruption and the next
/// request re-sends it (`start` is idempotent).
private nonisolated final class HelperConnection: @unchecked Sendable {

    private let lock = NSLock()
    private var connection: NSXPCConnection?
    private var started = false
    private var generation = 0
    private var config: Data

    init(config: Data) { self.config = config }

    /// Replaces the config sent on the next start (and after a helper restart).
    func updateConfig(_ data: Data) {
        lock.lock()
        config = data
        lock.unlock()
    }

    // MARK: Connection management

    private func proxy(onError: @escaping @Sendable (Error) -> Void) throws -> MDHelperProtocol {
        lock.lock(); defer { lock.unlock() }
        let c: NSXPCConnection
        if let existing = connection {
            c = existing
        } else {
            c = NSXPCConnection(serviceName: mdHelperServiceName)
            c.remoteObjectInterface = NSXPCInterface(with: MDHelperProtocol.self)
            let gen = generation
            c.interruptionHandler = { [weak self] in
                Task { @MainActor in
                    serverLog.error("Helper connection interrupted; it will be restarted on the next request")
                }
                self?.markStopped(generation: gen, dropConnection: false)
            }
            c.invalidationHandler = { [weak self] in
                Task { @MainActor in
                    serverLog.error("Helper connection invalidated")
                }
                self?.markStopped(generation: gen, dropConnection: true)
            }
            c.resume()
            connection = c
            started = false
        }
        guard let proxy = c.remoteObjectProxyWithErrorHandler({ error in onError(error) }) as? MDHelperProtocol else {
            throw ServerError.didNotStart("Could not create the helper proxy.")
        }
        return proxy
    }

    private func markStopped(generation gen: Int, dropConnection: Bool) {
        lock.lock(); defer { lock.unlock() }
        guard gen == generation else { return }
        started = false
        if dropConnection {
            connection = nil
            generation += 1
        }
    }

    func invalidate() {
        lock.lock()
        let c = connection
        connection = nil
        started = false
        generation += 1
        lock.unlock()
        c?.invalidate()
    }

    private func isStarted() -> (Bool, Int, Data) {
        lock.lock(); defer { lock.unlock() }
        return (started && connection != nil, generation, config)
    }

    private func markStarted(generation gen: Int) {
        lock.lock(); defer { lock.unlock() }
        if gen == generation { started = true }
    }

    // MARK: Calls

    func ensureStarted() async throws {
        let (alreadyStarted, gen, cfg) = isStarted()
        if alreadyStarted { return }
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            let once = OneShot(cont)
            do {
                let p = try proxy { _ in once.fail(ServerError.connectionLost) }
                p.start(config: cfg) { [self] message in
                    if let message {
                        once.fail(ServerError.didNotStart(message))
                    } else {
                        markStarted(generation: gen)
                        once.succeed(())
                    }
                }
            } catch {
                once.fail(error)
            }
        }
    }

    /// One request. A request that never reached a healthy service (crash / restart in between)
    /// is repeated once when it is a plain read; writes are never repeated silently.
    func send(method: String, target: String, headers: [String: String], body: Data?) async throws -> HelperReply {
        do {
            return try await sendOnce(method: method, target: target, headers: headers, body: body)
        } catch ServerError.connectionLost where method == "GET" || method == "HEAD" {
            Task { @MainActor in
                serverLog.error("Repeating \(method, privacy: .public) \(target, privacy: .private) after a helper restart")
            }
            return try await sendOnce(method: method, target: target, headers: headers, body: body)
        }
    }

    private func sendOnce(method: String, target: String, headers: [String: String], body: Data?) async throws -> HelperReply {
        try await ensureStarted()
        var sent = headers
        sent["Host"] = ServerManager.host
        let meta = try JSONSerialization.data(withJSONObject: ["method": method, "target": target, "headers": sent])
        let payload = body ?? Data()
        return try await withCheckedThrowingContinuation { (cont: CheckedContinuation<HelperReply, Error>) in
            let once = OneShot(cont)
            do {
                let p = try proxy { _ in once.fail(ServerError.connectionLost) }
                p.handle(meta: meta, body: payload) { status, headerData, bodyData, error in
                    if let error { once.fail(ServerError.rejected(error)); return }
                    let parsed = (try? JSONSerialization.jsonObject(with: headerData)) as? [String: String] ?? [:]
                    once.succeed(HelperReply(status: status, headers: parsed, body: bodyData))
                }
            } catch {
                once.fail(error)
            }
        }
    }
}

// MARK: - ServerManager

/// The editor's server is the Rust core running inside `MDEditorHelper.xpc` (a native XPC
/// service). There is no TCP port, no socket file and no child process to babysit:
///
/// - The page is loaded as `mdeditor://app/`; every request goes `LocalSchemeHandler` ->
///   `forward` -> XPC -> Rust router -> back.
/// - ONE service instance serves every tab and file; launchd starts it on demand, restarts it
///   after a crash and ends it when this app quits.
/// - The OS file dialogs (open / save as) are shown here, by AppKit. The result is handed to
///   Rust together with a private token that the web page never sees (see `forward`).
final class ServerManager {

    static let shared = ServerManager()

    /// Page URL: `mdeditor://app/`. `host` is also the Host header the Rust core expects.
    nonisolated static let scheme = "mdeditor"
    nonisolated static let host = "app"

    typealias Reply = HelperReply

    /// Random per launch. Only this app (never the web page) can report a dialog result.
    private let nativeToken: String
    private let helper: HelperConnection

    private init() {
        var bytes = [UInt8](repeating: 0, count: 32)
        let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        if status != errSecSuccess { bytes = (0..<32).map { _ in UInt8.random(in: 0...255) } }
        let token = bytes.map { String(format: "%02x", $0) }.joined()
        nativeToken = token

        helper = HelperConnection(config: Self.configData(nativeToken: token, excludedNames: []))
    }

    private static func configData(nativeToken: String, excludedNames: [String]) -> Data {
        // Same scope as before: the home folder plus external drives.
        let config: [String: Any] = [
            "root": NSHomeDirectory(),
            "extra_roots": ["/Volumes"],
            "home": NSHomeDirectory(),
            "native_token": nativeToken,
            "excluded_names": excludedNames,
        ]
        return (try? JSONSerialization.data(withJSONObject: config)) ?? Data()
    }

    /// Remembers the Global Exclude list for the next helper start without starting it yet.
    func configureExcludedNames(_ names: [String]) {
        let cleaned = Self.cleanExcludedNames(names)
        helper.updateConfig(Self.configData(nativeToken: nativeToken, excludedNames: cleaned))
    }

    /// Pushes the Global Exclude list to the helper and remembers it for restarts.
    func setExcludedNames(_ names: [String]) async {
        let cleaned = Self.cleanExcludedNames(names)
        configureExcludedNames(cleaned)
        let body = try? JSONSerialization.data(withJSONObject: ["names": cleaned])
        _ = try? await helper.send(
            method: "POST",
            target: "/api/exclude",
            headers: ["X-MD-Editor": "1", "Content-Type": "application/json"],
            body: body
        )
    }

    private static func cleanExcludedNames(_ names: [String]) -> [String] {
        var seen = Set<String>()
        var out: [String] = []
        for raw in names {
            let name = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !name.isEmpty, name != ".", name != "..",
                  !name.contains("/"), !name.contains("\\") else { continue }
            if seen.insert(name).inserted { out.append(name) }
        }
        return out
    }

    // MARK: - Lifecycle

    /// Returns once the service is running and configured. Safe to call from every tab at once.
    func ensureRunning() async throws {
        try await helper.ensureStarted()
    }

    func stop() {
        helper.invalidate()
    }

    // MARK: - Requests

    /// Forwards a request of the web page (`mdeditor://app/...`) to the Rust core.
    func forward(_ request: URLRequest) async throws -> Reply {
        guard let url = request.url else { throw URLError(.badURL) }
        let method = request.httpMethod ?? "GET"
        var target = url.path(percentEncoded: true)
        if target.isEmpty { target = "/" }
        if let query = url.query(percentEncoded: true) { target += "?" + query }

        // The page must never be able to present the dialog token or pick its own Host.
        var headers = request.allHTTPHeaderFields ?? [:]
        for key in headers.keys where ["x-md-native", "host"].contains(key.lowercased()) {
            headers[key] = nil
        }
        let body = Self.bodyData(of: request)

        let isPage = headers.contains { $0.key.lowercased() == "x-md-editor" && $0.value == "1" }
        if method == "POST", isPage, url.path == "/api/pick" || url.path == "/api/picksave" {
            return try await dialog(path: url.path, headers: headers, body: body)
        }
        return try await helper.send(method: method, target: target, headers: headers, body: body)
    }

    /// `/api/pick` and `/api/picksave`: show the AppKit panel, then tell Rust what was chosen.
    /// The JSON the page receives is exactly what the old in-process dialog produced.
    private func dialog(path: String, headers: [String: String], body: Data?) async throws -> Reply {
        let page = (body.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]) ?? [:]
        var payload: [String: Any] = [:]
        if path == "/api/pick" {
            if let chosen = await NativePanels.chooseFileToOpen() { payload["chosen"] = chosen }
        } else {
            let name = (page["name"] as? String).map { ($0 as NSString).lastPathComponent } ?? ""
            if let chosen = await NativePanels.chooseSaveLocation(suggestedName: name.isEmpty ? "untitled.md" : name) {
                payload["chosen"] = chosen
            }
            if let ext = page["ext"] as? String { payload["ext"] = ext }
        }
        var sent = headers
        sent["X-MD-Native"] = nativeToken
        return try await helper.send(method: "POST", target: path, headers: sent,
                                     body: try JSONSerialization.data(withJSONObject: payload))
    }

    /// WebKit hands POST bodies over as a stream, `httpBody` is usually nil for scheme requests.
    private static func bodyData(of request: URLRequest) -> Data? {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return nil }
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 16 * 1024)
        while stream.hasBytesAvailable {
            let n = stream.read(&buffer, maxLength: buffer.count)
            if n <= 0 { break }
            data.append(contentsOf: buffer[0..<n])
        }
        return data
    }

    private func post(_ target: String, json: [String: Any]) async throws -> Reply {
        try await helper.send(method: "POST", target: target,
                              headers: ["X-MD-Editor": "1", "Content-Type": "application/json"],
                              body: try JSONSerialization.data(withJSONObject: json))
    }

    /// Tells the helper the user opened this path (Finder / drop / panel). The helper decides whether
    /// it is a file (and approves it) or a folder (which still needs `registerProject` to be approved).
    func open(_ path: String) async throws -> OpenedPath {
        let reply = try await post("/api/open", json: ["path": path])
        let json = try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]
        guard json?["ok"] as? Bool == true, let abs = json?["path"] as? String else {
            throw ServerError.rejected((json?["error"] as? String) ?? "Unexpected response from the helper")
        }
        return OpenedPath(path: abs, kind: (json?["kind"] as? String) ?? "file")
    }

    /// Registers a project folder chosen by the user in the native Open panel. The helper only
    /// accepts this with the app's private native token (the web page cannot approve folders).
    func registerProject(_ path: String) async throws -> String {
        let body = try JSONSerialization.data(withJSONObject: ["path": path])
        let reply = try await helper.send(
            method: "POST",
            target: "/api/project/open",
            headers: [
                "X-MD-Editor": "1",
                "Content-Type": "application/json",
                "X-MD-Native": nativeToken,
            ],
            body: body
        )
        let json = try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]
        guard reply.status == 200, json?["ok"] as? Bool == true, let abs = json?["path"] as? String else {
            throw ServerError.rejected((json?["error"] as? String) ?? "Unexpected response from the helper")
        }
        return abs
    }

    /// File-type icon from the helper's `devicons` crate. Nil on any failure (helper busy or
    /// restarting): the tab then shows its plain document symbol.
    func fileIcon(name: String, dark: Bool) async -> FileIconInfo? {
        guard let reply = try? await post("/api/fileicon", json: ["name": name, "dark": dark]),
              reply.status == 200,
              let json = try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any],
              let glyph = json["glyph"] as? String, let hex = json["color"] as? String
        else { return nil }
        return FileIconInfo(glyph: glyph, hex: hex)
    }
}

/// Serves `mdeditor://app/...` by forwarding each request to the Rust core over XPC.
nonisolated struct LocalSchemeHandler: URLSchemeHandler {
    func reply(for request: URLRequest) -> some AsyncSequence<URLSchemeTaskResult, any Error> {
        AsyncThrowingStream<URLSchemeTaskResult, any Error> { continuation in
            let task = Task {
                do {
                    let reply = try await ServerManager.shared.forward(request)
                    guard let url = request.url,
                          let response = HTTPURLResponse(url: url, statusCode: reply.status,
                                                         httpVersion: "HTTP/1.1", headerFields: reply.headers)
                    else { throw URLError(.badServerResponse) }
                    continuation.yield(.response(response))
                    if !reply.body.isEmpty { continuation.yield(.data(reply.body)) }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }
}
