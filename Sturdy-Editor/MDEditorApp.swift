import SwiftUI
import AppKit
import SwiftData
import Sparkle

/// Shared so file-open events that arrive before any view exists (cold launch from Finder or
/// `open -a "Sturdy Editor" file.md`) still reach the tab list.
final class AppModel {
    static let shared = AppModel()
    let viewModel = BrowserViewModel()
}

final class AppDelegate: NSObject, NSApplicationDelegate {

    /// Finder "Open With", drag onto the icon, and Terminal: `/usr/bin/open -a "Sturdy Editor" "$file"`.
    /// Each file opens in its own tab; existing tabs are left alone.
    func application(_ application: NSApplication, open urls: [URL]) {
        AppModel.shared.viewModel.open(fileURLs: urls)
        NSApp.activate()
        NSApp.windows.first(where: { $0.canBecomeMain })?.makeKeyAndOrderFront(nil)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        let liveTabs = AppModel.shared.viewModel.tabs.filter { $0.isLive }
        guard !liveTabs.isEmpty else { return .terminateNow }
        Task { @MainActor in
            for tab in liveTabs {
                await tab.flushForTermination()
            }
            NSApp.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }

    func applicationWillTerminate(_ notification: Notification) {
        AppModel.shared.viewModel.persist()
        ServerManager.shared.stop()
    }
}

@main
struct MDEditorApp: App {

    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    private let updaterController: SPUStandardUpdaterController

    private let shortcutMonitor = GlobalShortcutMonitor()
    @State private var viewModel: BrowserViewModel
    @State private var manager: SettingsManager
    
    @Environment(\.openWindow) private var openWindow
    
    init() {
        Self.enableTextServices()
        IconFont.register()
        shortcutMonitor.start()
        let manager = SettingsManager()
        ServerManager.shared.configureExcludedNames(manager.excludedNames)
        self._manager = State(initialValue: manager)
        self._viewModel = State(initialValue: AppModel.shared.viewModel)
        UserDefaults.standard.set(
            false,
            forKey: "NSAutomaticQuoteSubstitutionEnabled"
        )
        updaterController = SPUStandardUpdaterController(
            startingUpdater: true,
            updaterDelegate: nil,
            userDriverDelegate: nil
        )
    }

    /// Spell checking, autocorrect and writing suggestions (inline completion) are switched on for
    /// the app's web content. Written into this app's own preferences domain, so nothing changes in
    /// other apps. The Markdown source textarea opts out per element (spellcheck/autocorrect="off"
    /// in index.html), so only the file-name field is affected.
    private static func enableTextServices() {
        let defaults = UserDefaults.standard
        for key in [
            "WebContinuousSpellCheckingEnabled", "WebAutomaticSpellingCorrectionEnabled",
            "NSAutomaticSpellingCorrectionEnabled", "NSAutomaticTextCompletionEnabled",
        ] {
            defaults.set(true, forKey: key)
        }
    }

    var body: some Scene {
        // A single window: files handed over by Finder/Terminal become tabs, never new windows.
        Window("Sturdy Editor", id: "main") {
            ContentView(viewModel: $viewModel, settings: manager)
                .toolbarBackgroundVisibility(.hidden, for: .windowToolbar)
                .background(ToolbarWashAccessor())
        }
        .windowStyle(.hiddenTitleBar)
        .windowResizability(.contentMinSize)
        .modelContainer(manager.container)
        .commands {
            CommandGroup(replacing: .appInfo) {

                Button("About Sturdy Editor") {
                    openWindow(id: "about")
                }

                Button("Check for Updates…") {
                    updaterController.updater.checkForUpdates()
                }
            }

            CommandGroup(replacing: .undoRedo) {
                Button("Undo") {
                    if !AppModel.shared.viewModel.undoInEditor() {
                        NSApp.sendAction(Selector(("undo:")), to: nil, from: nil)
                    }
                }
                .keyboardShortcut("z", modifiers: .command)

                Button("Redo") {
                    if !AppModel.shared.viewModel.redoInEditor() {
                        NSApp.sendAction(Selector(("redo:")), to: nil, from: nil)
                    }
                }
                .keyboardShortcut("z", modifiers: [.command, .shift])
            }

            CommandGroup(replacing: .newItem) {
                Button("New Tab") {
                    NotificationCenter.default.post(name: .newTabRequested, object: nil)
                }
                .keyboardShortcut("t", modifiers: .command)

                Button("Open…") {
                    NotificationCenter.default.post(name: .openFileRequested, object: nil)
                }
                .keyboardShortcut("o", modifiers: .command)

                Button("Close Tab") {
                    NotificationCenter.default.post(name: .closeTabRequested, object: nil)
                }
                .keyboardShortcut("w", modifiers: .command)
            }

            CommandGroup(after: .toolbar) {
                Button("Reload Page") {
                    NotificationCenter.default.post(name: .reloadRequested, object: nil)
                }
                .keyboardShortcut("r", modifiers: .command)

                /*Button("Find in Page…") {
                    NotificationCenter.default.post(name: .findRequested, object: nil)
                }
                .keyboardShortcut("f", modifiers: .command)*/
            }

            CommandMenu("Tabs") {
                Button("Next Tab") {
                    NotificationCenter.default.post(name: .nextTabRequested, object: nil)
                }
                .keyboardShortcut(.tab, modifiers: [.control])

                Button("Previous Tab") {
                    NotificationCenter.default.post(name: .previousTabRequested, object: nil)
                }
                .keyboardShortcut(.tab, modifiers: [.control, .shift])

                Divider()

                ForEach(1...9, id: \.self) { position in
                    Button("Go to Tab \(position)") {
                        NotificationCenter.default.post(name: .jumpToTabRequested, object: position - 1)
                    }
                    .keyboardShortcut(KeyEquivalent(Character("\(position)")), modifiers: .command)
                }
            }
        }

        Settings {
            SettingsView(manager: manager)
        }
        .modelContainer(manager.container)
        Window("About Sturdy Editor", id: "about") {
            AboutView {
                updaterController.updater.checkForUpdates()
            }
        }
        .windowResizability(.contentSize)
    }
}

extension Notification.Name {
    static let newTabRequested = Notification.Name("newTabRequested")
    static let openFileRequested = Notification.Name("openFileRequested")
    static let closeTabRequested = Notification.Name("closeTabRequested")
    static let nextTabRequested = Notification.Name("nextTabRequested")
    static let previousTabRequested = Notification.Name("previousTabRequested")
    static let jumpToTabRequested = Notification.Name("jumpToTabRequested")
    static let reloadRequested = Notification.Name("reloadRequested")
    static let findRequested = Notification.Name("findRequested")
    static let undoRequested = Notification.Name("undoRequested")
    static let redoRequested = Notification.Name("redoRequested")
}
