// Prints "running" if a routine is under way in the iPhone app, else "idle". Installing restarts
// the app, so resign-ios.sh asks first. Reads a copy of the app's localStorage (WebKit keeps it in
// SQLite), which neither opens nor disturbs the app. Exits non-zero if it can't tell.
//
//   node routine-running.mjs <device UDID> <bundle ID>      needs Node 24+ (node:sqlite)
import { execFileSync } from "node:child_process";
import { globSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// A run stays open until it is finished or ended by hand, so a forgotten one would block signing
// for good. `at` is the app's last-alive stamp; past this age the run counts as abandoned.
const ABANDONED_MS = 3 * 60 * 60 * 1000;

const [device, bundleId] = process.argv.slice(2);
const dir = mkdtempSync(join(tmpdir(), "routine-running-"));
try {
  execFileSync("xcrun", ["devicectl", "device", "copy", "from", "--device", device, "--timeout", "60",
    "--domain-type", "appDataContainer", "--domain-identifier", bundleId,
    "--source", "Library/WebKit/WebsiteData/Default", "--destination", join(dir, "data")], { stdio: "ignore" });
  const files = globSync("**/localstorage.sqlite3", { cwd: dir });
  if (!files.length) throw new Error("no localStorage found in the app's data");
  const running = files.some((f) => {
    const db = new DatabaseSync(join(dir, f));
    const rows = db.prepare("SELECT value FROM ItemTable WHERE key LIKE 'routine-progress-%'").all();
    db.close();
    return rows.some(({ value }) => {
      const r = JSON.parse(Buffer.from(value).toString("utf16le"));
      return r && r.pos > 0 && !r.endedAt && Date.now() - r.at < ABANDONED_MS;
    });
  });
  console.log(running ? "running" : "idle");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
