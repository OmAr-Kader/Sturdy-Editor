import UniformTypeIdentifiers
import SwiftUI
import WebKit
import AppKit
import Observation
import os.log

private let browserLog = Logger(subsystem: "com.mdeditor.app", category: "BrowserTab")

/// One editor tab.
///
/// A tab is a lightweight record (id, last known title, last known state). The selected tab and a
/// few recently used tabs own a live `WebPage`; every other tab has `page == nil` and costs no
/// web-content process at all. The Max loaded tabs setting bounds how many pages stay alive, which
/// is what keeps memory flat however many files are open.
///
/// Each tab loads `/?tab=<uuid>`. The editor namespaces its cached draft / name / view / link by
/// that id, so a tab that is re-created (after being in the background, or after a relaunch) finds
/// its draft, name and file link exactly as they were.
@Observable
final class BrowserTab: NSObject, Identifiable {

    /// Stable id: used for SwiftUI identity, restoring tabs, and the editor's per-tab cache.
    let uuid: String
    var id: String { uuid }

    /// NavigationDeciding/DialogPresenting must be supplied at WebPage init time, so `self` can't
    /// be passed directly — these forwarders hand every callback back to this tab.
    private let navigationForwarder = NavigationForwarder()
    private let dialogForwarder = DialogForwarder()

    /// The live page, or nil while this tab is in the background.
    private(set) var page: WebPage?
    var isLive: Bool { page != nil }

    private(set) var loadFailed: Bool = false
    private(set) var loadError: String?

    /// File this tab was opened with (absolute path as the server knows it). Duplicate detection
    /// while the page is not live or still booting; the page itself is the source of truth.
    private(set) var openedFile: String?
    /// Handed to the page once (`?open=1&file=`); a later re-creation must not re-open it.
    private var pendingOpenFile: String?
    /// Project folder this tab is showing (absolute path), if any.
    private(set) var projectPath: String?
    private var pendingProjectPath: String?
    /// One-shot draft clone source for "Open in new tab" (the source tab's client id).
    private var pendingCloneFrom: String?
    /// One-shot folder to reveal/expand in the project tree.
    private var pendingRevealPath: String?
    /// The tab list owner, so page messages can create/update tabs.
    weak var viewModel: BrowserViewModel?

    /// What the editor looked like when the page was last alive.
    private struct Snapshot {
        var title: String
        var linkPath: String?
        var projectPath: String?
        var isBlank = false
    }
    private var snapshot: Snapshot

    var isFindBarVisible: Bool = false
    var findQuery: String = ""
    private(set) var findHasNoMatch: Bool = false

    /// True while a file is being dragged over the page (shows the native drop overlay).
    var fileDragActive: Bool = false

    var title: String {
        if let t = page?.title, !t.isEmpty { return t }
        return snapshot.title
    }
    /// Title without the unsaved-changes bullet, e.g. "README.md". Used for the file-type icon.
    var fileName: String { title.hasPrefix("• ") ? String(title.dropFirst(2)) : title }
    var isLoading: Bool { page?.isLoading ?? false }

    /// The editor prefixes the document title with "• " while there are unsaved changes.
    var hasUnsavedChanges: Bool { title.hasPrefix("• ") }

    private var loadTrackingTask: Task<Void, Never>?
    private var suspendGeneration = 0

    /// Watches the live page for a killed web-content process (crash, memory pressure).
    private var crashWatchTask: Task<Void, Never>?
    private var recentCrashes: [Date] = []

    init(uuid: String = UUID().uuidString, openFile: String? = nil, title: String? = nil, linkPath: String? = nil, projectPath: String? = nil, cloneFrom: String? = nil, reveal: String? = nil) {
        self.uuid = uuid
        self.openedFile = openFile
        self.pendingOpenFile = openFile
        self.projectPath = projectPath
        self.pendingProjectPath = projectPath
        self.pendingCloneFrom = cloneFrom
        self.pendingRevealPath = reveal
        let fallbackTitle = openFile.map { ($0 as NSString).lastPathComponent }
            ?? projectPath.map { ($0 as NSString).lastPathComponent }
            ?? "Markdown Editor"
        self.snapshot = Snapshot(
            title: title ?? fallbackTitle,
            linkPath: linkPath ?? openFile,
            projectPath: projectPath
        )
        super.init()
        navigationForwarder.tab = self
        dialogForwarder.tab = self
        // No page yet: BrowserViewModel activates the selected tab.
    }

