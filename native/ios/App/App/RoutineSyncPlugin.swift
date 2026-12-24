import Capacitor
import Security
import UIKit

/// JS bridge to RoutineSyncClient (Wi-Fi sync with the Mac app).
/// JS side: native/src/native-shim.js (window.RoutineSync).
@objc(RoutineSyncPlugin)
public class RoutineSyncPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "RoutineSyncPlugin"
    public let jsName = "RoutineSync"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pair", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "confirm", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancel", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "unpair", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "send", returnType: CAPPluginReturnPromise),
    ]

    private lazy var client: RoutineSyncClient = {
        let c = RoutineSyncClient(deviceName: UIDevice.current.name, paired: PairingKeychain.load(), store: PairingKeychain.save)
        c.onState = { [weak self] s in self?.notifyListeners("state", data: Self.describe(s)) }
        c.onMessage = { [weak self] d in self?.notifyListeners("message", data: ["data": d]) }
        return c
    }()

    override public func load() {
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(shown), name: UIApplication.willEnterForegroundNotification, object: nil)
        center.addObserver(self, selector: #selector(hidden), name: UIApplication.didEnterBackgroundNotification, object: nil)
    }

    @objc private func shown() { client.resume() }
    @objc private func hidden() { client.suspend() }

    /// Resolves the current { status, code?, peer? }; changes arrive as "state" events.
    @objc func start(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if UIApplication.shared.applicationState != .background { self.client.resume() }
            call.resolve(Self.describe(self.client.state))
        }
    }
    @objc func pair(_ call: CAPPluginCall) { run(call) { $0.pair() } }
    /// { code: string }, as shown to the user.
    @objc func confirm(_ call: CAPPluginCall) {
        guard let code = call.getString("code") else { return call.reject("code is required") }
        run(call) { $0.confirm(code) }
    }
    @objc func cancel(_ call: CAPPluginCall) { run(call) { $0.cancel() } }
    @objc func unpair(_ call: CAPPluginCall) { run(call) { $0.unpair() } }
    /// { data: string }. Dropped when not connected; a full snapshot is exchanged on every connect.
    @objc func send(_ call: CAPPluginCall) {
        guard let data = call.getString("data") else { return call.reject("data is required") }
        run(call) { $0.send(data) }
    }

    private func run(_ call: CAPPluginCall, _ body: @escaping (RoutineSyncClient) -> Void) {
        DispatchQueue.main.async { body(self.client); call.resolve() }
    }
    private static func describe(_ s: RoutineSyncClient.State) -> [String: Any] {
        var d: [String: Any] = ["status": s.status]
        if let code = s.code { d["code"] = code }
        if let peer = s.peer { d["peer"] = peer }
        return d
    }
}

/// The pairing key lives in the keychain, on this device only.
private enum PairingKeychain {
    static let query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "co.gatho.routine.sync",
        kSecAttrAccount as String: "mac",
    ]
    static func load() -> RoutineSyncClient.Pairing? {
        var out: CFTypeRef?
        guard SecItemCopyMatching(query.merging([kSecReturnData as String: true]) { $1 } as CFDictionary, &out) == errSecSuccess,
              let data = out as? Data else { return nil }
        return try? JSONDecoder().decode(RoutineSyncClient.Pairing.self, from: data)
    }
    static func save(_ p: RoutineSyncClient.Pairing?) {
        SecItemDelete(query as CFDictionary)
        guard let p, let data = try? JSONEncoder().encode(p) else { return }
        let status = SecItemAdd(query.merging([
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]) { $1 } as CFDictionary, nil)
        // Sync still works until the app quits; it would just have to be paired again.
        if status != errSecSuccess { CAPLog.print("RoutineSync: couldn't save the pairing, keychain error \(status)") }
    }
}
