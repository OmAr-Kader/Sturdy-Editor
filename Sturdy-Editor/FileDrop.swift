import SwiftUI
import WebKit
import AppKit

// Native drag & drop.
//
// A web page is never told where a dropped file lives; AppKit is. So files are caught by SwiftUI
// (`dropDestination(for: URL.self)`), which hands over the real file URL, and go through the same
// path as Finder's "Open With": `BrowserViewModel.open(fileURLs:)`. Nothing is searched or guessed.
//
// Two drop zones:
//  1. The tab bar: always native.
//  2. The whole page: WKWebView swallows drags aimed at it, so a tiny script in the page reports
//     "a file is being dragged over me", and a native overlay is put on top of the page for the
//     rest of that drag. The page's own (path-less) drop code never sees the file.

/// Name of the script message handler the page posts to.
let dragMessageName = "mdDrag"

/// Injected at document start into every editor page.
let dragBridgeScript = """
(() => {
  const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
  const post = (m) => { try { window.webkit.messageHandlers.\(dragMessageName).postMessage(m); } catch (_) {} };
  // Capture phase on window: runs before the editor's own handlers and stops them.
  addEventListener('dragenter', (e) => { if (hasFiles(e)) { e.stopImmediatePropagation(); e.preventDefault(); post('enter'); } }, true);
  addEventListener('dragover',  (e) => { if (hasFiles(e)) { e.stopImmediatePropagation(); e.preventDefault(); } }, true);
  addEventListener('dragleave', (e) => { if (hasFiles(e)) e.stopImmediatePropagation(); }, true);
  addEventListener('drop',      (e) => { if (hasFiles(e)) { e.stopImmediatePropagation(); e.preventDefault(); } }, true);
})();
"""

/// WKUserContentController keeps a strong reference to its handlers, so the handler must not hold
/// the tab strongly (that would be a retain cycle and the tab, its page and its web process would
/// never be freed).
final class DragMessageHandler: NSObject, WKScriptMessageHandler {
    private let onEnter: @MainActor () -> Void
    init(onEnter: @escaping @MainActor () -> Void) { self.onEnter = onEnter }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == dragMessageName else { return }
        Task { @MainActor in onEnter() }
    }
}

/// Covers the page while a file is being dragged over it.
struct FileDropOverlay: View {
    let onDrop: ([URL]) -> Void
    let onCancel: () -> Void

    @State private var targeted = false
    @State private var wasTargeted = false

    var body: some View {
        ZStack {
            Rectangle().fill(.regularMaterial)
            RoundedRectangle(cornerRadius: 14)
                .strokeBorder(Color.accentColor, style: StrokeStyle(lineWidth: 2.5, dash: [9, 6]))
                .padding(18)
            VStack(spacing: 8) {
                Image(systemName: "arrow.down.doc.fill").font(.system(size: 34))
                Text("Drop to open in a new tab").font(.headline)
            }
            .foregroundStyle(Color.accentColor)
        }
        .opacity(targeted ? 1 : 0.9)
        .contentShape(Rectangle())
        .dropDestination(for: URL.self) { urls, _ in
            let files = urls.filter(\.isFileURL)
            guard !files.isEmpty else { return false }
            onDrop(files)
            return true
        } isTargeted: { isOver in
            targeted = isOver
            if isOver { wasTargeted = true }
            else if wasTargeted { onCancel() }          // the drag left the window
        }
        .task {
            // Safety net: if the drag ended without a drop on us (released elsewhere, Esc), the
            // mouse button is no longer down, so take the overlay away.
            try? await Task.sleep(for: .milliseconds(600))
            while !Task.isCancelled {
                if NSEvent.pressedMouseButtons & 1 == 0 { onCancel(); return }
                try? await Task.sleep(for: .milliseconds(250))
            }
        }
        .transition(.opacity)
    }
}

extension View {
    /// Native file drop on a bar or any other native view. Highlights while a file is over it.
    func fileDropTarget(onDrop: @escaping ([URL]) -> Void) -> some View {
        modifier(FileDropTarget(onDrop: onDrop))
    }
}

private struct FileDropTarget: ViewModifier {
    let onDrop: ([URL]) -> Void
    @State private var targeted = false

    func body(content: Content) -> some View {
        content
            .overlay {
                if targeted {
                    RoundedRectangle(cornerRadius: 6)
                        .strokeBorder(Color.accentColor, lineWidth: 2)
                        .background(Color.accentColor.opacity(0.10))
                        .padding(2)
                        .allowsHitTesting(false)
                }
            }
            .dropDestination(for: URL.self) { urls, _ in
                let files = urls.filter(\.isFileURL)
                guard !files.isEmpty else { return false }
                onDrop(files)
                return true
            } isTargeted: { targeted = $0 }
    }
}
