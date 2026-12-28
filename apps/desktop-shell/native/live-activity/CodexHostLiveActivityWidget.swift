import ActivityKit
import SwiftUI
import WidgetKit

private func widgetLocalized(_ key: String) -> String {
    NSLocalizedString(key, tableName: nil, bundle: .main, value: key, comment: "")
}

private func widgetLocalizedFormat(_ key: String, _ arguments: CVarArg...) -> String {
    let template = widgetLocalized(key)
    return String(format: template, locale: .autoupdatingCurrent, arguments: arguments)
}

@available(macOS 27.3, *)
struct CodexHostLiveActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: CodexHostLiveActivityAttributes.self) { context in
            MacLiveActivityContentView(
                attributes: context.attributes,
                state: context.state
            )
            .widgetURL(context.attributes.deepLinkURL(for: context.state))
            .activityBackgroundTint(Color(red: 0.08, green: 0.09, blue: 0.11).opacity(0.94))
            .activitySystemActionForegroundColor(.white)
        } dynamicIsland: { context in
            let style = LiveActivityPhaseStyle(phase: context.state.phase)

            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: 6) {
                        Image(systemName: style.symbolName)
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(style.tintColor)

                        Text(context.attributes.hostName.isEmpty ? "codexhost" : context.attributes.hostName)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    .padding(.leading, 4)
                }

                DynamicIslandExpandedRegion(.trailing) {
                    ExpandedCountBadge(state: context.state, style: style)
                        .padding(.trailing, 4)
                }

                DynamicIslandExpandedRegion(.bottom) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(displayTitle(state: context.state, hostName: context.attributes.hostName))
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.primary)
                            .lineLimit(1)

                        HStack(spacing: 6) {
                            Text(displaySubtitle(state: context.state, style: style))
                                .font(.caption)
                                .foregroundStyle(style.phase == "needs_you" ? style.tintColor : .secondary)
                                .lineLimit(1)

                            if let startDate = runningStartDate(for: context.state) {
                                Text("·")
                                    .font(.caption)
                                    .foregroundStyle(.tertiary)
                                Text(startDate, style: .timer)
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 4)
                    .padding(.top, 2)
                }
            } compactLeading: {
                Image(systemName: style.symbolName)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(style.tintColor)
            } compactTrailing: {
                CompactTrailingBadge(state: context.state, style: style)
            } minimal: {
                Image(systemName: style.symbolName)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(style.tintColor)
            }
            .widgetURL(context.attributes.deepLinkURL(for: context.state))
            .keylineTint(style.tintColor)
        }
        .supplementalActivityFamilies([.small])
    }
}

@available(macOS 27.3, *)
private func runningStartDate(for state: CodexHostLiveActivityAttributes.ContentState) -> Date? {
    guard state.phase == "running",
          let startedAt = state.runningStartedAt,
          startedAt > 0 else {
        return nil
    }
    return Date(timeIntervalSince1970: TimeInterval(startedAt))
}

private struct LiveActivityPhaseStyle {
    let phase: String

    var tintColor: Color {
        switch phase {
        case "needs_you":
            return Color(red: 0.96, green: 0.65, blue: 0.14)
        case "running":
            return Color(red: 0.18, green: 0.78, blue: 0.72)
        case "completed":
            return Color(red: 0.20, green: 0.78, blue: 0.45)
        case "error":
            return Color(red: 0.94, green: 0.30, blue: 0.28)
        default:
            return Color(red: 0.18, green: 0.78, blue: 0.72)
        }
    }

    var symbolName: String {
        switch phase {
        case "needs_you":
            return "exclamationmark.circle.fill"
        case "running":
            return "bolt.fill"
        case "completed":
            return "checkmark.circle.fill"
        case "error":
            return "xmark.octagon.fill"
        default:
            return "bolt.fill"
        }
    }

    var fallbackSubtitle: String {
        switch phase {
        case "needs_you":
            return widgetLocalized("live_activity.fallback.needs_you")
        case "running":
            return widgetLocalized("live_activity.fallback.running")
        case "completed":
            return widgetLocalized("live_activity.fallback.completed")
        case "error":
            return widgetLocalized("live_activity.fallback.error")
        default:
            return widgetLocalized("live_activity.fallback.active")
        }
    }

    var shortStatusLabel: String {
        switch phase {
        case "needs_you":
            return widgetLocalized("live_activity.status.action")
        case "running":
            return widgetLocalized("live_activity.status.running")
        case "completed":
            return widgetLocalized("live_activity.status.done")
        case "error":
            return widgetLocalized("live_activity.status.error")
        default:
            return widgetLocalized("live_activity.status.active")
        }
    }
}

@available(macOS 27.3, *)
private func displayTitle(
    state: CodexHostLiveActivityAttributes.ContentState,
    hostName: String
) -> String {
    let trimmed = state.title.trimmingCharacters(in: .whitespacesAndNewlines)
    if !trimmed.isEmpty { return trimmed }
    let cleanHost = hostName.trimmingCharacters(in: .whitespacesAndNewlines)
    return cleanHost.isEmpty ? "codexhost" : cleanHost
}

@available(macOS 27.3, *)
private func displaySubtitle(
    state: CodexHostLiveActivityAttributes.ContentState,
    style: LiveActivityPhaseStyle
) -> String {
    let trimmed = state.subtitle.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? style.fallbackSubtitle : trimmed
}

@available(macOS 27.3, *)
private struct MacLiveActivityContentView: View {
    @Environment(\.activityFamily) private var activityFamily
    let attributes: CodexHostLiveActivityAttributes
    let state: CodexHostLiveActivityAttributes.ContentState