    deinit {
        browserLog.debug("BrowserTab deinit: \(self.uuid, privacy: .public)")
    }

    // MARK: - Live page lifecycle

    /// Creates the page if the tab does not have one (idempotent).
    func activate() {
        suspendGeneration += 1                     // cancels a suspension that is still capturing state
        guard page == nil else { return }

        var configuration = WebPage.Configuration()
        configuration.allowsAirPlayForMediaPlayback = false
        // One shared persistent store: theme and per-tab drafts live in its localStorage.
        configuration.websiteDataStore = .default()
        configuration.allowsInlinePredictions = true
        

        // The editor is served by the Rust core in MDEditorHelper.xpc over XPC, never over TCP (see ServerManager).
        if let scheme = URLScheme(ServerManager.scheme) {
            configuration.urlSchemeHandlers[scheme] = LocalSchemeHandler()
        }

        // Native drag & drop bridge (see FileDrop.swift).
        let controller = configuration.userContentController
        controller.addUserScript(WKUserScript(source: dragBridgeScript, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        controller.add(DragMessageHandler { [weak self] in self?.fileDragActive = true }, name: dragMessageName)
        // Project tree / tab bridge (open in new tab, path renamed/deleted).
        controller.add(ProjectMessageHandler { [weak self] message in self?.handleProjectMessage(message) }, name: projectMessageName)

        page = WebPage(
            configuration: configuration,
            navigationDecider: navigationForwarder,
            dialogPresenter: dialogForwarder
        )
        if let page { watchForCrash(page) }
        start()
    }

    /// `WebPage.navigations` reports every navigation of the page and fails with
    /// `.webContentProcessTerminated` when the web-content process dies. The page is then blank and
    /// nothing reloads it, so it is re-created here: the editor restores the draft it saved in web
    /// storage (same `?tab=` id). Gives up after 3 crashes within 30 s (no endless reload loop) and
    /// shows the normal "Try Again" screen instead.
    private func watchForCrash(_ watched: WebPage) {
        crashWatchTask?.cancel()
        crashWatchTask = Task { [weak self, weak watched] in
            guard let watched else { return }
            do {
                for try await _ in watched.navigations {
                    if Task.isCancelled { return }
                }
            } catch WebPage.NavigationError.webContentProcessTerminated {
                guard !Task.isCancelled else { return }
                self?.recoverFromCrash(of: watched)
            } catch {
                // Any other failure is a failed navigation, handled where it was started.
            }
        }
    }

    private func recoverFromCrash(of crashed: WebPage) {
        guard page === crashed else { return }       // tab was suspended / closed meanwhile
        let now = Date()
        recentCrashes = recentCrashes.filter { now.timeIntervalSince($0) < 30 } + [now]
        browserLog.error("Web content process terminated (tab \(self.uuid, privacy: .public), \(self.recentCrashes.count) recent)")
        tearDownPage()
        if recentCrashes.count >= 3 {
            loadFailed = true
            loadError = "The page keeps crashing."
            return
        }
        activate()
    }

    /// Frees the page (and with it the tab's web-content process). The editor's draft is written to
    /// web storage first, and the state other code needs (title, file, blank?) is remembered.
    /// `isSelected` is checked after the async capture: if the tab was selected again meanwhile,
    /// nothing is torn down.
    func suspend(unless isSelected: @escaping () -> Bool) async {
        guard let live = page else { return }
        // Never tear down a page mid-navigation: the file handover / boot would be lost. Wait a
        // bounded moment for the load to finish; if it is still loading, keep the page alive and
        // let a later tab switch retry the suspension.
        for _ in 0..<50 where live.isLoading {
            if isSelected() { return }
            try? await Task.sleep(for: .milliseconds(100))
        }
        if live.isLoading { return }
        if (try? await live.callJavaScript(
            "return window.mdEditorCanSuspend ? window.mdEditorCanSuspend() : true"
        )) as? Bool == false {
            return
        }
        let generation = suspendGeneration
        let captured = await capture(from: live)
        guard generation == suspendGeneration, page === live, !isSelected() else { return }
        snapshot = captured
        tearDownPage()
    }

    /// Final cleanup when the tab is closed.
    func invalidate() {
        suspendGeneration += 1
        tearDownPage()
    }

    private func tearDownPage() {
        crashWatchTask?.cancel()
        crashWatchTask = nil
        loadTrackingTask?.cancel()
        loadTrackingTask = nil
        page?.stopLoading()
        page = nil
        fileDragActive = false
        isFindBarVisible = false
        findQuery = ""
    }

    /// Flushes the editor's debounced draft save, then reads what the rest of the app needs.
    private func capture(from live: WebPage) async -> Snapshot {
        var s = snapshot
        if !live.title.isEmpty { s.title = live.title }
        if !live.isLoading {
            _ = try? await live.callJavaScript("return window.mdEditorFlush ? await window.mdEditorFlush() : true")
            do {
                let result = try await live.callJavaScript(
                    "return window.mdEditorLinkPath ? window.mdEditorLinkPath() : null"
                )
                if let path = result as? String, !path.isEmpty {
                    s.linkPath = path
                } else {
                    s.linkPath = nil
                }
            } catch {
                // A transient JS failure must not erase the remembered link (duplicate detection
                // and relaunch restore rely on it).
            }
            do {
                let blank = try await live.callJavaScript(
                    "return window.mdEditorIsBlank ? await window.mdEditorIsBlank() : false"
                )
                s.isBlank = (blank as? Bool) == true
            } catch {
                // Keep the previous value.
            }
        }
        return s
    }

    // MARK: - Loading

    private func start() {
        guard let page else { return }
        loadFailed = false
        loadError = nil
        loadTrackingTask?.cancel()
        loadTrackingTask = Task { [weak self, weak page] in
            guard let self, let page else { return }
            do {
                try await ServerManager.shared.ensureRunning()
                if Task.isCancelled { return }
                guard let url = self.makeURL() else { return }
                for try await _ in page.load(URLRequest(url: url)) {
                    if Task.isCancelled { return }
                }
                if !Task.isCancelled {
                    self.applyTheme(self.viewModel?.theme ?? .system)
                }
            } catch WebPage.NavigationError.pageClosed {
                // Tab closed mid-navigation.
            } catch {
                browserLog.error("Load failed: \(error.localizedDescription, privacy: .public)")
                self.loadFailed = true
                self.loadError = error.localizedDescription
            }
        }
    }

    /// Identifies this app launch to the editor page. Cached undo/redo history is scoped to this id,
    /// so a new launch starts with fresh history instead of restoring the previous run's.
    private static let editorSessionID = UUID().uuidString

    private func makeURL() -> URL? {
        var s = "\(ServerManager.scheme)://\(ServerManager.host)/?tab=\(uuid)&session=\(Self.editorSessionID)"
        s += "&theme=\((viewModel?.theme ?? .system).rawValue)"
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))
        func encode(_ value: String) -> String {
            value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
        }
        if let project = pendingProjectPath ?? projectPath {
            pendingProjectPath = nil
            s += "&project=\(encode(project))"
        }
        if let file = pendingOpenFile {
            pendingOpenFile = nil                    // only the first load opens it
            s += "&open=1&file=\(encode(file))"
        }
        if let clone = pendingCloneFrom {
            pendingCloneFrom = nil
            s += "&cloneFrom=\(encode(clone))"
        }
        if let reveal = pendingRevealPath {
            pendingRevealPath = nil
            s += "&reveal=\(encode(reveal))"
        }
        return URL(string: s)
    }

