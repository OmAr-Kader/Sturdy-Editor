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

    func applicationWillTerminate(_ notification: Notification) {
        AppModel.shared.viewModel.persist()
        ServerManager.shared.stop()
    }
}

@main
struct MDEditorApp: App {

    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    //private let updaterController: SPUStandardUpdaterController

    private let shortcutMonitor = GlobalShortcutMonitor()
    @State private var viewModel: BrowserViewModel
    @State private var manager: SettingsManager
    

    init() {
        Self.enableTextServices()
        IconFont.register()
        shortcutMonitor.start()
        self._viewModel = State(initialValue: AppModel.shared.viewModel)
        self._manager = State(initialValue: SettingsManager())
        UserDefaults.standard.set(
            false,
            forKey: "NSAutomaticQuoteSubstitutionEnabled"
        )
        /*updaterController = SPUStandardUpdaterController(
            startingUpdater: true,
            updaterDelegate: nil,
            userDriverDelegate: nil
        )*/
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
            /*CommandGroup(after: .appInfo) {
                Button("Check for Updates…") {
                    updaterController.updater.checkForUpdates()
                }
            }*/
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

extension Color {
    static let wash1Dark = Color(red: 0x16 / 255.0, green: 0x22 / 255.0, blue: 0x3A / 255.0) // #16223a
    static let wash2Dark = Color(red: 0x12 / 255.0, green: 0x16 / 255.0, blue: 0x1D / 255.0) // #12161d
    static let wash3Dark = Color(red: 0x10 / 255.0, green: 0x25 / 255.0, blue: 0x2A / 255.0) // #10252a

    static let wash1Light = Color(red: 0xDB / 255.0, green: 0xE7 / 255.0, blue: 0xFB / 255.0) // #dbe7fb
    static let wash2Light = Color(red: 0xE9 / 255.0, green: 0xEE / 255.0, blue: 0xF7 / 255.0) // #e9eef7
    static let wash3Light = Color(red: 0xE3 / 255.0, green: 0xF0 / 255.0, blue: 0xF1 / 255.0) // #e3f0f1
}

struct ToolbarWashAccessor: NSViewRepresentable {
    func makeNSView(context: Context) -> NSView {
        let view = NSView()

        DispatchQueue.main.async {
            guard let window = view.window else { return }

            window.titlebarAppearsTransparent = true
            window.styleMask.insert(.fullSizeContentView)

            guard let titlebarView =
                window.standardWindowButton(.closeButton)?.superview?.superview
            else {
                return
            }

            let viewportSize = window.contentView?.bounds.size
                ?? window.frame.size

            if let existing = titlebarView.subviews.first(where: {
                $0.identifier?.rawValue == "CSSWashView"
            }) as? NSHostingView<CSSWashBackground> {
                existing.rootView = CSSWashBackground(viewportSize: viewportSize)
                existing.frame = titlebarView.bounds
                return
            }

            let hostingView = NSHostingView(
                rootView: CSSWashBackground(viewportSize: viewportSize)
            )

            hostingView.identifier = NSUserInterfaceItemIdentifier("CSSWashView")
            hostingView.frame = titlebarView.bounds
            hostingView.autoresizingMask = [.width, .height]

            titlebarView.addSubview(
                hostingView,
                positioned: .below,
                relativeTo: nil
            )
        }

        return view
    }

    func updateNSView(_ nsView: NSView, context: Context) {}
}

struct CSSWashBackground: View {
    @Environment(\.colorScheme) private var colorScheme

    let viewportSize: CGSize

    private var wash1: Color {
        colorScheme == .dark ? .wash1Dark : .wash1Light
    }

    private var wash2: Color {
        colorScheme == .dark ? .wash2Dark : .wash2Light
    }

    private var wash3: Color {
        colorScheme == .dark ? .wash3Dark : .wash3Light
    }

    var body: some View {
        GeometryReader { proxy in
            let size = proxy.size
            let vmax = max(viewportSize.width, viewportSize.height)

            let bottomTrailing = UnitPoint(
                x: viewportSize.width / max(size.width, 1),
                y: viewportSize.height / max(size.height, 1)
            )

            ZStack {
                wash2

                RadialGradient(
                    stops: [
                        .init(color: wash3, location: 0),
                        .init(color: .clear, location: 0.65)
                    ],
                    center: bottomTrailing,
                    startRadius: 0,
                    endRadius: vmax * 0.40
                )
                .scaleEffect(x: 1.25, y: 1.0, anchor: bottomTrailing)

                RadialGradient(
                    stops: [
                        .init(color: wash1, location: 0),
                        .init(color: .clear, location: 0.65)
                    ],
                    center: .topLeading,
                    startRadius: 0,
                    endRadius: vmax * 0.40
                )
                .scaleEffect(x: 1.5, y: 1.0, anchor: .topLeading)
            }
        }
    }
}
