import AppKit

/// The OS file dialogs. They live in the app because an XPC service cannot show windows, and
/// AppKit panels need the app's main thread anyway.
///
/// Behaviour matches the old in-process dialogs: they open in the last folder used (else
/// Downloads), the open panel shows every file (the editor refuses unsupported types itself) and
/// the save panel can create folders and never forces an extension.
enum NativePanels {

    private static let lastDirectoryKey = "lastPanelDirectory"

    private static func startDirectory() -> URL? {
        let fm = FileManager.default
        if let saved = UserDefaults.standard.string(forKey: lastDirectoryKey) {
            var isDir: ObjCBool = false
            if fm.fileExists(atPath: saved, isDirectory: &isDir), isDir.boolValue {
                return URL(fileURLWithPath: saved, isDirectory: true)
            }
        }
        return fm.urls(for: .downloadsDirectory, in: .userDomainMask).first
    }

    private static func remember(_ file: URL) {
        let dir = file.deletingLastPathComponent().path
        UserDefaults.standard.set(dir, forKey: lastDirectoryKey)
    }

    /// The chosen file's path, or nil when the user cancelled.
    static func chooseFileToOpen() async -> String? {
        let panel = NSOpenPanel()
        panel.title = "Choose the Markdown file to edit"
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        panel.directoryURL = startDirectory()
        NSApp.activate()
        guard await panel.begin() == .OK, let url = panel.url else { return nil }
        remember(url)
        return url.standardizedFileURL.path
    }

    /// The chosen save location, or nil when the user cancelled. Nothing is written here.
    static func chooseSaveLocation(suggestedName: String) async -> String? {
        let panel = NSSavePanel()
        panel.title = "Save as"
        panel.nameFieldStringValue = suggestedName
        panel.canCreateDirectories = true
        panel.directoryURL = startDirectory()
        NSApp.activate()
        guard await panel.begin() == .OK, let url = panel.url else { return nil }
        remember(url)
        return url.standardizedFileURL.path
    }
}