    /// Pushes the current Theme setting into the live page without reloading it.
    /// `NSApp.appearance` already reflects the chosen theme (or the system appearance for
    /// "System"), so `effectiveAppearance` is the single resolved light/dark value — read on the
    /// main actor, because that is where AppKit state lives.
    func applyTheme(_ theme: AppTheme) {
        guard let page, !page.isLoading else { return }
        Task { @MainActor [weak page] in
            let isDark = NSApplication.shared.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            _ = try? await page?.callJavaScript(
                "if (window.mdEditorSetTheme) window.mdEditorSetTheme(theme, isDark); return true",
                arguments: ["theme": theme.rawValue, "isDark": isDark]
            )
        }
    }

    func reload() {
        // A reload must not re-open the file handed over at creation; the page already linked it.
        if page == nil { activate() }
        else if loadFailed { start() }
        else { page?.reload() }
    }

    func stop() { page?.stopLoading() }

    // MARK: - Page bridge

    /// Absolute path of the file linked in the editor right now (nil: unlinked, or page not ready).
    func currentFilePath() async -> String? {
        guard let page else { return snapshot.linkPath }
        for _ in 0..<20 where page.isLoading {            // wait for a booting page, up to 2 s
            try? await Task.sleep(for: .milliseconds(100))
        }
        let result = try? await page.callJavaScript(
            "return window.mdEditorLinkPath ? window.mdEditorLinkPath() : null"
        )
        return result as? String
    }

