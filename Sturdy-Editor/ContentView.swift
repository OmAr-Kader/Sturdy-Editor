import SwiftUI
import WebKit
import AppKit

struct ContentView: View {

    @Binding var viewModel: BrowserViewModel
    let settings: SettingsManager

    @State private var windowWidth: CGFloat = 900          // matches minWidth, avoids a 0-width first frame
    private let otherToolbarItemsWidth: CGFloat = 200   // was 260: now also covers the spacer + button

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            VStack(spacing: 0) {
                VStack {}
                    .fileDropTarget { viewModel.open(fileURLs: $0) }       // native drop: real file paths
                Divider()

                // Exactly one WebView is mounted, and only the selected tab owns a WebPage at all
                // (background tabs are suspended, see BrowserTab), so the app has one web process.
                ZStack(alignment: .topTrailing) {
                    if let tab = viewModel.selectedTab {
                        if let page = tab.page {
                            WebView(page)
                                .id(tab.uuid)
                                .webViewBackForwardNavigationGestures(.disabled)
                                .webViewMagnificationGestures(.disabled)
                                .webViewLinkPreviews(.disabled)
                                .webViewElementFullscreenBehavior(.disabled)
                                .scrollBounceBehavior(.basedOnSize)
                                .background(WebViewFocusBridge(page: page, isLoading: tab.isLoading))
                        }

                        // A file is being dragged over the page: catch it natively (real path).
                        if tab.fileDragActive {
                            FileDropOverlay(
                                onDrop: { urls in
                                    tab.fileDragActive = false
                                    viewModel.open(fileURLs: urls)
                                },
                                onCancel: { tab.fileDragActive = false }
                            )
                        }

                        if tab.loadFailed {
                            LoadFailedView(tab: tab)
                        }

                        if tab.isFindBarVisible {
                            FindBarView(tab: tab)
                                .padding(12)
                                .transition(.move(edge: .top).combined(with: .opacity))
                        }
                    }
                }
                .animation(.easeOut(duration: 0.15), value: viewModel.selectedTab?.isFindBarVisible)
            }.background(WindowToolbarInstaller(viewModel: $viewModel))
        }
        .frame(minWidth: 900, minHeight: 600)
        .onAppear {
            NSApplication.shared.appearance = settings.theme.appearance
            viewModel.maxLoadedTabs = settings.maxLoadedTabs
            viewModel.theme = settings.theme
            Task {
                await ServerManager.shared.setExcludedNames(settings.excludedNames)
                viewModel.refreshSelectedProjectTree()
            }
        }
        .onChange(of: settings.maxLoadedTabs) { _, newValue in
            viewModel.maxLoadedTabs = newValue
        }
        .onChange(of: settings.theme) { _, newValue in
            viewModel.theme = newValue
        }
        .onChange(of: settings.excludedNames) { _, newValue in
            Task {
                await ServerManager.shared.setExcludedNames(newValue)
                viewModel.refreshSelectedProjectTree()
            }
        }
        .task {
            // A file from Finder/Terminal may be about to create the first tab; wait a moment
            // before falling back to a blank one.
            try? await Task.sleep(for: .milliseconds(400))
            viewModel.ensureAtLeastOneTab()
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            viewModel.refreshSelectedProjectTree()
            viewModel.checkSelectedDisk()
        }
        .onReceive(NotificationCenter.default.publisher(for: .newTabRequested)) { _ in
            viewModel.addTab()
        }
        .onReceive(NotificationCenter.default.publisher(for: .openFileRequested)) { _ in
            viewModel.openWithPicker()
        }
        .onReceive(NotificationCenter.default.publisher(for: .closeTabRequested)) { _ in
            viewModel.closeSelectedTab()
        }
        .onReceive(NotificationCenter.default.publisher(for: .nextTabRequested)) { _ in
            viewModel.selectNextTab()
        }
        .onReceive(NotificationCenter.default.publisher(for: .previousTabRequested)) { _ in
            viewModel.selectPreviousTab()
        }
        .onReceive(NotificationCenter.default.publisher(for: .jumpToTabRequested)) { notification in
            guard let index = notification.object as? Int else { return }
            viewModel.selectTab(at: index)
        }
        .onReceive(NotificationCenter.default.publisher(for: .reloadRequested)) { _ in
            viewModel.selectedTab?.reload()
        }
        .onReceive(NotificationCenter.default.publisher(for: .undoRequested)) { _ in
            if !viewModel.undoInEditor() { NSApp.sendAction(Selector(("undo:")), to: nil, from: nil) }
        }
        .onReceive(NotificationCenter.default.publisher(for: .redoRequested)) { _ in
            if !viewModel.redoInEditor() { NSApp.sendAction(Selector(("redo:")), to: nil, from: nil) }
        }
        /*.onReceive(NotificationCenter.default.publisher(for: .findRequested)) { _ in
            viewModel.selectedTab?.showFindBar()
        }*/
    }
}