    var body: some View {
        let style = LiveActivityPhaseStyle(phase: state.phase)

        if activityFamily == .small {
            HStack(spacing: 8) {
                Image(systemName: style.symbolName)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(style.tintColor)

                VStack(alignment: .leading, spacing: 2) {
                    Text(displayTitle(state: state, hostName: attributes.hostName))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.white)
                        .lineLimit(1)

                    Text(displaySubtitle(state: state, style: style))
                        .font(.caption2)
                        .foregroundStyle(
                            state.phase == "needs_you"
                                ? style.tintColor
                                : Color.white.opacity(0.76)
                        )
                        .lineLimit(1)
                }

                Spacer(minLength: 4)

                CompactTrailingBadge(state: state, style: style)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
        } else {
            VStack(alignment: .leading, spacing: 9) {
                HStack(spacing: 6) {
                    Image(systemName: style.symbolName)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(style.tintColor)

                    Text(attributes.hostName.isEmpty ? "codexhost" : attributes.hostName)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(Color.white.opacity(0.76))
                        .lineLimit(1)

                    Spacer(minLength: 8)

                    CountPillsRow(state: state, style: style)
                }

                VStack(alignment: .leading, spacing: 3) {
                    Text(displayTitle(state: state, hostName: attributes.hostName))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.white)
                        .lineLimit(1)

                    HStack(spacing: 6) {
                        Text(displaySubtitle(state: state, style: style))
                            .font(.caption.weight(state.phase == "needs_you" ? .medium : .regular))
                            .foregroundStyle(
                                state.phase == "needs_you"
                                    ? style.tintColor
                                    : Color.white.opacity(0.76)
                            )
                            .lineLimit(1)

                        if let startDate = runningStartDate(for: state) {
                            Text("·")
                                .font(.caption)
                                .foregroundStyle(Color.white.opacity(0.42))
                            Text(startDate, style: .timer)
                                .font(.caption.weight(.medium).monospacedDigit())
                                .foregroundStyle(Color.white.opacity(0.82))
                                .lineLimit(1)
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
        }
    }
}

@available(macOS 27.3, *)
private struct CountPillsRow: View {
    let state: CodexHostLiveActivityAttributes.ContentState
    let style: LiveActivityPhaseStyle

    var body: some View {
        HStack(spacing: 6) {
            if state.pendingCount > 0 {
                StatusCapsule(
                    icon: "exclamationmark.circle.fill",
                    text: state.phase == "needs_you"
                        ? widgetLocalizedFormat("live_activity.status.action_count", state.pendingCount)
                        : "\(state.pendingCount)",
                    tint: Color(red: 0.96, green: 0.65, blue: 0.14)
                )
            }
            if state.runningCount > 0 {
                StatusCapsule(
                    icon: "bolt.fill",
                    text: "\(state.runningCount)",
                    tint: Color(red: 0.18, green: 0.78, blue: 0.72)
                )
            }
            if state.pendingCount == 0 && state.runningCount == 0 {
                StatusCapsule(
                    icon: style.symbolName,
                    text: style.shortStatusLabel,
                    tint: style.tintColor
                )
            }
        }
    }
}

private struct StatusCapsule: View {
    let icon: String
    let text: String
    let tint: Color

    var body: some View {
        HStack(spacing: 3) {
            Image(systemName: icon)
                .font(.system(size: 10, weight: .semibold))
            Text(text)
                .font(.caption2.weight(.semibold).monospacedDigit())
        }
        .foregroundStyle(tint)
        .padding(.horizontal, 7)
        .padding(.vertical, 3)
        .background(tint.opacity(0.20), in: Capsule())
    }
}

@available(macOS 27.3, *)
private struct ExpandedCountBadge: View {
    let state: CodexHostLiveActivityAttributes.ContentState
    let style: LiveActivityPhaseStyle

    var body: some View {
        if state.pendingCount > 0 {
            StatusCapsule(
                icon: "exclamationmark.circle.fill",
                text: widgetLocalizedFormat("live_activity.status.action_count", state.pendingCount),
                tint: Color(red: 0.96, green: 0.65, blue: 0.14)
            )
        } else if state.runningCount > 0 {
            StatusCapsule(
                icon: "bolt.fill",
                text: "\(state.runningCount)",
                tint: Color(red: 0.18, green: 0.78, blue: 0.72)
            )
        } else {
            StatusCapsule(
                icon: style.symbolName,
                text: style.shortStatusLabel,
                tint: style.tintColor
            )
        }
    }
}

@available(macOS 27.3, *)
private struct CompactTrailingBadge: View {
    let state: CodexHostLiveActivityAttributes.ContentState
    let style: LiveActivityPhaseStyle

    var body: some View {
        switch state.phase {
        case "needs_you":
            Text(state.pendingCount > 0 ? "\(state.pendingCount)" : "!")
                .font(.caption2.weight(.bold).monospacedDigit())
                .foregroundStyle(.black)
                .padding(.horizontal, 6)
                .padding(.vertical, 1)
                .background(style.tintColor, in: Capsule())
        case "running":
            Text(state.runningCount > 0 ? "\(state.runningCount)" : "…")
                .font(.caption2.weight(.bold).monospacedDigit())
                .foregroundStyle(style.tintColor)
        case "completed":
            Image(systemName: "checkmark")
                .font(.system(size: 11, weight: .bold))
                .foregroundStyle(style.tintColor)
        case "error":
            Text("!")
                .font(.caption2.weight(.bold))
                .foregroundStyle(style.tintColor)
        default:
            Text(state.runningCount > 0 ? "\(state.runningCount)" : "•")
                .font(.caption2.weight(.bold).monospacedDigit())
                .foregroundStyle(style.tintColor)
        }
    }
}
