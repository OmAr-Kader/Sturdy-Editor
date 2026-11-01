import SwiftUI
import AppKit

/// Shared so file-open events that arrive before any view exists (cold launch from Finder or
/// `open -a "MD Editor" file.md`) still reach the tab list.
final class AppModel {
    static let shared = AppModel()
    let viewModel = BrowserViewModel()
}

final class AppDelegate: NSObject, NSApplicationDelegate {

    /// Finder "Open With", drag onto the icon, and Terminal: `/usr/bin/open -a "MD Editor" "$file"`.
    /// Each file opens in its own tab; existing tabs are left alone.
    func application(_ application: NSApplication, open urls: [URL]) {
        AppModel.shared.viewModel.open(fileURLs: urls)
        NSApp.activate()
        NSApp.windows.first(where: { $0.canBecomeMain })?.makeKeyAndOrderFront(nil)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func applicationWillTerminate(_ notification: Notification) {
        AppModel.shared.viewModel.persist()
        ServerManager.shared.stop()
    }
}

@main
struct MDEditorApp: App {

    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    private let shortcutMonitor = GlobalShortcutMonitor()
    @State private var viewModel: BrowserViewModel

    init() {
        Self.enableTextServices()
        IconFont.register()
        shortcutMonitor.start()
        self._viewModel = State(initialValue: AppModel.shared.viewModel)
        UserDefaults.standard.set(
            false,
            forKey: "NSAutomaticQuoteSubstitutionEnabled"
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
        Window("MD Editor", id: "main") {
            ContentView(viewModel: $viewModel)
        }
        .windowResizability(.contentMinSize)
        .commands {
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
}
