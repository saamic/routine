import ActivityKit
import AlarmKit
import SwiftUI
import WidgetKit

// Live Activity for the app's step timers: the Lock Screen banner and the Dynamic Island while
// a timer counts down or is paused. AlarmKit draws the ringing alert itself. Controls stay in
// the app on purpose: the web UI owns the timer state, so there are no buttons here to drift
// out of sync with it.

@main
struct RoutineTimerWidgetBundle: WidgetBundle {
    var body: some Widget { RoutineTimerLiveActivity() }
}

struct RoutineTimerLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: AlarmAttributes<RoutineAlarmMetadata>.self) { context in
            HStack(alignment: .center) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(title(context)).font(.headline).lineLimit(2)
                    Text(status(context.state)).font(.subheadline).foregroundStyle(.secondary)
                }
                Spacer()
                Remaining(state: context.state)
                    .font(.system(size: 44, weight: .light, design: .rounded))
                    .foregroundStyle(context.attributes.tintColor)
            }
            .padding()
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Label(title(context), systemImage: "timer").lineLimit(1)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Remaining(state: context.state)
                        .font(.title2.weight(.light))
                        .foregroundStyle(context.attributes.tintColor)
                }
            } compactLeading: {
                Image(systemName: "timer").foregroundStyle(context.attributes.tintColor)
            } compactTrailing: {
                Remaining(state: context.state)
                    .frame(maxWidth: 48)
                    .foregroundStyle(context.attributes.tintColor)
            } minimal: {
                Image(systemName: "timer").foregroundStyle(context.attributes.tintColor)
            }
        }
    }

    private func title(_ context: ActivityViewContext<AlarmAttributes<RoutineAlarmMetadata>>) -> String {
        context.attributes.metadata?.title ?? "Timer"
    }

    private func status(_ state: AlarmPresentationState) -> String {
        switch state.mode {
        case .countdown: "Timer"
        case .paused: "Paused"
        case .alert: "Done"
        @unknown default: ""
        }
    }
}

/// Time left: ticks down live while counting (the system animates it, no updates needed),
/// frozen while paused.
private struct Remaining: View {
    let state: AlarmPresentationState

    var body: some View {
        Group {
            switch state.mode {
            case .countdown(let countdown):
                Text(timerInterval: countdown.startDate...countdown.fireDate, countsDown: true)
            case .paused(let paused):
                Text(Self.clock(paused.totalCountdownDuration - paused.previouslyElapsedDuration))
            case .alert:
                Text("0:00")
            @unknown default:
                Text("")
            }
        }
        .monospacedDigit()
        .multilineTextAlignment(.trailing)
    }

    private static func clock(_ seconds: TimeInterval) -> String {
        let s = max(0, Int(seconds.rounded()))
        return String(format: "%d:%02d", s / 60, s % 60)
    }
}
