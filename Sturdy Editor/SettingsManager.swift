import Foundation
import SwiftData

/// App-wide preferences, persisted by SwiftData.
@Model
final class AppSettings {
    static let defaultMaxLoadedTabs = 2
    static let maxLoadedTabsRange = 1...20

    /// How many tabs may keep a live WebPage at the same time, including the selected tab.
    var maxLoadedTabs: Int

    init(maxLoadedTabs: Int = AppSettings.defaultMaxLoadedTabs) {
        self.maxLoadedTabs = maxLoadedTabs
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
            if existing.maxLoadedTabs != clamped {
                existing.maxLoadedTabs = clamped
                try? context.save()
            }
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

    static func clamp(_ value: Int) -> Int {
        min(max(value, AppSettings.maxLoadedTabsRange.lowerBound),
            AppSettings.maxLoadedTabsRange.upperBound)
    }
}