    /// True for an untouched new document: not linked to a file, not edited, still the sample text.
    func isBlankDocument() async -> Bool {
        guard let page else { return snapshot.isBlank }
        for _ in 0..<20 where page.isLoading {
            try? await Task.sleep(for: .milliseconds(100))
        }
        let result = try? await page.callJavaScript(
            "return window.mdEditorIsBlank ? await window.mdEditorIsBlank() : false"
        )
        return result as? Bool == true
    }

    /// Loads `path` (already approved with the helper, see `ServerManager.registerFile`) into this
    /// tab's editor in place, replacing whatever it shows. Works on the identity of the tab, not on
    /// a new one: its position, id and per-tab cache stay as they are.
    func openFile(_ path: String) async {
        openedFile = path
        snapshot.linkPath = path
        snapshot.title = (path as NSString).lastPathComponent
        snapshot.isBlank = false

        // Suspended (background) tab: the next activation opens it through `?open=1&file=`.
        guard page != nil else { pendingOpenFile = path; return }

        // The page defines `mdEditorOpenFile` only once it has finished booting (link restored,
        // server found), so wait for that instead of racing the boot sequence.
        for _ in 0..<100 {
            guard let live = page else { pendingOpenFile = path; return }
            if !live.isLoading,
               (try? await live.callJavaScript("return typeof window.mdEditorOpenFile === 'function'")) as? Bool == true {
                _ = try? await live.callJavaScript("return await window.mdEditorOpenFile(path)", arguments: ["path": path])
                return
            }
            try? await Task.sleep(for: .milliseconds(100))
        }
        // The editor never became ready (e.g. the helper failed to start): load it fresh, with the file.
        pendingOpenFile = path
        start()
    }

    /// Loads `projectPath` (already approved with the helper, see `ServerManager.registerProject`)
    /// into this tab's editor, showing the project tree sidebar.
    func openProject(_ path: String) async {
        projectPath = path
        snapshot.projectPath = path
        snapshot.title = (path as NSString).lastPathComponent
        guard page != nil else { pendingProjectPath = path; return }
        for _ in 0..<100 {
            guard let live = page else { pendingProjectPath = path; return }
            if !live.isLoading,
               (try? await live.callJavaScript("return typeof window.mdEditorOpenProject === 'function'")) as? Bool == true {
                _ = try? await live.callJavaScript("return await window.mdEditorOpenProject(path)", arguments: ["path": path])
                return
            }
            try? await Task.sleep(for: .milliseconds(100))
        }
        pendingProjectPath = path
        start()
    }

