import Foundation
import SwiftData
import AppKit
import Observation

/// App-wide appearance choice. `system` follows macOS; `dark` / `light` force one look
/// for the whole app (windows, toolbar, Settings and the editor page).
enum AppTheme: String, CaseIterable, Identifiable {
    case system
    case dark
    case light

    var id: String { rawValue }

    var title: String {
        switch self {
        case .system: return "System"
        case .dark: return "Dark"
        case .light: return "Light"
        }
    }

    /// `nil` follows the system appearance. Applied to `NSApp.appearance`; every window,
    /// SwiftUI view and WKWebView then updates automatically from that one value.
    var appearance: NSAppearance? {
        switch self {
        case .system: return nil
        case .dark: return NSAppearance(named: .darkAqua)
        case .light: return NSAppearance(named: .aqua)
        }
    }
}

/// App-wide preferences, persisted by SwiftData.
@Model
final class AppSettings {
    static let defaultMaxLoadedTabs = 2
    static let maxLoadedTabsRange = 1...20

    /// How many tabs may keep a live WebPage at the same time, including the selected tab.
    var maxLoadedTabs: Int

    /// Raw value of `AppTheme`; defaults to `system`.
    var theme: String = AppTheme.system.rawValue

    /// Newline-separated folder/file names hidden from Folder Mode everywhere (Global Exclude).
    var excludedNames: String = ""

    init(maxLoadedTabs: Int = AppSettings.defaultMaxLoadedTabs,
         theme: String = AppTheme.system.rawValue,
         excludedNames: String = "") {
        self.maxLoadedTabs = maxLoadedTabs
        self.theme = theme
        self.excludedNames = excludedNames
    }
}

/// Owns the SwiftData store and the single settings record the app reads.
///
/// The app creates one of these and injects it into the views. Because the class is
/// `@Observable`, any view that reads `maxLoadedTabs` updates when the value changes — no
/// callbacks or notifications are needed.
@MainActor
@Observable
final class SettingsManager {

    let container: ModelContainer
    private let context: ModelContext
    private(set) var settings: AppSettings

    init() {
        do {
            container = try ModelContainer(for: AppSettings.self)
        } catch {
            fatalError("Could not open the settings store: \(error)")
        }

        context = ModelContext(container)
        context.autosaveEnabled = false

        let descriptor = FetchDescriptor<AppSettings>()
        if let existing = try? context.fetch(descriptor).first {
            settings = existing
            // Repair a value written by an older build or an interrupted edit.
            let clamped = Self.clamp(existing.maxLoadedTabs)
            var repaired = existing.maxLoadedTabs != clamped
            if existing.maxLoadedTabs != clamped {
                existing.maxLoadedTabs = clamped
            }
            if AppTheme(rawValue: existing.theme) == nil {
                existing.theme = AppTheme.system.rawValue
                repaired = true
            }
            if repaired { try? context.save() }
        } else {
            let created = AppSettings()
            context.insert(created)
            settings = created
            try? context.save()
        }
    }

    /// How many tabs may keep a live page, including the selected one. Always within
    /// `AppSettings.maxLoadedTabsRange`.
    var maxLoadedTabs: Int {
        get { settings.maxLoadedTabs }
        set {
            let clamped = Self.clamp(newValue)
            guard settings.maxLoadedTabs != clamped else { return }
            settings.maxLoadedTabs = clamped
            try? context.save()
        }
    }

    /// Appearance of the app: System (default), Dark or Light.
    var theme: AppTheme {
        get { AppTheme(rawValue: settings.theme) ?? .system }
        set {
            guard theme != newValue else { return }
            settings.theme = newValue.rawValue
            try? context.save()
            NSApplication.shared.appearance = newValue.appearance
        }
    }

    /// Global Exclude: folder/file names hidden from Folder Mode everywhere.
    var excludedNames: [String] {
        get { Self.parseExcludedNames(settings.excludedNames) }
        set {
            let cleaned = Self.normalizeExcludedNames(newValue)
            let raw = cleaned.joined(separator: "\n")
            guard settings.excludedNames != raw else { return }
            settings.excludedNames = raw
            try? context.save()
        }
    }

    static func normalizeExcludedNames(_ names: [String]) -> [String] {
        var seen = Set<String>()
        var out: [String] = []
        for raw in names {
            let name = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !name.isEmpty, name != ".", name != "..",
                  !name.contains("/"), !name.contains("\\") else { continue }
            if seen.insert(name).inserted { out.append(name) }
        }
        return out
    }

    private static func parseExcludedNames(_ raw: String) -> [String] {
        normalizeExcludedNames(raw.split(whereSeparator: { $0.isNewline }).map(String.init))
    }

    static func clamp(_ value: Int) -> Int {
        min(max(value, AppSettings.maxLoadedTabsRange.lowerBound),
            AppSettings.maxLoadedTabsRange.upperBound)
    }
}
