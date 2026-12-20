import SwiftUI
import Observation
import AppKit

/// Owns the collection of tabs and which one is active. UI only talks to this class.
///
/// Open tabs are remembered across launches (ids only; each tab's draft lives in the editor's own
/// per-tab cache), so quitting the app never loses unsaved text.
@Observable
final class BrowserViewModel {

    private(set) var tabs: [BrowserTab] = []
    var selectedTabID: String? {
        didSet {
            persist()
            reconcileLivePages()
            if oldValue != selectedTabID {
                refreshSelectedProjectTree()
                checkSelectedDisk()
            }
        }
    }

    private static let tabsKey = "openTabIDs"
    private static let selectedKey = "selectedTabID"
    private static let titlesKey = "openTabTitles"
    private static let filesKey = "openTabFiles"
    private static let projectsKey = "openTabProjects"

    init() {
        let defaults = UserDefaults.standard
        let ids = defaults.stringArray(forKey: Self.tabsKey) ?? []
        let titles = defaults.dictionary(forKey: Self.titlesKey) as? [String: String] ?? [:]
        let files = defaults.dictionary(forKey: Self.filesKey) as? [String: String] ?? [:]
        let projects = defaults.dictionary(forKey: Self.projectsKey) as? [String: String] ?? [:]
        tabs = ids.map { BrowserTab(uuid: $0, title: titles[$0], linkPath: files[$0], projectPath: projects[$0]) }
        for tab in tabs { tab.viewModel = self }
        let selected = defaults.string(forKey: Self.selectedKey)
        selectedTabID = tabs.contains(where: { $0.uuid == selected }) ? selected : tabs.first?.uuid

        reconcileLivePages()      // property observers do not run inside init
    }

    /// Mirror of the Max loaded tabs setting (the selected tab counts). `ContentView` keeps it in
    /// sync with `SettingsManager`; changing it unloads or reloads pages immediately.
    var maxLoadedTabs = AppSettings.defaultMaxLoadedTabs {
        didSet {
            guard maxLoadedTabs != oldValue else { return }
            reconcileLivePages()
        }
    }

    /// Mirror of the Theme setting. `ContentView` keeps it in sync with `SettingsManager`; new
    /// pages load with it and every live page is updated immediately when it changes.
    var theme: AppTheme = .system {
        didSet {
            guard theme != oldValue else { return }
            for tab in tabs where tab.isLive {
                tab.applyTheme(theme)
            }
        }
    }

    /// Tab ids, most recently selected first.
    @ObservationIgnored private var recentIDs: [String] = []

    /// The selected tab always has a live WebPage. Up to `maxLoadedTabs - 1` other recently used
    /// tabs keep theirs; every other tab is suspended: the editor's draft and undo history are
    /// captured and the tab is rebuilt from them when selected again.
    private func reconcileLivePages() {
        if let id = selectedTabID {
            recentIDs.removeAll { $0 == id }
            recentIDs.insert(id, at: 0)
        }
        let keep = Set(recentIDs.prefix(max(1, maxLoadedTabs)))
        for tab in tabs {
            if tab.uuid == selectedTabID {
                tab.activate()
            } else if !keep.contains(tab.uuid), tab.isLive {
                Task { [weak self, weak tab] in
                    guard let tab else { return }
                    await tab.suspend(unless: { self?.selectedTabID == tab.uuid })
                    self?.persist()           // refresh remembered titles
                }
            }
        }
    }

    var selectedTab: BrowserTab? {
        guard let selectedTabID else { return nil }
        return tabs.first { $0.uuid == selectedTabID }
    }

