import AppKit
import WebKit

/// True when the key window is the editor page (it hosts a WKWebView) and no AppKit text field
/// (the Find bar, the Settings window) has the keys. ⌘Z / ⌘⇧Z are routed to the page's own history
/// only in that case; everywhere else the standard responder action must handle them.
func editorPageHasKeys() -> Bool {
    guard let window = NSApp.keyWindow else { return false }
    if let responder = window.firstResponder, responder is NSTextView || responder is NSTextField {
        return false
    }
    guard let content = window.contentView else { return false }
    return containsWebView(content)
}

private func containsWebView(_ view: NSView) -> Bool {
    if view is WKWebView { return true }
    return view.subviews.contains(where: containsWebView)
}

/// WKWebView intercepts many keyDown events internally (DOM key handling, form-field
/// tab traversal, etc.) before they reach NSMenuItem's performKeyEquivalent matching —
/// so SwiftUI's `.commands` key equivalents can silently fail to fire while focus is
/// inside the webview. A local NSEvent monitor runs earlier in the dispatch pipeline,
/// before any responder (including WKWebView) sees the event, so it reliably wins.
///
/// Menu items in `.commands` are kept as-is for discoverability (they still show the
/// shortcut label and still work via mouse click) — this monitor is what actually
/// fires on keyDown, swallowing the event so there's no double-handling.
final class GlobalShortcutMonitor {

    private var monitor: Any?

    func start() {
        guard monitor == nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
            Self.handle(event) ? nil : event
        }
    }

    func stop() {
        if let monitor {
            NSEvent.removeMonitor(monitor)
        }
        monitor = nil
    }

    /// Returns true if the shortcut was recognized and handled (event should be swallowed).
    private static func handle(_ event: NSEvent) -> Bool {
        let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)

        // Undo / Redo. The standard Edit > Undo item is disabled (CodeMirror owns the history, so
        // WebKit's stack is empty) yet macOS still swallows ⌘Z for it before the page sees the key.
        // Route the key to the page's editor history instead.
        if flags == [.command] || flags == [.command, .shift],
           let chars = event.charactersIgnoringModifiers?.lowercased(),
           chars == "z" || (chars == "y" && flags == [.command]) {
            guard editorPageHasKeys() else { return false }
            let redo = chars == "y" || flags == [.command, .shift]
            NotificationCenter.default.post(name: redo ? .redoRequested : .undoRequested, object: nil)
            return true
        }

        // kVK_Tab == 48. Checked by keyCode, not characters, since Tab doesn't
        // reliably produce stable charactersIgnoringModifiers across layouts.
        if event.keyCode == 48 {
            if flags == [.control] {
                NotificationCenter.default.post(name: .nextTabRequested, object: nil)
                return true
            }
            if flags == [.control, .shift] {
                NotificationCenter.default.post(name: .previousTabRequested, object: nil)
                return true
            }
        }

        guard flags == [.command], let chars = event.charactersIgnoringModifiers?.lowercased() else {
            return false
        }

        switch chars {
        case "t":
            NotificationCenter.default.post(name: .newTabRequested, object: nil)
            return true
        case "w":
            NotificationCenter.default.post(name: .closeTabRequested, object: nil)
            return true
        case "o":
            NotificationCenter.default.post(name: .openFileRequested, object: nil)
            return true
        case "r":
            NotificationCenter.default.post(name: .reloadRequested, object: nil)
            return true
        /*case "f":
            NotificationCenter.default.post(name: .findRequested, object: nil)
            return true*/
        default:
            if let number = Int(chars), (1...9).contains(number) {
                NotificationCenter.default.post(name: .jumpToTabRequested, object: number - 1)
                return true
            }
            return false
        }
    }
}