    /// Refreshes the project tree from disk when the tab/app becomes active again.
    func refreshProjectTree() async {
        guard let page, !page.isLoading else { return }
        _ = try? await page.callJavaScript(
            "return window.mdEditorRefreshProject ? window.mdEditorRefreshProject() : false"
        )
    }

    /// Checks the linked file on disk when the tab/app becomes active again.
    func checkDiskForChanges() async {
        guard let page, !page.isLoading else { return }
        _ = try? await page.callJavaScript(
            "return window.mdEditorCheckDisk ? await window.mdEditorCheckDisk() : false"
        )
    }

    // MARK: - Project / path updates from the page

    private func handleProjectMessage(_ message: Any) {
        guard let body = message as? [String: Any] else { return }
        Task { @MainActor [weak self] in
            guard let self else { return }
            self.viewModel?.handleProjectMessage(body, from: self)
        }
    }

    private func mappedPath(_ path: String, old: String, new: String, isDir: Bool) -> String? {
        if path == old { return new }
        if isDir && path.hasPrefix(old + "/") { return new + String(path.dropFirst(old.count)) }
        return nil
    }

    private func matchesPath(_ path: String, target: String, isDir: Bool) -> Bool {
        path == target || (isDir && path.hasPrefix(target + "/"))
    }

    /// Keeps this tab's remembered paths in step after a rename in the project tree.
    func applyPathRename(old: String, new: String, isDir: Bool) async {
        if let p = projectPath, let m = mappedPath(p, old: old, new: new, isDir: isDir) {
            projectPath = m
            snapshot.projectPath = m
        }
        if let p = snapshot.projectPath, let m = mappedPath(p, old: old, new: new, isDir: isDir) {
            snapshot.projectPath = m
        }
        if let p = snapshot.linkPath, let m = mappedPath(p, old: old, new: new, isDir: isDir) {
            snapshot.linkPath = m
        }
        if let p = openedFile, let m = mappedPath(p, old: old, new: new, isDir: isDir) {
            openedFile = m
        }
        if let p = pendingOpenFile, let m = mappedPath(p, old: old, new: new, isDir: isDir) {
            pendingOpenFile = m
        }
        if let p = pendingProjectPath, let m = mappedPath(p, old: old, new: new, isDir: isDir) {
            pendingProjectPath = m
        }
        if let p = pendingRevealPath, let m = mappedPath(p, old: old, new: new, isDir: isDir) {
            pendingRevealPath = m
        }
        guard let page else { return }
        _ = try? await page.callJavaScript(
            "return window.mdEditorPathRenamed ? window.mdEditorPathRenamed(oldPath, newPath, isDir) : false",
            arguments: ["oldPath": old, "newPath": new, "isDir": isDir]
        )
    }

    /// Keeps this tab's remembered paths in step after a file/folder was moved to Trash.
    func applyPathDeleted(path: String, isDir: Bool) async {
        if let p = projectPath, matchesPath(p, target: path, isDir: isDir) {
            projectPath = nil
            snapshot.projectPath = nil
        }
        if let p = snapshot.projectPath, matchesPath(p, target: path, isDir: isDir) {
            snapshot.projectPath = nil
        }
        if let p = snapshot.linkPath, matchesPath(p, target: path, isDir: isDir) {
            snapshot.linkPath = nil
        }
        if let p = openedFile, matchesPath(p, target: path, isDir: isDir) {
            openedFile = nil
        }
        if let p = pendingOpenFile, matchesPath(p, target: path, isDir: isDir) {
            pendingOpenFile = nil
        }
        if let p = pendingProjectPath, matchesPath(p, target: path, isDir: isDir) {
            pendingProjectPath = nil
        }
        if let p = pendingRevealPath, matchesPath(p, target: path, isDir: isDir) {
            pendingRevealPath = nil
        }
        guard let page else { return }
        _ = try? await page.callJavaScript(
            "return window.mdEditorPathDeleted ? window.mdEditorPathDeleted(path, isDir) : false",
            arguments: ["path": path, "isDir": isDir]
        )
    }

