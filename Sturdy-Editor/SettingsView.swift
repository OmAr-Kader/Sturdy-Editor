import SwiftUI

/// macOS Settings window (⌘,). Backed by the SwiftData record owned by `SettingsManager`.
struct SettingsView: View {

    @State private var manager: SettingsManager

    init(manager: SettingsManager) {
        _manager = State(initialValue: manager)
    }

    var body: some View {
        TabView {
            settingsTab
                .tabItem { Label("Settings", systemImage: "gear") }
            shortcutsTab
                .tabItem { Label("Shortcuts", systemImage: "keyboard") }
        }
        .frame(width: 440)
    }

    private var settingsTab: some View {
        Form {
            Section {
                Picker("Theme", selection: $manager.theme) {
                    ForEach(AppTheme.allCases) { theme in
                        Text(theme.title).tag(theme)
                    }
                }
                .pickerStyle(.segmented)
            } header: {
                Text("Appearance")
            } footer: {
                Text("System follows the macOS appearance. The theme applies to both the app window and the editor.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Section {
                Stepper(value: $manager.maxLoadedTabs, in: AppSettings.maxLoadedTabsRange) {
                    HStack {
                        Text("Max loaded tabs")
                        Spacer()
                        Text("\(manager.maxLoadedTabs)")
                            .monospacedDigit()
                            .foregroundStyle(.secondary)
                    }
                }
            } header: {
                Text("Tabs")
            } footer: {
                Text("Tabs beyond this limit are unloaded to save memory. Their unsaved text and undo history are kept and restored when you select them again.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .formStyle(.grouped)
    }

    private var shortcutsTab: some View {
        Form {
            Section("Markdown") {
                ShortcutRow(title: "Bold", keys: "⌘B")
                ShortcutRow(title: "Italic", keys: "⌘I")
                ShortcutRow(title: "Link", keys: "⌘K")
                ShortcutRow(title: "Inline code", keys: "⌘E")
                ShortcutRow(title: "Indent", keys: "Tab")
                ShortcutRow(title: "Outdent", keys: "⇧Tab")
            }
            Section("Document") {
                ShortcutRow(title: "Save", keys: "⌘S")
                ShortcutRow(title: "Save as…", keys: "⇧⌘S")
                ShortcutRow(title: "Undo", keys: "⌘Z")
                ShortcutRow(title: "Redo", keys: "⇧⌘Z")
            }
            Section("View") {
                ShortcutRow(title: "Zoom in", keys: "⌘+")
                ShortcutRow(title: "Zoom out", keys: "⌘−")
            }
            Section("Tabs") {
                ShortcutRow(title: "New tab", keys: "⌘T")
                ShortcutRow(title: "Open…", keys: "⌘O")
                ShortcutRow(title: "Close tab", keys: "⌘W")
                ShortcutRow(title: "Reload page", keys: "⌘R")
                ShortcutRow(title: "Next tab", keys: "⌃Tab")
                ShortcutRow(title: "Previous tab", keys: "⌃⇧Tab")
                ShortcutRow(title: "Go to tab 1–9", keys: "⌘1–⌘9")
            }
        }
        .formStyle(.grouped)
    }
}

private struct ShortcutRow: View {
    let title: String
    let keys: String

    var body: some View {
        HStack {
            Text(title)
            Spacer()
            Text(keys)
                .font(.system(.body, design: .monospaced))
                .foregroundStyle(.secondary)
        }
    }
}
