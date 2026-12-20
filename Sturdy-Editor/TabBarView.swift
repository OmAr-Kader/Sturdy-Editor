import SwiftUI

/// Browser-style tab strip with gesture-driven reordering.
///
/// The dragged tab is rendered in a separate overlay while its original layout
/// slot stays hidden. This avoids AppKit's native drag preview snapping back to
/// the source position while SwiftUI is simultaneously changing the tab order.
struct TabBarView: View {

    @Binding var viewModel: BrowserViewModel

    @State private var tabFrames: [String: CGRect] = [:]
    @State private var draggedTabID: String?
    @State private var draggedTabSize: CGSize = .zero
    @State private var dragGrabOffset: CGPoint = .zero
    @State private var dragLocation: CGPoint = .zero

    var body: some View {
        ViewThatFits(in: .horizontal) {
            tabs
                .frame(maxWidth: .infinity, alignment: .leading)

            ScrollViewReader { proxy in
                ScrollView(.horizontal, showsIndicators: false) {
                    tabs
                }
                .onChange(of: viewModel.selectedTabID) { _, newValue in
                    guard let newValue else { return }
                    proxy.scrollTo(newValue)
                }
            }
        }
        .frame(height: 32)
    }

    private var tabs: some View {
        HStack(spacing: 6) {
            ForEach(viewModel.tabs) { tab in
                TabItemView(
                    tab: tab,
                    isSelected: tab.uuid == viewModel.selectedTabID,
                    onSelect: { viewModel.selectTab(tab) },
                    onClose: { viewModel.closeTab(tab) }
                )
                .id(tab.uuid)
                .background {
                    GeometryReader { geometry in
                        Color.clear.preference(
                            key: TabFramePreferenceKey.self,
                            value: [tab.uuid: geometry.frame(in: .named("tab-strip"))]
                        )
                    }
                }
                .contentShape(Rectangle())
                .gesture(
                    DragGesture(minimumDistance: 4, coordinateSpace: .named("tab-strip"))
                        .onChanged { value in
                            updateDrag(tabID: tab.uuid, value: value)
                        }
                        .onEnded { value in
                            guard draggedTabID == tab.uuid else { return }
                            updateDrag(tabID: tab.uuid, value: value)
                            finishDrag(tabID: tab.uuid)
                        }
                )
                // Keep the original view in layout so sibling geometry stays stable;
                // the visible representation is the independent overlay below.
                .opacity(draggedTabID == tab.uuid ? 0 : 1)
            }
        }
        .padding(.horizontal, 2)
        .padding(.vertical, 3)
        .coordinateSpace(name: "tab-strip")
        .onPreferenceChange(TabFramePreferenceKey.self) { tabFrames = $0 }
        .overlay(alignment: .topLeading) {
            if let draggedTabID,
               let tab = viewModel.tabs.first(where: { $0.uuid == draggedTabID }),
               draggedTabSize.width > 0 {
                TabItemView(
                    tab: tab,
                    isSelected: tab.uuid == viewModel.selectedTabID,
                    onSelect: {},
                    onClose: {}
                )
                .frame(width: draggedTabSize.width, height: draggedTabSize.height)
                .position(dragLocation)
                .shadow(color: .black.opacity(0.20), radius: 5, y: 2)
                .zIndex(1)
                .allowsHitTesting(false)
                .transition(.opacity)
            }
        }
        .animation(.easeOut(duration: 0.16), value: viewModel.selectedTabID)
    }

    private func updateDrag(tabID: String, value: DragGesture.Value) {
        if draggedTabID == nil {
            guard let frame = tabFrames[tabID] else { return }
            draggedTabID = tabID
            draggedTabSize = frame.size
            dragGrabOffset = CGPoint(
                x: value.startLocation.x - frame.minX,
                y: value.startLocation.y - frame.minY
            )
        }

        guard draggedTabID == tabID else { return }

        // Keep the same point of the tab under the pointer, rather than jumping
        // its center to the cursor when the drag begins.
        dragLocation = CGPoint(
            x: value.location.x - dragGrabOffset.x + draggedTabSize.width / 2,
            y: value.location.y - dragGrabOffset.y + draggedTabSize.height / 2
        )

        reorderIfNeeded(sourceID: tabID)
    }

    private func reorderIfNeeded(sourceID: String) {
        guard let sourceIndex = viewModel.tabs.firstIndex(where: { $0.uuid == sourceID }) else {
            return
        }

        // Work out the insertion slot from the other tabs' current visual midpoints.
        // The dragged tab is excluded because its hidden layout slot is only a placeholder.
        let otherTabsByPosition = viewModel.tabs
            .filter { $0.uuid != sourceID }
            .compactMap { tab -> (id: String, midpoint: CGFloat)? in
                guard let frame = tabFrames[tab.uuid] else { return nil }
                return (id: tab.uuid, midpoint: frame.midX)
            }
            .sorted { $0.midpoint < $1.midpoint }

        let insertionIndex = otherTabsByPosition.prefix { $0.midpoint < dragLocation.x }.count
        guard insertionIndex != sourceIndex else { return }

        // `reorderTab(from:to:)` inserts relative to the destination's original index.
        // Translate the desired post-removal insertion slot into the matching tab ID.
        let destinationIndex = insertionIndex < sourceIndex ? insertionIndex : insertionIndex - 1
        guard otherTabsByPosition.indices.contains(destinationIndex) else { return }
        let destinationID = otherTabsByPosition[destinationIndex].id

        withAnimation(.snappy(duration: 0.18)) {
            viewModel.reorderTab(from: sourceID, to: destinationID)
        }
    }

