import Foundation
import os.log

private let helperLog = Logger(subsystem: "com.mdeditor.app", category: "Helper")

/// Bridges XPC calls to the Rust core (`md_init` / `md_request`, see md_editor.h).
///
/// Requests run on a small concurrent queue: a slow request (a large file, a diff) never blocks
/// the next one, but there is a hard cap on how many run at once, so a misbehaving page cannot
/// pile up threads.
final class MDHelper: NSObject, MDHelperProtocol, @unchecked Sendable {

    static let shared = MDHelper()

    private let queue: OperationQueue = {
        let q = OperationQueue()
        q.name = "com.mdeditor.app.helper.requests"
        q.maxConcurrentOperationCount = 8
        q.qualityOfService = .userInitiated
        return q
    }()

    func start(config: Data, reply: @escaping @Sendable (String?) -> Void) {
        queue.addOperation {
            let code: Int32 = config.withUnsafeBytes { (raw: UnsafeRawBufferPointer) -> Int32 in
                md_init(raw.bindMemory(to: UInt8.self).baseAddress, raw.count)
            }
            if code == 0 {
                reply(nil)
            } else {
                helperLog.error("sturdy_init failed with code \(code, privacy: .public)")
                reply("The editor core did not start (code \(code)).")
            }
        }
    }

    func handle(meta: Data, body: Data, reply: @escaping @Sendable (Int, Data, Data, String?) -> Void) {
        queue.addOperation {
            var out = MdResponse()
            let code: Int32 = meta.withUnsafeBytes { (m: UnsafeRawBufferPointer) -> Int32 in
                body.withUnsafeBytes { (b: UnsafeRawBufferPointer) -> Int32 in
                    md_request(m.bindMemory(to: UInt8.self).baseAddress, m.count,
                               b.bindMemory(to: UInt8.self).baseAddress, b.count, &out)
                }
            }
            defer { md_response_free(&out) }

            guard code == 0 else {
                helperLog.error("sturdy_request failed with code \(code, privacy: .public)")
                reply(0, Data(), Data(), "The editor core could not handle the request (code \(code)).")
                return
            }
            // Copy out of Rust-owned memory before md_response_free runs.
            let headers = out.headers.len > 0 ? Data(bytes: out.headers.ptr, count: out.headers.len) : Data()
            let payload = out.body.len > 0 ? Data(bytes: out.body.ptr, count: out.body.len) : Data()
            reply(Int(out.status), headers, payload, nil)
        }
    }
}
