// Wi-Fi sync, Mac side. Listens on the local network for the iPhone app (the other end is
// native/ios/App/App/RoutineSyncClient.swift) and relays opaque strings between the two pages.
// What those strings mean (which state syncs, who wins) is decided in ../index.html (`Sync`).
//
// Nothing listens until the Mac is paired or the user opens the pairing sheet, and everything stops
// when the window closes.
//
// Wire format: 4-byte big-endian length + body. The handshake bodies are plain JSON:
//   pairing   phone {t:"pair",name} → mac {t:"commit",c,name} → phone {t:"key",pk,n} → mac {t:"reveal",pk,n}
//   later     phone {t:"resume",id,n} → mac {t:"resume",n}
//   refusals  mac {t:"no"} (not in pairing mode, or a phone it isn't paired with)
// Every later body is AES-256-GCM under a per-connection, per-direction key with a counter nonce.
// Pairing is P-384 ECDH plus a six-digit code that the user compares on both screens. The Mac commits to
// its key before seeing the phone's, so someone in the middle gets one blind guess at a matching code.
// It has to stay one guess: if a connection drops once the codes are determined, both ends leave pairing
// mode until the user taps Pair again, and confirm() only accepts the code that was on screen.
const net = require("node:net");
const fs = require("node:fs");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { EventEmitter } = require("node:events");

const SERVICE = "_routine-sync._tcp";
const MAX_FRAME = 256 * 1024;
const HANDSHAKE_MS = 10_000;
const PAIRING_MS = 120_000;
const IDLE_MS = 30_000;   // the phone pings every 10 s

const sha256 = (...parts) => crypto.createHash("sha256").update(Buffer.concat(parts.map((p) => Buffer.from(p)))).digest();
const hkdf = (key, salt, info) => Buffer.from(crypto.hkdfSync("sha256", key, salt, info, 32));
const b64 = (buf) => Buffer.from(buf).toString("base64");
const bytes = (s, n) => {
  const b = Buffer.from(String(s), "base64");
  if (b.length !== n) throw new Error("bad field length");
  return b;
};
const PK_BYTES = 97;   // an uncompressed P-384 point
const pairId = (key) => sha256("routine-id", key).subarray(0, 8).toString("hex");

class Peer {
  constructor(socket, onFrame, onClose) {
    this.socket = socket;
    this.secure = null;
    let buf = Buffer.alloc(0);
    socket.setNoDelay(true);
    socket.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      try {
        while (buf.length >= 4 && !socket.destroyed) {
          const n = buf.readUInt32BE(0);
          if (n > MAX_FRAME) throw new Error("frame too large");
          if (buf.length < 4 + n) break;
          const body = buf.subarray(4, 4 + n);
          buf = buf.subarray(4 + n);
          onFrame(JSON.parse((this.secure ? this.open(body) : body).toString("utf8")));
        }
      } catch (e) { socket.destroy(); }   // malformed, tampered with, or the wrong key
    });
    socket.on("error", () => {});
    socket.on("close", onClose);
  }
  startSecure(key, phoneNonce, macNonce) {
    const salt = Buffer.concat([phoneNonce, macNonce]);
    this.secure = { rx: hkdf(key, salt, "phone-to-mac"), tx: hkdf(key, salt, "mac-to-phone"), rxN: 0n, txN: 0n };
  }
  nonce(n) { const b = Buffer.alloc(12); b.writeBigUInt64BE(n, 4); return b; }
  open(body) {
    const d = crypto.createDecipheriv("aes-256-gcm", this.secure.rx, this.nonce(this.secure.rxN++), { authTagLength: 16 });
    d.setAuthTag(body.subarray(body.length - 16));
    return Buffer.concat([d.update(body.subarray(0, body.length - 16)), d.final()]);
  }
  send(obj) {
    if (this.socket.destroyed) return;
    let body = Buffer.from(JSON.stringify(obj));
    if (this.secure) {
      const c = crypto.createCipheriv("aes-256-gcm", this.secure.tx, this.nonce(this.secure.txN++), { authTagLength: 16 });
      body = Buffer.concat([c.update(body), c.final(), c.getAuthTag()]);
    }
    const len = Buffer.alloc(4); len.writeUInt32BE(body.length);
    this.socket.write(Buffer.concat([len, body]));
  }
  close() { this.socket.destroy(); }
  finish() { this.socket.end(); }
}