/// Gives keyboard focus to the newly mounted WKWebView when a tab is created, selected again or
/// resumed. The page's own `editor.focus()` only moves DOM focus; the native web view must also be
/// the window's first responder for typing to work without an extra click.
private struct WebViewFocusBridge: NSViewRepresentable {

    let page: WebPage
    let isLoading: Bool

    final class Coordinator {
        var lastPage: WebPage?
        var lastLoading = false
        var attempts = 0
    }

    private final class FocusBridgeView: NSView {
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> NSView {
        let view = FocusBridgeView()
        view.isHidden = true
        return view
    }

    func updateNSView(_ nsView: NSView, context: Context) {
        let pageChanged = context.coordinator.lastPage !== page
        let loadFinished = context.coordinator.lastLoading && !isLoading
        context.coordinator.lastPage = page
        context.coordinator.lastLoading = isLoading
        guard pageChanged || loadFinished else { return }
        context.coordinator.attempts = 0
        focusWhenReady(nsView, expected: page, coordinator: context.coordinator)
    }

    private func focusWhenReady(_ nsView: NSView, expected: WebPage, coordinator: Coordinator) {
        DispatchQueue.main.async {
            guard coordinator.lastPage === expected else { return }
            if let window = nsView.window, let webView = Self.findWebView(in: window.contentView) {
                if window.firstResponder !== webView {
                    window.makeFirstResponder(webView)
                }
                return
            }
            coordinator.attempts += 1
            if coordinator.attempts < 100 {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
                    self.focusWhenReady(nsView, expected: expected, coordinator: coordinator)
                }
            }
        }
    }

    private static func findWebView(in view: NSView?) -> WKWebView? {
        guard let view else { return nil }
        if let webView = view as? WKWebView { return webView }
        for subview in view.subviews {
            if let webView = findWebView(in: subview) { return webView }
        }
        return nil
    }
}

/// Shown when the helper server could not be started.
private struct LoadFailedView: View {

    var tab: BrowserTab

    var body: some View {
        VStack(spacing: 10) {
            Image(systemName: "exclamationmark.triangle")
                .font(.system(size: 32))
                .foregroundStyle(.orange)
            Text("Could not start the editor")
                .font(.headline)
            Text(tab.loadError ?? "Unknown error")
                .font(.callout)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 420)
            Button("Try Again") { tab.reload() }
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(nsColor: .windowBackgroundColor))
    }
}

/// Floating "find in page" bar. Search-as-you-type forward, Return repeats forward,
/// Escape closes.
private struct FindBarView: View {

    var tab: BrowserTab
    @FocusState private var isFocused: Bool

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .foregroundStyle(.secondary)
                .font(.system(size: 11))

            TextField("Find in page", text: Binding(
                get: { tab.findQuery },
                set: { newValue in
                    tab.findQuery = newValue
                    tab.performFind()
                }
            ))
            .textFieldStyle(.plain)
            .autocorrectionDisabled()
            .frame(width: 160)
            .focused($isFocused)
            .onSubmit { tab.performFind() }
            .onExitCommand { tab.hideFindBar() }

            if tab.findHasNoMatch && !tab.findQuery.isEmpty {
                Text("Not found")
                    .font(.caption)
                    .foregroundStyle(.red)
            }

            Divider().frame(height: 14)

            Button(action: { tab.performFind(backwards: true) }) {
                Image(systemName: "chevron.up")
            }
            .buttonStyle(.borderless)
            .disabled(tab.findQuery.isEmpty)
            .help("Previous match")

            Button(action: { tab.performFind(backwards: false) }) {
                Image(systemName: "chevron.down")
            }
            .buttonStyle(.borderless)
            .disabled(tab.findQuery.isEmpty)
            .help("Next match (↩)")

            Button(action: { tab.hideFindBar() }) {
                Image(systemName: "xmark")
            }
            .buttonStyle(.borderless)
            .help("Close (esc)")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(.separator, lineWidth: 0.5))
        .shadow(color: .black.opacity(0.15), radius: 6, y: 2)
        .onAppear { isFocused = true }
    }
}



