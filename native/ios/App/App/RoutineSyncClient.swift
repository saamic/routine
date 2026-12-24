import CryptoKit
import Foundation
import Network

/// Wi-Fi sync, iPhone side: finds the Mac app over Bonjour, connects, and relays opaque strings
/// between the two pages. The wire format and pairing scheme are documented in desktop/sync.js,
/// the other end; what the strings mean is decided in index.html (`Sync`).
///
/// iOS suspends the app soon after it leaves the screen, so the connection is dropped on the way out
/// (`suspend`) and re-made on return (`resume`). Everything here runs on the main queue.
final class RoutineSyncClient {
    struct Pairing: Codable { let key: Data; let name: String }
    struct State: Equatable { var status: String; var code: String?; var peer: String? }

    var onState: ((State) -> Void)?
    var onMessage: ((String) -> Void)?
    private(set) var state = State(status: "unpaired")

    private static let service = "_routine-sync._tcp"
    private static let maxFrame = 256 * 1024
    private static let publicKeyBytes = 97   // an uncompressed P-384 point

    private let deviceName: String
    private let store: (Pairing?) -> Void
    private var paired: Pairing?
    private var browser: NWBrowser?
    private var found: [NWEndpoint] = []
    private var next = 0
    private var active = false            // the app is on screen
    private var pairingMode = false
    private var link: Link?
    private var retry: DispatchWorkItem?