// Emits "state" ({ status, code, peer }) and "message" (string).
// status: unpaired | searching (pairing, no phone yet) | confirm (compare `code`) | waiting (this side
// confirmed) | offline (paired, not connected) | connected
class SyncServer extends EventEmitter {
  // seal/unseal (optional) encrypt the saved pairing to and from a Buffer; main.js passes Electron's
  // safeStorage, whose secret lives in the macOS Keychain. Without them the file holds the plain key.
  constructor({ file, name, advertise = true, seal = null, unseal = null }) {
    super();
    this.file = file; this.name = name; this.advertise = advertise;
    this.seal = seal; this.unseal = unseal;
    this.server = null; this.advert = null;
    this.live = null;       // the authenticated connection
    this.pairing = null;    // { peer, key, name, mine, theirs } while the sheet is open
    this.peers = new Set();
    this.paired = this.load();
    this.state = { status: this.paired ? "offline" : "unpaired" };
  }

  setState(status, extra = {}) {
    const next = { status, ...(this.paired ? { peer: this.paired.name } : {}), ...extra };
    if (JSON.stringify(next) === JSON.stringify(this.state)) return;
    this.state = next; this.emit("state", next);
  }
  rest() { this.setState(this.live ? "connected" : this.paired ? "offline" : "unpaired"); }

  start() { if (this.paired) this.listen(); this.rest(); return this.state; }
  stop() {
    this.pairing = null; this.live = null;
    this.stopListening();
    this.rest();
  }
  // Also cuts every connection, whatever stage it is at, except `leaving` (still sending its goodbye).
  stopListening(leaving = null) {
    if (this.server) { this.server.close(); this.server = null; }
    if (this.advert) { this.advert.stdin.end(); this.advert = null; }
    for (const p of [...this.peers]) if (p !== leaving) p.close();
  }

  listen() {
    if (this.server) return;
    const server = this.server = net.createServer((s) => this.accept(s));
    server.on("error", (e) => { console.error("sync:", e.message); if (this.server === server) this.server = null; });
    server.listen(0, () => {
      if (this.server !== server) return;
      this.port = server.address().port;
      this.emit("listening", this.port);
      if (!this.advertise) return;
      // macOS's own Bonjour tool. The shell holds a pipe to this app and stops dns-sd when the pipe
      // closes, so it can't outlive the app even after a crash.
      this.advert = spawn("/bin/sh", ["-c",
        `/usr/bin/dns-sd -R "$1" ${SERVICE} local "$2" >/dev/null 2>&1 & p=$!; cat >/dev/null; kill $p`,
        "sh", `Routine on ${this.name}`, String(this.port)], { stdio: ["pipe", "ignore", "ignore"] });
      this.advert.on("error", (e) => console.error("sync: can't advertise:", e.message));
      this.advert.stdin.on("error", () => {});
    });
  }

