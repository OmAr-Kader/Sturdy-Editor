import SwiftUI
import CoreText
import os.log

private let iconLog = Logger(subsystem: "com.mdeditor.app", category: "FileIcons")

/// One file-type icon as produced by the Rust `devicons` crate (through the helper's /api/fileicon).
struct FileIconInfo: Equatable, Sendable {
    /// A single Nerd Font code point, drawn with "Symbols Nerd Font Mono".
    let glyph: String
    /// "#rrggbb"
    let hex: String
}

/// Registers the bundled "Symbols Nerd Font Mono" for this process only (nothing is installed
/// system-wide). Safe to call more than once.
enum IconFont {
    static let family = "Symbols Nerd Font Mono"
    private static var registered = false

    static func register() {
        guard !registered else { return }
        registered = true
        let url = Bundle.main.url(forResource: "SymbolsNerdFontMono-Regular", withExtension: "ttf")
            ?? Bundle.main.url(forResource: "SymbolsNerdFontMono-Regular", withExtension: "ttf", subdirectory: "Fonts")
        guard let url else {
            iconLog.error("Symbols Nerd Font Mono is missing from the app bundle")
            return
        }
        var error: Unmanaged<CFError>?
        if !CTFontManagerRegisterFontsForURL(url as CFURL, .process, &error) {
            iconLog.error("Could not register icon font: \(String(describing: error?.takeRetainedValue()), privacy: .public)")
        }
    }
}

/// Synchronous icon cache (also kept in UserDefaults, so restored tabs have their icon on the very
/// first frame). A tab can read it while SwiftUI builds the view: no placeholder, no flicker.
final class FileIconCache: @unchecked Sendable {
    static let shared = FileIconCache()
    private let lock = NSLock()
    private var items: [String: FileIconInfo] = [:]
    private static let defaultsKey = "fileIconCache.v1"
    private static let maxItems = 300

    private init() {
        let saved = UserDefaults.standard.dictionary(forKey: Self.defaultsKey) as? [String: [String]] ?? [:]
        for (k, v) in saved where v.count == 2 { items[k] = FileIconInfo(glyph: v[0], hex: v[1]) }
    }

    static func key(_ fileName: String, dark: Bool) -> String { "\(dark ? "d" : "l")|\(fileName.lowercased())" }

    func cached(_ fileName: String, dark: Bool) -> FileIconInfo? {
        lock.lock(); defer { lock.unlock() }
        return items[Self.key(fileName, dark: dark)]
    }

    func store(_ icon: FileIconInfo, fileName: String, dark: Bool) {
        lock.lock()
        if items.count >= Self.maxItems { items.removeAll() }     // bounded: it is only a cache
        items[Self.key(fileName, dark: dark)] = icon
        let snapshot = items.mapValues { [$0.glyph, $0.hex] }
        lock.unlock()
        UserDefaults.standard.set(snapshot, forKey: Self.defaultsKey)
    }
}

/// Asks the helper only on a cache miss, and only once per file name even if several tabs ask at once.
actor FileIconStore {
    static let shared = FileIconStore()
    private var pending: [String: Task<FileIconInfo?, Never>] = [:]

    func icon(for fileName: String, dark: Bool) async -> FileIconInfo? {
        if let hit = await FileIconCache.shared.cached(fileName, dark: dark) { return hit }
        let key = await FileIconCache.key(fileName, dark: dark)
        if let running = pending[key] { return await running.value }
        let task = Task<FileIconInfo?, Never> {
            guard let fresh = await ServerManager.shared.fileIcon(name: fileName, dark: dark) else { return nil }
            await FileIconCache.shared.store(fresh, fileName: fileName, dark: dark)
            return fresh
        }
        pending[key] = task
        let result = await task.value
        pending[key] = nil
        return result
    }
}

/// The icon in front of a tab title. A cached icon is drawn on the first frame. On a miss the last
/// icon stays until the helper answers (SF Symbol only if there was never one), so tabs never flash.
struct FileIconView: View {
    let fileName: String
    @Environment(\.colorScheme) private var scheme
    @State private var fetched: FileIconInfo?

    var body: some View {
        let dark = scheme == .dark
        Group {
            if let shown = fetched {
                Text(shown.glyph)
                    .font(.custom(IconFont.family, size: 14))
                    .foregroundStyle(Color(hex: shown.hex))
            } else {
                Spacer()
                /*Image(systemName: "doc.text")
                    .font(.system(size: 10))
                    .foregroundStyle(.secondary)*/
            }
        }
        .frame(width: 16, height: 16)
        .task(id: "\(fileName)|\(dark)") {
            guard FileIconCache.shared.cached(fileName, dark: dark) == nil else { return }
            if let icon = await FileIconStore.shared.icon(for: fileName, dark: dark) { fetched = icon }
        }.onAppear {
            fetched = FileIconCache.shared.cached(fileName, dark: dark) ?? fetched
        }
    }
}

extension Color {
    /// "#rrggbb" or "rrggbb"; anything else gives the secondary label colour.
    init(hex: String) {
        let s = hex.trimmingCharacters(in: CharacterSet(charactersIn: "#"))
        guard s.count == 6, let v = UInt32(s, radix: 16) else {
            self = .secondary
            return
        }
        self.init(
            .sRGB,
            red: Double((v >> 16) & 0xFF) / 255,
            green: Double((v >> 8) & 0xFF) / 255,
            blue: Double(v & 0xFF) / 255
        )
    }
}