    private func finishDrag(tabID: String) {
        guard let frame = tabFrames[tabID] else {
            withAnimation(.easeOut(duration: 0.10)) {
                draggedTabID = nil
                draggedTabSize = .zero
            }
            return
        }

        // Settle the overlay onto the final tab slot, then reveal the real tab.
        // This prevents the dragged representation from visibly snapping back.
        withAnimation(.snappy(duration: 0.12), completionCriteria: .logicallyComplete) {
            dragLocation = CGPoint(x: frame.midX, y: frame.midY)
        } completion: {
            guard draggedTabID == tabID else { return }
            withAnimation(.easeOut(duration: 0.08)) {
                draggedTabID = nil
                draggedTabSize = .zero
            }
        }
    }
}

private struct TabFramePreferenceKey: PreferenceKey {
    static var defaultValue: [String: CGRect] = [:]

    static func reduce(value: inout [String: CGRect], nextValue: () -> [String: CGRect]) {
        value.merge(nextValue(), uniquingKeysWith: { _, newValue in newValue })
    }
}

private struct TabItemView: View {

    var tab: BrowserTab
    let isSelected: Bool
    let onSelect: () -> Void
    let onClose: () -> Void

    @State private var isHovering = false
    @State private var isHoveringClose = false
    @State private var title: String = ""

    private let shape = RoundedRectangle(cornerRadius: 9, style: .continuous)

    init(tab: BrowserTab, isSelected: Bool, onSelect: @escaping () -> Void, onClose: @escaping () -> Void) {
        self.tab = tab
        self.isSelected = isSelected
        self.onSelect = onSelect
        self.onClose = onClose
        self._title = State(initialValue: tab.title)
    }

    var body: some View {
        HStack(spacing: 7) {
            // Fixed 16pt slot: spinner, warning and file icon never change the tab's width.
            Group {
                /*if tab.isLoading {
                    ProgressView()
                        .controlSize(.mini)
                } else */if tab.loadFailed {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(.orange)
                        .font(.system(size: 10))
                } else {
                    FileIconView(fileName: tab.fileName)      // devicons (Rust) glyph + colour
                }
            }
            .frame(width: 16, height: 16)

            Text(title)
                .font(.system(size: 12, weight: .regular))      // same weight selected or not: no truncation jitter
                .foregroundStyle(isSelected ? .primary : .secondary)
                .lineLimit(1)
                .truncationMode(.tail)
                .frame(maxWidth: .infinity, alignment: .leading)

            // The close button always owns its slot; only its visibility changes.
            Button(action: onClose) {
                Image(systemName: "xmark")
                    .font(.system(size: 8, weight: .bold))
                    .foregroundStyle(isHoveringClose ? .primary : .secondary)
                    .frame(width: 16, height: 16)
                    .background(Circle().fill(Color.primary.opacity(isHoveringClose ? 0.14 : 0)))
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .onHover { isHoveringClose = $0 }
            .opacity(isHovering || isSelected ? 1 : 0)
            .allowsHitTesting(isHovering || isSelected)
        }
        .padding(.horizontal, 9)
        // Fixed ideal (110) keeps ViewThatFits deterministic; max (160) caps the stretch.
        .frame(minWidth: 110, idealWidth: 110, maxWidth: 180)
        .frame(height: 26)
        .background(shape.fill(backgroundStyle))
        .overlay(shape.strokeBorder(borderColor, lineWidth: 1))
        .shadow(color: .black.opacity(isSelected ? 0.14 : 0), radius: 3, y: 1)
        .scaleEffect(isHovering && !isSelected ? 1.015 : 1)
        .animation(.easeOut(duration: 0.16), value: isSelected)
        .animation(.easeOut(duration: 0.12), value: isHovering)
        .animation(.easeOut(duration: 0.12), value: isHoveringClose)
        .contentShape(shape)
        .onTapGesture(perform: onSelect)
        .onHover { isHovering = $0 }
        .onChange(of: tab.title) { _, new in
            guard new.lowercased() != "Markdown Editor".lowercased() else { return }
            withAnimation {
                title = new
            }
        }
    }

    private var backgroundStyle: AnyShapeStyle {
        if isSelected {
            return AnyShapeStyle(
                LinearGradient(
                    colors: [Color.accentColor.opacity(0.32), Color.accentColor.opacity(0.14)],
                    startPoint: .top,
                    endPoint: .bottom
                )
            )
        } else if isHovering {
            return AnyShapeStyle(Color.primary.opacity(0.08))
        } else {
            return AnyShapeStyle(Color.primary.opacity(0.03))
        }
    }

    private var borderColor: Color {
        if isSelected {
            return Color.accentColor.opacity(0.45)
        } else if isHovering {
            return Color.primary.opacity(0.12)
        } else {
            return .clear
        }
    }
}