  accept(socket) {
    let step = "hello", mac = null, resumeKey = null;
    const deadline = setTimeout(() => peer.close(), HANDSHAKE_MS);
    const peer = new Peer(socket, (m) => {
      if (step === "hello" && m.t === "pair") {
        if (!this.pairing || this.pairing.peer) { peer.send({ t: "no" }); peer.finish(); return; }
        const ecdh = crypto.createECDH("secp384r1");
        mac = { ecdh, pk: ecdh.generateKeys(), n: crypto.randomBytes(32) };
        this.pairing.peer = peer; this.pairing.name = String(m.name || "iPhone").slice(0, 60);
        peer.send({ t: "commit", c: b64(sha256("routine-commit", mac.pk, mac.n)), name: this.name });
        step = "key";
      } else if (step === "key" && m.t === "key" && this.pairing && this.pairing.peer === peer) {
        const pk = bytes(m.pk, PK_BYTES), n = bytes(m.n, 32);
        const shared = mac.ecdh.computeSecret(pk);   // throws if pk isn't on the curve
        const transcript = sha256("routine-pair-v1", mac.pk, mac.n, pk, n);
        this.pairing.key = hkdf(shared, transcript, "routine-key-v1");
        peer.send({ t: "reveal", pk: b64(mac.pk), n: b64(mac.n) });
        peer.startSecure(this.pairing.key, n, mac.n);
        clearTimeout(deadline);
        socket.setTimeout(PAIRING_MS, () => peer.close());
        const code = String(sha256("routine-sas", transcript).readUInt32BE(0) % 1_000_000).padStart(6, "0");
        step = "confirm";
        this.setState("confirm", { code, peer: this.pairing.name });
      } else if (step === "confirm" && m.t === "ok" && this.pairing && this.pairing.peer === peer) {
        this.pairing.theirs = true; this.finishPairing();
        step = "live";
      } else if (step === "hello" && m.t === "resume") {
        if (!this.paired || m.id !== pairId(this.paired.key)) { peer.send({ t: "no" }); peer.finish(); return; }
        const n = bytes(m.n, 32), mine = crypto.randomBytes(32);
        peer.send({ t: "resume", n: b64(mine) });
        resumeKey = this.paired.key;
        peer.startSecure(resumeKey, n, mine);
        peer.send({ t: "hi" });
        step = "auth";
      } else if (step === "auth" && m.t === "hi" && this.paired && this.paired.key === resumeKey) {
        // It decrypted, so the phone holds the key, and we haven't unpaired in the meantime.
        clearTimeout(deadline);
        step = "live"; this.goLive(peer);
      } else if (step === "live" && m.t === "ping") {
        peer.send({ t: "pong" });
      } else if (step === "live" && this.live === peer && m.t === "msg") {
        this.emit("message", String(m.d));
      } else if (step === "live" && this.live === peer && m.t === "unpair") {
        this.forget();
      } else {
        peer.close();
      }
    }, () => {
      clearTimeout(deadline); this.peers.delete(peer);
      if (this.live === peer) { this.live = null; this.rest(); }
      if (this.pairing && this.pairing.peer === peer) {
        if (this.pairing.key) { this.pairing = null; this.stopListening(); this.rest(); }   // that was the one guess
        else { this.pairing = {}; this.setState("searching"); }   // nothing revealed yet: keep looking
      }
    });
    this.peers.add(peer);
  }

  goLive(peer) {
    const old = this.live;
    this.live = peer;
    if (old && old !== peer) old.close();
    peer.socket.setTimeout(IDLE_MS, () => peer.close());
    this.setState("connected");
  }

  pair() {
    if (this.paired) return;
    this.pairing = this.pairing || {};
    this.listen();
    if (!this.pairing.peer) this.setState("searching");
  }
  confirm(code) {   // `code`: the one the user was looking at when they said it matches
    const p = this.pairing;
    if (!p || !p.key || p.mine || this.state.status !== "confirm" || code !== this.state.code) return;
    p.mine = true; p.peer.send({ t: "ok" });
    this.setState("waiting", { peer: p.name });
    this.finishPairing();
  }
  finishPairing() {
    const p = this.pairing;
    if (!p.mine || !p.theirs) return;
    this.pairing = null;
    this.paired = { key: p.key, name: p.name };
    this.save(this.paired);
    this.goLive(p.peer);
  }
  load() {
    let raw;
    try { raw = JSON.parse(fs.readFileSync(this.file, "utf8")); } catch (e) { return null; }
    try {
      const s = raw.sealed ? JSON.parse(this.unseal(Buffer.from(raw.sealed, "base64"))) : raw;
      const p = { key: bytes(s.key, 32), name: String(s.name) };
      if (!raw.sealed && this.seal) this.save(p);   // a key saved before sealing existed: seal it now
      return p;
    } catch (e) { return null; }
  }
  save(p) {
    const plain = JSON.stringify({ key: b64(p.key), name: p.name });
    const data = this.seal ? JSON.stringify({ sealed: this.seal(plain).toString("base64") }) : plain;
    fs.writeFileSync(this.file, data, { mode: 0o600 });
  }
  cancel() {
    const p = this.pairing;
    if (!p) return;
    this.pairing = null;
    if (p.peer) p.peer.close();
    if (!this.paired) this.stop();
    this.rest();
  }
  unpair() {
    const last = this.live;
    if (last) { last.send({ t: "unpair" }); last.finish(); }
    this.forget(last);
  }
  forget(leaving = null) {
    this.paired = null; this.live = null;
    fs.rmSync(this.file, { force: true });
    this.stopListening(leaving);
    this.rest();
  }
  send(data) { if (this.live) this.live.send({ t: "msg", d: String(data) }); }
}

module.exports = { SyncServer };