    /// One connection and where it is in the handshake.
    private final class Link {
        enum Step { case commit, reveal, confirm, resume, auth, live }
        let connection: NWConnection
        var step: Step
        let nonce = Data(SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) })
        let privateKey = P384.KeyAgreement.PrivateKey()
        var commitment = Data()
        var peerName = "Mac"
        var key: Data?
        var mine = false, theirs = false
        var rx: SymmetricKey?, tx: SymmetricKey?
        var rxN: UInt64 = 0, txN: UInt64 = 0
        var lastHeard = Date()
        var timer: Timer?
        init(_ c: NWConnection, _ s: Step) { connection = c; step = s }
    }
    private struct Bad: Error {}

    init(deviceName: String, paired: Pairing?, store: @escaping (Pairing?) -> Void) {
        self.deviceName = deviceName
        self.paired = paired
        self.store = store
        state = State(status: paired == nil ? "unpaired" : "offline", peer: paired?.name)
    }

    // MARK: Controls

    func resume() { active = true; browseIfNeeded(); connectSoon(0) }
    func suspend() {
        active = false
        endPairingIfRevealed()
        drop(); stopBrowsing(); rest()
    }
    func pair() {
        guard paired == nil else { return }
        pairingMode = true
        browseIfNeeded(); connectSoon(0); rest()
    }
    /// `code`: the one the user was looking at when they said it matches.
    func confirm(_ code: String) {
        guard let l = link, l.step == .confirm, !l.mine, state.status == "confirm", code == state.code else { return }
        l.mine = true
        send(["t": "ok"], on: l)
        set(State(status: "waiting", peer: l.peerName))
        finishPairing(l)
    }
    func cancel() {
        guard pairingMode else { return }
        pairingMode = false
        drop(); stopBrowsing(); rest()
    }
    func unpair() {
        if let l = link, l.step == .live { send(["t": "unpair"], on: l, thenClose: true); link = nil; l.timer?.invalidate() }
        forget()
    }
    func send(_ data: String) {
        if let l = link, l.step == .live { send(["t": "msg", "d": data], on: l) }
    }

    // MARK: State

    private func set(_ s: State) { if s != state { state = s; onState?(s) } }
    private func rest() {
        if let l = link, l.step == .live { set(State(status: "connected", peer: paired?.name)) }
        else if let p = paired { set(State(status: "offline", peer: p.name)) }
        else { set(State(status: pairingMode ? "searching" : "unpaired")) }
    }
    private func forget() { paired = nil; store(nil); drop(); stopBrowsing(); rest() }

    // MARK: Finding the Mac

    private func browseIfNeeded() {
        // Browsing is what triggers iOS's local-network prompt, so it waits until the user has
        // paired or asked to.
        guard active, browser == nil, paired != nil || pairingMode else { return }
        let b = NWBrowser(for: .bonjour(type: Self.service, domain: nil), using: .tcp)
        b.browseResultsChangedHandler = { [weak self] results, _ in
            self?.found = results.map(\.endpoint).sorted { "\($0)" < "\($1)" }
            self?.connectSoon(0)
        }
        b.stateUpdateHandler = { [weak self, weak b] s in
            guard case .failed = s, let self, self.browser === b else { return }
            self.stopBrowsing()
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) { self.browseIfNeeded() }
        }
        browser = b
        b.start(queue: .main)
    }
    private func stopBrowsing() { browser?.cancel(); browser = nil; found = []; retry?.cancel(); retry = nil }

    private func connectSoon(_ delay: TimeInterval) {
        retry?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.connect() }
        retry = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    private func connect() {
        guard active, link == nil, !found.isEmpty, paired != nil || pairingMode else { return }
        // More than one Mac may be running Routine; the ones we aren't paired with say no.
        let endpoint = found[next % found.count]
        next += 1
        let c = NWConnection(to: endpoint, using: .tcp)
        let l = Link(c, paired == nil ? .commit : .resume)
        link = l
        c.stateUpdateHandler = { [weak self, weak l] s in
            guard let self, let l, self.link === l else { return }
            switch s {
            case .ready:
                if let p = self.paired {
                    self.send(["t": "resume", "id": Self.pairID(p.key), "n": l.nonce.base64EncodedString()], on: l)
                } else {
                    self.send(["t": "pair", "name": self.deviceName], on: l)
                }
                self.receive(l)
            case .waiting, .failed: self.lost(l)
            default: break
            }
        }
        // Pings keep the Mac from timing us out, and catch a connection that died silently.
        l.timer = Timer.scheduledTimer(withTimeInterval: 10, repeats: true) { [weak self, weak l] _ in
            guard let self, let l else { return }
            if l.step == .live { self.send(["t": "ping"], on: l) }
            let limit: TimeInterval = l.step == .confirm ? 120 : l.step == .live ? 25 : 9
            if Date().timeIntervalSince(l.lastHeard) > limit { self.lost(l) }
        }
        c.start(queue: .main)
    }

    private func drop() { link?.timer?.invalidate(); link?.connection.cancel(); link = nil }
    private func lost(_ l: Link) {
        guard link === l else { return }
        endPairingIfRevealed()
        drop(); rest(); connectSoon(2)
    }
    /// Once our key is out, the other end can work out the code. Retrying by ourselves would hand
    /// someone in the middle guess after guess, so the user has to tap Pair again.
    private func endPairingIfRevealed() {
        guard pairingMode, let l = link, l.step == .reveal || l.step == .confirm else { return }
        pairingMode = false
        stopBrowsing()
    }

    // MARK: Protocol

    private func handle(_ m: [String: Any], _ l: Link) throws {
        l.lastHeard = Date()
        switch (l.step, m["t"] as? String) {
        case (.commit, "commit"):
            l.commitment = try bytes(m["c"])
            l.peerName = String((m["name"] as? String ?? "Mac").prefix(60))
            l.step = .reveal
            send(["t": "key", "pk": l.privateKey.publicKey.x963Representation.base64EncodedString(),
                  "n": l.nonce.base64EncodedString()], on: l)
        case (.reveal, "reveal"):
            let pk = try bytes(m["pk"], Self.publicKeyBytes), n = try bytes(m["n"])
            guard Self.sha("routine-commit", pk, n) == l.commitment else { throw Bad() }
            let shared = try l.privateKey.sharedSecretFromKeyAgreement(with: .init(x963Representation: pk))
            let transcript = Self.sha("routine-pair-v1", pk, n, l.privateKey.publicKey.x963Representation, l.nonce)
            let key = shared.hkdfDerivedSymmetricKey(using: SHA256.self, salt: transcript,
                                                     sharedInfo: Data("routine-key-v1".utf8), outputByteCount: 32)
                .withUnsafeBytes { Data($0) }
            l.key = key
            startSecure(l, key: key, macNonce: n)
            l.step = .confirm
            let sas = Self.sha("routine-sas", transcript).prefix(4).reduce(UInt32(0)) { $0 << 8 | UInt32($1) }
            set(State(status: "confirm", code: String(format: "%06d", sas % 1_000_000), peer: l.peerName))
        case (.confirm, "ok"):
            l.theirs = true
            finishPairing(l)
        case (.resume, "resume"):
            guard let p = paired else { throw Bad() }
            startSecure(l, key: p.key, macNonce: try bytes(m["n"]))
            l.step = .auth
            send(["t": "hi"], on: l)
        case (.auth, "hi"):
            l.step = .live
            rest()
        case (.live, "pong"): break
        case (.live, "msg"): onMessage?(m["d"] as? String ?? "")
        case (.live, "unpair"): forget()
        default: throw Bad()   // includes "no": try the next Mac, or this one again shortly
        }
    }

    private func finishPairing(_ l: Link) {
        guard l.mine, l.theirs, let key = l.key else { return }
        let p = Pairing(key: key, name: l.peerName)
        paired = p; pairingMode = false
        store(p)
        l.step = .live
        rest()
    }

    private func bytes(_ v: Any?, _ count: Int = 32) throws -> Data {
        guard let s = v as? String, let d = Data(base64Encoded: s), d.count == count else { throw Bad() }
        return d
    }
    private static func sha(_ label: String, _ parts: Data...) -> Data {
        Data(SHA256.hash(data: parts.reduce(Data(label.utf8), +)))
    }
    private static func pairID(_ key: Data) -> String {
        sha("routine-id", key).prefix(8).map { String(format: "%02x", $0) }.joined()
    }

    private func startSecure(_ l: Link, key: Data, macNonce: Data) {
        func derive(_ info: String) -> SymmetricKey {
            HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: key), salt: l.nonce + macNonce,
                                   info: Data(info.utf8), outputByteCount: 32)
        }
        l.tx = derive("phone-to-mac"); l.rx = derive("mac-to-phone")
    }
    private static func gcmNonce(_ n: UInt64) throws -> AES.GCM.Nonce {
        try AES.GCM.Nonce(data: Data(count: 4) + withUnsafeBytes(of: n.bigEndian) { Data($0) })
    }

    // MARK: Framing

    private func send(_ m: [String: Any], on l: Link, thenClose: Bool = false) {
        guard var body = try? JSONSerialization.data(withJSONObject: m) else { return }
        if let tx = l.tx {
            guard let nonce = try? Self.gcmNonce(l.txN), let box = try? AES.GCM.seal(body, using: tx, nonce: nonce) else { return }
            l.txN += 1
            body = box.ciphertext + box.tag
        }
        let frame = withUnsafeBytes(of: UInt32(body.count).bigEndian) { Data($0) } + body
        l.connection.send(content: frame, completion: .contentProcessed { _ in if thenClose { l.connection.cancel() } })
    }

    private func receive(_ l: Link) {
        l.connection.receive(minimumIncompleteLength: 4, maximumLength: 4) { [weak self] head, _, _, _ in
            guard let self, self.link === l else { return }
            guard let head, head.count == 4 else { return self.lost(l) }
            let n = head.reduce(0) { $0 << 8 | Int($1) }
            guard n > 0, n <= Self.maxFrame else { return self.lost(l) }
            l.connection.receive(minimumIncompleteLength: n, maximumLength: n) { [weak self] body, _, _, _ in
                guard let self, self.link === l else { return }
                guard var body, body.count == n else { return self.lost(l) }
                do {
                    if let rx = l.rx {
                        guard n >= 16 else { throw Bad() }
                        body = try AES.GCM.open(.init(nonce: Self.gcmNonce(l.rxN), ciphertext: body.prefix(n - 16), tag: body.suffix(16)), using: rx)
                        l.rxN += 1
                    }
                    guard let m = try JSONSerialization.jsonObject(with: body) as? [String: Any] else { throw Bad() }
                    try self.handle(m, l)
                    if self.link === l { self.receive(l) }
                } catch { self.lost(l) }
            }
        }
    }
}
