import AlarmKit

/// Attached to every alarm the app schedules, and read back by the Live Activity. This file is
/// compiled into both the app and the RoutineTimerWidget extension: ActivityKit matches the two
/// sides by this type, so it must be one shared definition.
@available(iOS 26.0, *)
struct RoutineAlarmMetadata: AlarmMetadata {
    var title: String
}