    func persist() {
        let defaults = UserDefaults.standard
        defaults.set(tabs.map(\.uuid), forKey: Self.tabsKey)
        defaults.set(selectedTabID, forKey: Self.selectedKey)
        defaults.set(Dictionary(uniqueKeysWithValues: tabs.map { ($0.uuid, $0.rememberedTitle) }), forKey: Self.titlesKey)
        defaults.set(Dictionary(uniqueKeysWithValues: tabs.compactMap { tab in tab.rememberedLinkPath.map { (tab.uuid, $0) } }), forKey: Self.filesKey)
        defaults.set(Dictionary(uniqueKeysWithValues: tabs.compactMap { tab in tab.rememberedProjectPath.map { (tab.uuid, $0) } }), forKey: Self.projectsKey)
    }

    // MARK: - Tabs

    @discardableResult
    func addTab(openFile: String? = nil, projectPath: String? = nil, cloneFrom: String? = nil, reveal: String? = nil) -> BrowserTab {
        let tab = BrowserTab(openFile: openFile, projectPath: projectPath, cloneFrom: cloneFrom, reveal: reveal)
        tab.viewModel = self
        tabs.append(tab)
        selectedTabID = tab.uuid
        return tab
    }

    /// Page bridge: the project tree asked to open a file/folder in a new tab.
    @MainActor
    func handleProjectMessage(_ body: [String: Any], from tab: BrowserTab) {
        guard let type = body["type"] as? String else { return }
        switch type {
        case "openInNewTab":
            let project = (body["project"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            let file = (body["file"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            let cloneFrom = (body["cloneFrom"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            let reveal = (body["reveal"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            addTab(openFile: file, projectPath: project, cloneFrom: cloneFrom, reveal: reveal)
            persist()
        case "pathRenamed":
            guard let old = body["oldPath"] as? String, let new = body["newPath"] as? String else { return }
            let isDir = body["isDir"] as? Bool ?? false
            for t in tabs {
                Task { await t.applyPathRename(old: old, new: new, isDir: isDir) }
            }
            persist()
        case "pathDeleted":
            guard let path = body["path"] as? String else { return }
            let isDir = body["isDir"] as? Bool ?? false
            for t in tabs {
                Task { await t.applyPathDeleted(path: path, isDir: isDir) }
            }
            persist()
        default:
            break
        }
    }

    /// Called shortly after launch: a file handed over by Finder/Terminal may already have created
    /// a tab, in which case no blank one is wanted.
    func ensureAtLeastOneTab() {
        if tabs.isEmpty, !openRequested { addTab() }
    }

    /// Set the moment any file-open request arrives (before the helper has even answered), so the
    /// launch fallback above never adds a blank document next to a file the app was started with.
    private var openRequested = false

    /// Closes a tab, asking first when the editor still has unsaved changes.
    func closeTab(_ tab: BrowserTab) {
        Task {
            if tab.hasUnsavedChanges, !confirmDiscard(tab) { return }
            await tab.clearStoredState()          // drop its cached draft
            removeTab(tab)
        }
    }

    private func removeTab(_ tab: BrowserTab) {
        guard let index = tabs.firstIndex(where: { $0.uuid == tab.uuid }) else { return }
        tab.invalidate()
        recentIDs.removeAll { $0 == tab.uuid }
        let wasSelected = selectedTabID == tab.uuid
        tabs.remove(at: index)

        if tabs.isEmpty {
            addTab()                              // always keep one tab, like a browser
        } else if wasSelected {
            selectedTabID = tabs[min(index, tabs.count - 1)].uuid
        } else {
            persist()
        }
    }

    private func confirmDiscard(_ tab: BrowserTab) -> Bool {
        let alert = NSAlert()
        alert.messageText = "Close “\(tab.title.replacingOccurrences(of: "• ", with: ""))” without saving?"
        alert.informativeText = "This tab has unsaved changes. They will be lost."
        alert.alertStyle = .warning
        alert.addButton(withTitle: "Close Without Saving")
        alert.addButton(withTitle: "Cancel")
        return alert.runModal() == .alertFirstButtonReturn
    }

    func closeSelectedTab() {
        guard let tab = selectedTab else { return }
        closeTab(tab)
    }

    func selectTab(_ tab: BrowserTab) { selectedTabID = tab.uuid }

    /// Re-reads the selected tab's project tree from disk (tab resume / app activation).
    func refreshSelectedProjectTree() {
        guard let tab = selectedTab else { return }
        Task { await tab.refreshProjectTree() }
    }

    /// Re-checks the selected tab's linked file on disk (tab switch / app activation).
    func checkSelectedDisk() {
        guard let tab = selectedTab else { return }
        Task { await tab.checkDiskForChanges() }
    }

    // MARK: - Undo / Redo

    /// Routes Undo/Redo to the selected tab's editor when the page has the keys. Returns false when
    /// the key window is not the editor (Find bar, Settings), so the caller can use the standard
    /// responder action instead.
    @MainActor
    @discardableResult
    func undoInEditor() -> Bool {
        guard editorPageHasKeys(), let tab = selectedTab, tab.page != nil else { return false }
        tab.performUndo()
        return true
    }

    @MainActor
    @discardableResult
    func redoInEditor() -> Bool {
        guard editorPageHasKeys(), let tab = selectedTab, tab.page != nil else { return false }
        tab.performRedo()
        return true
    }

    /// 0-based index, used for ⌘1...⌘9.
    func selectTab(at index: Int) {
        guard tabs.indices.contains(index) else { return }
        selectedTabID = tabs[index].uuid
    }

    func selectNextTab() { moveSelection(by: 1) }
    func selectPreviousTab() { moveSelection(by: -1) }

    private func moveSelection(by offset: Int) {
        guard let selectedTabID,
              let index = tabs.firstIndex(where: { $0.uuid == selectedTabID }),
              !tabs.isEmpty else { return }
        self.selectedTabID = tabs[(index + offset + tabs.count) % tabs.count].uuid
    }

    // MARK: - Files handed over by Finder / `open -a "Sturdy Editor" file.md`

    private var openQueue: [URL] = []
    private var isDraining = false

    /// Every file gets its own tab. A file that is already open is brought to the front instead of
    /// being opened twice, because two tabs saving to one file would overwrite each other.
    func open(fileURLs: [URL]) {
        openQueue.append(contentsOf: fileURLs.filter(\.isFileURL))
        openRequested = true
        guard !isDraining else { return }
        isDraining = true
        Task {
            while !openQueue.isEmpty {
                await openOne(openQueue.removeFirst())
            }
            isDraining = false
            openRequested = false
            ensureAtLeastOneTab()           // every open failed and nothing else is showing
        }
    }

    private func openOne(_ url: URL) async {
        let isDir = (try? url.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? false
        if isDir {
            guard let path = await registerProject(url) else { return }
            let opened = addTab(projectPath: path)
            await removeBlankTabs(except: opened)
            return
        }
        guard let path = await register(url) else { return }
        if let existing = await tab(showing: path) {
            selectTab(existing)
            return
        }
        let opened = addTab(openFile: path)
        await removeBlankTabs(except: opened)
    }

    /// Approves the file with the helper and returns the path the helper will use; alerts and
    /// returns nil when it refuses (unsupported type, unreadable, ...).
    private func register(_ url: URL) async -> String? {
        do {
            return try await ServerManager.shared.registerFile(url.standardizedFileURL.path)
        } catch {
            let alert = NSAlert()
            alert.messageText = "Could not open \(url.lastPathComponent)"
            alert.informativeText = error.localizedDescription
            alert.alertStyle = .warning
            alert.runModal()
            return nil
        }
    }

    private func registerProject(_ url: URL) async -> String? {
        do {
            return try await ServerManager.shared.registerProject(url.standardizedFileURL.path)
        } catch {
            let alert = NSAlert()
            alert.messageText = "Could not open \(url.lastPathComponent)"
            alert.informativeText = error.localizedDescription
            alert.alertStyle = .warning
            alert.runModal()
            return nil
        }
    }

    /// The tab that already has `path` open, if any.
    private func tab(showing path: String, excluding skip: BrowserTab? = nil) async -> BrowserTab? {
        for tab in tabs where tab.uuid != skip?.uuid {
            let current = await tab.currentFilePath()
            if current == path || (current == nil && tab.openedFile == path) { return tab }
        }
        return nil
    }

    // MARK: - Toolbar "+" and ⌘O: new placeholder tab + native Open panel

    @ObservationIgnored private var isPicking = false

    /// 1. The selected tab is still the untouched placeholder → reuse it. Otherwise add a new
    ///    placeholder tab. 2. Show the native Open panel. 3. On a pick, the file replaces the
    ///    placeholder in that tab (Compare included) and the app comes to the front. On Cancel the
    ///    placeholder tab simply stays, like a new browser tab.
    /// A file that is already open in another tab is selected instead of being opened twice.
    @MainActor
    func openWithPicker() {
        guard !isPicking else { return }          // the panel is already up
        isPicking = true
        Task {
            defer { isPicking = false }

            let target: BrowserTab
            var created = false
            if let current = selectedTab, await current.isBlankDocument(), !current.hasUnsavedChanges {
                target = current                   // already the placeholder: don't add another one
            } else {
                target = addTab()
                created = true
            }

            guard let url = await Self.chooseFile() else { return }     // cancelled
            let isDir = (try? url.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? false
            if isDir {
                guard let path = await registerProject(url) else { return }
                selectTab(target)
                await target.openProject(path)
                Self.bringAppForward()
                return
            }
            guard let path = await register(url) else { return }

            if let existing = await tab(showing: path, excluding: target) {
                if created {                       // the placeholder this click added has no use now
                    await target.clearStoredState()
                    selectTab(existing)
                    removeTab(target)
                } else {
                    selectTab(existing)
                }
            } else {
                selectTab(target)
                await target.openFile(path)
            }
            Self.bringAppForward()
        }
    }

    /// The system Open panel as a sheet on the main window (modal when there is none). Nothing is
    /// filtered: the helper rejects unsupported types with a clear message, as for Finder opens.
    @MainActor
    private static func chooseFile() async -> URL? {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false
        panel.canCreateDirectories = false
        panel.message = "Choose a file or folder to open"
        panel.prompt = "Open"

        NSApp.activate()
        guard let window = NSApp.keyWindow ?? NSApp.windows.first(where: { $0.canBecomeMain }) else {
            return panel.runModal() == .OK ? panel.url : nil
        }
        let response = await withCheckedContinuation { continuation in
            panel.beginSheetModal(for: window) { continuation.resume(returning: $0) }
        }
        return response == .OK ? panel.url : nil
    }

    @MainActor
    private static func bringAppForward() {
        NSApp.activate()
        NSApp.windows.first(where: { $0.canBecomeMain })?.makeKeyAndOrderFront(nil)
    }

    /// An empty "untitled" document (a restored or default blank tab) has nothing to lose, so a file
    /// opened from outside replaces it instead of sitting next to it.
    private func removeBlankTabs(except keep: BrowserTab) async {
        for tab in tabs where tab.uuid != keep.uuid {
            guard await tab.isBlankDocument(), !tab.hasUnsavedChanges else { continue }
            await tab.clearStoredState()
            removeTab(tab)
        }
    }

    func reorderTab(from sourceID: String, to destinationID: String) {
        guard
            let sourceIndex = tabs.firstIndex(where: { $0.uuid == sourceID }),
            let destinationIndex = tabs.firstIndex(where: { $0.uuid == destinationID }),
            sourceIndex != destinationIndex
        else {
            return
        }

        var reorderedTabs = tabs
        let movingTab = reorderedTabs.remove(at: sourceIndex)
        reorderedTabs.insert(movingTab, at: destinationIndex)

        tabs = reorderedTabs
    }
}
