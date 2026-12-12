import SwiftUI

/// macOS Settings window (⌘,). Backed by the SwiftData record owned by `SettingsManager`.
struct SettingsView: View {

    @State private var manager: SettingsManager

    init(manager: SettingsManager) {
        _manager = State(initialValue: manager)
    }

    var body: some View {
        Form {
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
        .frame(width: 420)
    }
}
