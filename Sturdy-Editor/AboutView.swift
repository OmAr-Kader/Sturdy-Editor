//
//  AboutView.swift
//  Sturdy Editor
//
//  Created by OmAr Kader on 18/12/2026.
//

import SwiftUI
import AppKit

struct AboutView: View {

    let onCheckForUpdates: () -> Void

    private var version: String {
        Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "-"
    }

    var body: some View {
        VStack(spacing: 16) {

            Image(nsImage: NSApplication.shared.applicationIconImage)
                .resizable()
                .scaledToFit()
                .frame(width: 76, height: 76)

            VStack(spacing: 5) {
                Text("Sturdy Editor")
                    .font(.system(size: 24, weight: .semibold))

                Text("A focused native macOS editor.")
                    .font(.system(size: 13))
                    .foregroundStyle(.secondary)
            }

            Text("Version \(version)")
                .font(.system(size: 12))
                .foregroundStyle(.secondary)

            Divider()

            HStack {
                Link(
                    "© 2026 Omar Kader",
                    destination: URL(string: "https://github.com/OmAr-Kader")!
                )

                Spacer()

                Link(
                    "License",
                    destination: URL(string: "https://github.com/OmAr-Kader/Sturdy-Editor/blob/master/LICENSE")!
                )
            }
            .font(.system(size: 12))

            Button(action: onCheckForUpdates) {
                Label("Check for Updates…", systemImage: "arrow.down.circle")
            }
            .buttonStyle(.bordered)

            Spacer(minLength: 0)
        }
        .padding(28)
        .frame(width: 420, height: 320)
    }
}
