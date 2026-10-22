import AppKit
import SwiftUI

extension NSToolbarItem.Identifier {
    static let browserTabs = NSToolbarItem.Identifier("browser.tabs")
    static let browserNewTab = NSToolbarItem.Identifier("browser.newTab")
}

/// Owns the window's NSToolbar. The tab strip is an NSToolbarItem whose view is an
/// NSHostingView with explicit Auto Layout width bounds, so AppKit (not SwiftUI, not a
/// hand-computed constant) decides how wide it is.
@MainActor
final class BrowserToolbarController: NSObject, NSToolbarDelegate {

    @Binding var viewModel: BrowserViewModel

    init(viewModel: Binding<BrowserViewModel>) {
        self._viewModel = viewModel
        super.init()
    }
    
    func install(on window: NSWindow) {
        let toolbar = NSToolbar(identifier: "browser.toolbar")
        toolbar.delegate = self
        toolbar.displayMode = .iconOnly
        toolbar.allowsUserCustomization = false
        window.toolbar = toolbar
        window.titleVisibility = .hidden
    }

    // MARK: NSToolbarDelegate

    func toolbarDefaultItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
        [.browserTabs, .space, .browserNewTab]
    }

    func toolbarAllowedItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
        [.browserTabs, .space, .browserNewTab]
    }

    func toolbar(_ toolbar: NSToolbar,
                 itemForItemIdentifier itemIdentifier: NSToolbarItem.Identifier,
                 willBeInsertedIntoToolbar flag: Bool) -> NSToolbarItem? {
        switch itemIdentifier {
        case .browserTabs:
            let host = NSHostingView(rootView: TabBarView(viewModel: $viewModel))
            host.sizingOptions = []                      // no constraints derived from SwiftUI content
            host.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                host.widthAnchor.constraint(greaterThanOrEqualToConstant: 200),
                host.widthAnchor.constraint(lessThanOrEqualToConstant: 10_000),   // replaces deprecated maxSize
                host.heightAnchor.constraint(equalToConstant: 32),
            ])
            let item = NSToolbarItem(itemIdentifier: .browserTabs)
            item.label = "Tabs"
            item.view = host
            return item

        case .browserNewTab:
            let item = NSToolbarItem(itemIdentifier: .browserNewTab)
            item.label = "Open"
            item.toolTip = "Open a File in a New Tab (⌘O)"
            item.image = NSImage(systemSymbolName: "plus", accessibilityDescription: "Open a File in a New Tab")
            item.target = self
            item.action = #selector(openInNewTab)
            return item

        default:
            return nil    // .space is provided by AppKit
        }
    }

    @objc private func openInNewTab() {
        viewModel.openWithPicker()
    }
}


struct WindowToolbarInstaller: NSViewRepresentable {

    @Binding var viewModel: BrowserViewModel
   

    func makeCoordinator() -> BrowserToolbarController {
        BrowserToolbarController(
            viewModel: $viewModel,
        )
    }

    func makeNSView(context: Context) -> NSView {
        let view = ToolbarInstallerView()
        view.onWindowAvailable = { [weak coordinator = context.coordinator] window in
            coordinator?.install(on: window)
        }
        return view
    }

    func updateNSView(_ nsView: NSView, context: Context) {
        guard let window = nsView.window else { return }
        context.coordinator.install(on: window)
    }
}


@MainActor
private final class ToolbarInstallerView: NSView {

    var onWindowAvailable: ((NSWindow) -> Void)?

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        guard window != nil else { return }

        DispatchQueue.main.async { [weak self] in
            guard let self, let window = self.window else { return }
            self.onWindowAvailable?(window)
        }
    }
}
