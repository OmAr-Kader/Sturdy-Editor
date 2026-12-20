import Foundation

/// XPC interface between MD Editor.app and MDEditorHelper.xpc.
///
/// THIS FILE MUST BE A MEMBER OF BOTH TARGETS (MDEditor and MDEditorHelper): both sides have to
/// agree on the protocol exactly, so there is only one copy of it.
///
/// Everything crossing the boundary is plain `Data` / `String` / `Int`, so nothing needs
/// `NSSecureCoding` classes and a version mismatch can only show up as an error message.

/// Bundle identifier of the XPC service (must equal MDEditorHelper's PRODUCT_BUNDLE_IDENTIFIER).
nonisolated let mdHelperServiceName = "com.mdeditor.app.helper"

@objc nonisolated protocol MDHelperProtocol {
    /// Starts the Rust core inside the service. Idempotent: calling it again is harmless, which is
    /// how the app re-initialises a service that launchd restarted after a crash.
    /// `config` is JSON `{ root, extra_roots, home, native_token }`. Replies nil on success.
    func start(config: Data, reply: @escaping @Sendable (String?) -> Void)

    /// Runs one request through the editor's router.
    /// `meta` is JSON `{ method, target, headers }`. Reply: HTTP status (0 = the call itself
    /// failed), response headers as JSON, response body, and an error text when status is 0.
    func handle(meta: Data, body: Data, reply: @escaping @Sendable (Int, Data, Data, String?) -> Void)
}