    /// Removes this tab's cached draft from web storage. Called when the user closes the tab.
    /// Needs a live page (storage is reached through one); a background tab is woken for it.
    func clearStoredState() async {
        if page == nil { activate() }
        guard let page else { return }
        for _ in 0..<50 where page.isLoading {
            try? await Task.sleep(for: .milliseconds(100))
        }
        // Persist the caret before the page is torn down (the debounce timer may not have fired).
        _ = try? await page.callJavaScript("return window.mdEditorSaveCursor ? await window.mdEditorSaveCursor() : true")
        _ = try? await page.callJavaScript(
            "if (window.mdEditorDropHistory) window.mdEditorDropHistory(); return true"
        )
        _ = try? await page.callJavaScript(
            """
            const suffix = '.' + tab;
            for (const k of Object.keys(localStorage)) { if (k.endsWith(suffix)) localStorage.removeItem(k); }
            return true
            """,
            arguments: ["tab": uuid]
        )
    }

    /// Flushes the page's draft and last caret position before the app terminates.
    func flushForTermination() async {
        guard let page, !page.isLoading else { return }
        _ = try? await page.callJavaScript("return window.mdEditorFlush ? await window.mdEditorFlush() : true")
    }

    /// Last known title / linked file, for restoring the tab strip after a relaunch.
    var rememberedTitle: String { title }
    var rememberedLinkPath: String? { snapshot.linkPath }
    var rememberedProjectPath: String? { snapshot.projectPath ?? projectPath }

    // MARK: - Undo / Redo

    /// Runs the page's own undo/redo. CodeMirror keeps the history (WebKit's own stack is empty
    /// because the editor applies every edit itself), so the app routes ⌘Z / ⌘⇧Z here.
    func performUndo() {
        Task { _ = try? await page?.callJavaScript("return window.mdEditorUndo ? window.mdEditorUndo() : false") }
    }

    func performRedo() {
        Task { _ = try? await page?.callJavaScript("return window.mdEditorRedo ? window.mdEditorRedo() : false") }
    }

// MARK: - Find in page

    func showFindBar() { isFindBarVisible = true }

    func hideFindBar() {
        isFindBarVisible = false
        findQuery = ""
        findHasNoMatch = false
        clearFindHighlight()
    }

    func performFind(backwards: Bool = false) {
        let query = findQuery
        guard !query.isEmpty else {
            findHasNoMatch = false
            clearFindHighlight()
            return
        }
        // window.find(string, caseSensitive, backwards, wrapAround, wholeWord, searchInFrames, showDialog)
        // callJavaScript evaluates a function body, so the value has to be returned explicitly.
        // Large documents use CodeMirror's virtual DOM, so its document model performs the search.
        // The query travels as an argument, never spliced into the script text.
        let js = "return window.mdEditorFind ? window.mdEditorFind(query, backwards) : window.find(query, false, backwards, true, false, true, false)"
        Task { [weak self] in
            let result = try? await self?.page?.callJavaScript(js, arguments: ["query": query, "backwards": backwards])
            self?.findHasNoMatch = (result as? Bool) == false
            if result as? Bool == true {
                _ = try? await self?.page?.callJavaScript(
                    "if (window.mdEditorRevealFind) window.mdEditorRevealFind(); return true"
                )
            }
        }
    }

    private func clearFindHighlight() {
        Task { [weak self] in
            _ = try? await self?.page?.callJavaScript("window.getSelection().removeAllRanges(); return true")
        }
    }
}

// MARK: - Project / tab bridge

/// Name of the script message handler the page posts project actions to.
let projectMessageName = "mdProject"

/// Receives project tree actions from the page (open in new tab, rename/delete notifications).
final class ProjectMessageHandler: NSObject, WKScriptMessageHandler {
    private let onMessage: @MainActor (Any) -> Void
    init(onMessage: @escaping @MainActor (Any) -> Void) { self.onMessage = onMessage }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == projectMessageName else { return }
        let body = message.body
        Task { @MainActor in onMessage(body) }
    }
}

