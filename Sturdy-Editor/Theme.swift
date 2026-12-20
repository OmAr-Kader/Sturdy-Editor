//
//  Theme.swift
//  Sturdy Editor
//
//  Created by OmAr Kader on 18/12/2026.
//

import SwiftUI
import AppKit

extension Color {
    static let wash1Dark = Color(red: 0x16 / 255.0, green: 0x22 / 255.0, blue: 0x3A / 255.0) // #16223a
    static let wash2Dark = Color(red: 0x12 / 255.0, green: 0x16 / 255.0, blue: 0x1D / 255.0) // #12161d
    static let wash3Dark = Color(red: 0x10 / 255.0, green: 0x25 / 255.0, blue: 0x2A / 255.0) // #10252a

    static let wash1Light = Color(red: 0xDB / 255.0, green: 0xE7 / 255.0, blue: 0xFB / 255.0) // #dbe7fb
    static let wash2Light = Color(red: 0xE9 / 255.0, green: 0xEE / 255.0, blue: 0xF7 / 255.0) // #e9eef7
    static let wash3Light = Color(red: 0xE3 / 255.0, green: 0xF0 / 255.0, blue: 0xF1 / 255.0) // #e3f0f1
}

struct ToolbarWashAccessor: NSViewRepresentable {
    func makeNSView(context: Context) -> NSView {
        let view = NSView()

        DispatchQueue.main.async {
            guard let window = view.window else { return }

            window.titlebarAppearsTransparent = true
            window.styleMask.insert(.fullSizeContentView)

            guard let titlebarView =
                window.standardWindowButton(.closeButton)?.superview?.superview
            else {
                return
            }

            let viewportSize = window.contentView?.bounds.size
                ?? window.frame.size

            if let existing = titlebarView.subviews.first(where: {
                $0.identifier?.rawValue == "CSSWashView"
            }) as? NSHostingView<CSSWashBackground> {
                existing.rootView = CSSWashBackground(viewportSize: viewportSize)
                existing.frame = titlebarView.bounds
                return
            }

            let hostingView = NSHostingView(
                rootView: CSSWashBackground(viewportSize: viewportSize)
            )

            hostingView.identifier = NSUserInterfaceItemIdentifier("CSSWashView")
            hostingView.frame = titlebarView.bounds
            hostingView.autoresizingMask = [.width, .height]

            titlebarView.addSubview(
                hostingView,
                positioned: .below,
                relativeTo: nil
            )
        }

        return view
    }

    func updateNSView(_ nsView: NSView, context: Context) {}
}

struct CSSWashBackground: View {
    @Environment(\.colorScheme) private var colorScheme

    let viewportSize: CGSize

    private var wash1: Color {
        colorScheme == .dark ? .wash1Dark : .wash1Light
    }

    private var wash2: Color {
        colorScheme == .dark ? .wash2Dark : .wash2Light
    }

    private var wash3: Color {
        colorScheme == .dark ? .wash3Dark : .wash3Light
    }

    var body: some View {
        GeometryReader { proxy in
            let size = proxy.size
            let vmax = max(viewportSize.width, viewportSize.height)

            let bottomTrailing = UnitPoint(
                x: viewportSize.width / max(size.width, 1),
                y: viewportSize.height / max(size.height, 1)
            )

            ZStack {
                wash2

                RadialGradient(
                    stops: [
                        .init(color: wash3, location: 0),
                        .init(color: .clear, location: 0.65)
                    ],
                    center: bottomTrailing,
                    startRadius: 0,
                    endRadius: vmax * 0.40
                )
                .scaleEffect(x: 1.25, y: 1.0, anchor: bottomTrailing)

                RadialGradient(
                    stops: [
                        .init(color: wash1, location: 0),
                        .init(color: .clear, location: 0.65)
                    ],
                    center: .topLeading,
                    startRadius: 0,
                    endRadius: vmax * 0.40
                )
                .scaleEffect(x: 1.5, y: 1.0, anchor: .topLeading)
            }
        }
    }
}
