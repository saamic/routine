import AlarmKit
import Capacitor
import SwiftUI

/// Registers the app's own plugins with the bridge (CapacitorView creates this, not the stock
/// CAPBridgeViewController).
public class RoutineBridgeViewController: CAPBridgeViewController {
    override public func capacitorDidLoad() {
        bridge?.registerPluginInstance(RoutineAlarmPlugin())
    }
}

/// JS bridge to AlarmKit (iOS 26+). The web app's step timers mirror each countdown as a system
/// timer, so it keeps counting on the Lock Screen / Dynamic Island and rings like the Clock app
/// while the app is in the background or the phone is locked. The WebView's own timers are
/// frozen then, so the system has to do the ringing.
///
/// JS side: native/src/native-shim.js (window.RoutineNativeAlarm). It learns that the user
/// stopped an alarm from the system UI when the alarm drops out of "alarmsChanged".
@objc(RoutineAlarmPlugin)
public class RoutineAlarmPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "RoutineAlarmPlugin"
    public let jsName = "RoutineAlarm"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "schedule", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pause", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resume", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancel", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "list", returnType: CAPPluginReturnPromise),
    ]

    private var updatesTask: Task<Void, Never>?

    override public func load() {
        guard #available(iOS 26.0, *) else { return }
        updatesTask = Task { [weak self] in
            for await alarms in AlarmManager.shared.alarmUpdates {
                self?.notifyListeners("alarmsChanged", data: ["alarms": Self.describe(alarms)])
            }
        }
    }

    deinit { updatesTask?.cancel() }

    /// { id: UUID string, seconds: number, title: string }. Replaces any alarm with the same id.
    @objc func schedule(_ call: CAPPluginCall) {
        guard #available(iOS 26.0, *) else { return call.unavailable("Alarms need iOS 26") }
        guard let id = alarmID(call), let seconds = call.getDouble("seconds"), seconds > 0 else {
            return call.reject("id and seconds are required")
        }
        let title = call.getString("title") ?? "Timer"
        Task {
            do {
                let manager = AlarmManager.shared
                if manager.authorizationState == .notDetermined {
                    _ = try await manager.requestAuthorization()
                }
                guard manager.authorizationState == .authorized else {
                    return call.reject("Alarms are turned off for Routine in Settings", "DENIED")
                }
                try? manager.cancel(id: id)
                let label = LocalizedStringResource(stringLiteral: title)
                let presentation = AlarmPresentation(
                    alert: .init(title: label, stopButton: AlarmButton(text: "Stop", textColor: .white, systemImageName: "stop.fill")),
                    countdown: .init(title: label),
                    paused: .init(title: label, resumeButton: AlarmButton(text: "Resume", textColor: .white, systemImageName: "play.fill"))
                )
                let attributes = AlarmAttributes(
                    presentation: presentation,
                    metadata: RoutineAlarmMetadata(title: title),
                    tintColor: Color(red: 0.91, green: 0.55, blue: 0.33)
                )
                _ = try await manager.schedule(id: id, configuration: .timer(duration: seconds, attributes: attributes))
                call.resolve()
            } catch {
                call.reject("Couldn't schedule the alarm", nil, error)
            }
        }
    }

    @objc func pause(_ call: CAPPluginCall) {
        guard #available(iOS 26.0, *), let id = alarmID(call) else { return call.resolve() }
        attempt(call) { try AlarmManager.shared.pause(id: id) }
    }

    @objc func resume(_ call: CAPPluginCall) {
        guard #available(iOS 26.0, *), let id = alarmID(call) else { return call.resolve() }
        attempt(call) { try AlarmManager.shared.resume(id: id) }
    }

    /// Silences a ringing alarm, or removes a counting-down / paused one. Resolves either way.
    @objc func cancel(_ call: CAPPluginCall) {
        guard #available(iOS 26.0, *), let id = alarmID(call) else { return call.resolve() }
        let manager = AlarmManager.shared
        try? manager.stop(id: id)
        try? manager.cancel(id: id)
        call.resolve()
    }

    @objc func list(_ call: CAPPluginCall) {
        guard #available(iOS 26.0, *) else { return call.resolve(["alarms": []]) }
        call.resolve(["alarms": Self.describe((try? AlarmManager.shared.alarms) ?? [])])
    }

    private func alarmID(_ call: CAPPluginCall) -> UUID? {
        call.getString("id").flatMap(UUID.init(uuidString:))
    }

    private func attempt(_ call: CAPPluginCall, _ action: () throws -> Void) {
        do { try action(); call.resolve() } catch { call.reject(error.localizedDescription, nil, error) }
    }

    @available(iOS 26.0, *)
    private static func describe(_ alarms: [Alarm]) -> [[String: Any]] {
        alarms.map { alarm in
            let state: String
            switch alarm.state {
            case .scheduled: state = "scheduled"
            case .countdown: state = "countdown"
            case .paused: state = "paused"
            case .alerting: state = "alerting"
            @unknown default: state = "unknown"
            }
            return ["id": alarm.id.uuidString, "state": state]
        }
    }
}