// MARK: - Navigation

/// The editor is one page. Anything that leaves it — links in the preview, `window.open` /
/// `target="_blank"` — goes to the default browser instead of replacing or cloning a tab.
/// `action.target == nil` is how a new-window request shows up on WebPage.
private final class NavigationForwarder: WebPage.NavigationDeciding {
    weak var tab: BrowserTab?

    func decidePolicy(
        for action: WebPage.NavigationAction,
        preferences: inout WebPage.NavigationPreferences
    ) async -> WKNavigationActionPolicy {
        guard let url = action.request.url else { return .allow }
        let scheme = url.scheme?.lowercased() ?? ""
        if scheme == ServerManager.scheme {
            // The editor itself. A new-window request (e.g. an image opened from the preview) opens
            // the real file in its default app: the custom scheme means nothing outside this app.
            if action.target == nil {
                if url.path.hasPrefix("/media/") {
                    NSWorkspace.shared.open(URL(fileURLWithPath: String(url.path.dropFirst("/media".count))))
                }
                return .cancel
            }
            return .allow
        }
        guard scheme == "http" || scheme == "https" else { return .allow }   // about:, blob:, data:

        // Everything on the web goes to the default browser.
        NSWorkspace.shared.open(url)
        return .cancel
    }
}

// MARK: - JS dialogs (alert/confirm/prompt)

private final class DialogForwarder: WebPage.DialogPresenting {
    weak var tab: BrowserTab?

    func handleJavaScriptAlert(message: String, initiatedBy frame: WebPage.FrameInfo) async {
        let alert = makeAlert(informativeText: message, style: .informational)
        alert.addButton(withTitle: "OK")
        _ = await present(alert)
    }

    func handleJavaScriptConfirm(
        message: String,
        initiatedBy frame: WebPage.FrameInfo
    ) async -> WebPage.JavaScriptConfirmResult {
        let alert = makeAlert(informativeText: message, style: .warning)
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        return await present(alert) == .alertFirstButtonReturn ? .ok : .cancel
    }

    func handleJavaScriptPrompt(
        message: String,
        defaultText: String?,
        initiatedBy frame: WebPage.FrameInfo
    ) async -> WebPage.JavaScriptPromptResult {
        let alert = makeAlert(informativeText: message, style: .informational)
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")

        let textField = NSTextField(frame: NSRect(x: 0, y: 0, width: 280, height: 24))
        textField.stringValue = defaultText ?? ""
        alert.accessoryView = textField
        alert.window.initialFirstResponder = textField

        let response = await present(alert)
        return response == .alertFirstButtonReturn ? .ok(textField.stringValue) : .cancel
    }

    func handleFileInputPrompt(
        parameters: WKOpenPanelParameters,
        initiatedBy frame: WebPage.FrameInfo
    ) async -> WebPage.FileInputPromptResult {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canCreateDirectories = false
        panel.message = "Choose a file"

        guard await present(panel) == .OK else { return .cancel }
        return .selected(panel.urls)
    }

    @MainActor
    private func present(_ panel: NSOpenPanel) async -> NSApplication.ModalResponse {
        guard let window = NSApp.keyWindow ?? NSApp.windows.first else {
            return panel.runModal()
        }
        return await withCheckedContinuation { continuation in
            panel.beginSheetModal(for: window) { response in
                continuation.resume(returning: response)
            }
        }
    }

    private func makeAlert(informativeText: String, style: NSAlert.Style) -> NSAlert {
        let alert = NSAlert()
        alert.messageText = tab?.title ?? "Markdown Editor"
        alert.informativeText = informativeText
        alert.alertStyle = style
        return alert
    }

    @MainActor
    private func present(_ alert: NSAlert) async -> NSApplication.ModalResponse {
        guard let window = NSApp.keyWindow ?? NSApp.windows.first else {
            return alert.runModal()
        }
        return await withCheckedContinuation { continuation in
            alert.beginSheetModal(for: window) { response in
                continuation.resume(returning: response)
            }
        }
    }
}
