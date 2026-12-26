// The history folder for the desktop app: the same calls as RoutineHistoryPlugin.swift on the iPhone
// (status, pick, list, read, write), used by index.html's History. Files go in <folder>/history, or
// in the chosen folder itself if it is named "history". On a Mac with iCloud Drive the folder is
// iCloud Drive/Routine until another is chosen, so the Mac needs no setup.
const fs = require("node:fs/promises");
const path = require("node:path");

const SUB = "history";
const validName = (n) => typeof n === "string" && /^[A-Za-z0-9_-]{1,80}\.json$/.test(n);

class HistoryFolder {
  // configFile: where the chosen folder is remembered. icloud: the iCloud Drive folder, if any.
  // choose(defaultPath) → a folder path, or null if cancelled.
  constructor({ configFile, icloud = null, choose }) {
    this.configFile = configFile;
    this.icloud = icloud;
    this.choose = choose;
  }

  async root() {
    try {
      const c = JSON.parse(await fs.readFile(this.configFile, "utf8"));
      if (typeof c.root === "string" && path.isAbsolute(c.root)) return c.root;
    } catch (e) {}
    if (this.icloud && (await fs.stat(this.icloud).then((s) => s.isDirectory(), () => false))) {
      return path.join(this.icloud, "Routine");
    }
    return null;
  }

  async dir() {
    const root = await this.root();
    if (!root) throw new Error("No folder chosen");
    const d = path.basename(root) === SUB ? root : path.join(root, SUB);
    await fs.mkdir(d, { recursive: true });
    return d;
  }

  describe(d) {
    if (this.icloud && d.startsWith(this.icloud + path.sep)) return "iCloud Drive/" + path.relative(this.icloud, d).split(path.sep).join("/");
    return d.split(path.sep).slice(-3).join("/");
  }

  async status() {
    if (!(await this.root())) return { ok: false, folder: null };
    try {
      return { ok: true, folder: this.describe(await this.dir()) };
    } catch (e) {
      return { ok: false, folder: null, error: e.message };
    }
  }

  async pick() {
    const chosen = await this.choose((await this.root()) || this.icloud || undefined);
    if (!chosen) throw new Error("cancelled");
    await fs.mkdir(path.dirname(this.configFile), { recursive: true });
    await fs.writeFile(this.configFile, JSON.stringify({ root: chosen }));
    return { folder: this.describe(await this.dir()) };
  }

  // [{ name, modified (ms), downloaded }]. Files iCloud hasn't brought down are listed as
  // ".<name>.icloud" on older macOS; newer macOS fetches them on read.
  async list() {
    const d = await this.dir();
    const out = [];
    for (const ent of await fs.readdir(d, { withFileTypes: true })) {
      let name = ent.name, downloaded = true;
      if (name.startsWith(".") && name.endsWith(".icloud")) { name = name.slice(1, -".icloud".length); downloaded = false; }
      if (!validName(name)) continue;
      const st = await fs.stat(path.join(d, ent.name)).catch(() => null);
      if (st && st.isFile()) out.push({ name, modified: st.mtimeMs, downloaded });
    }
    return out;
  }

  async read(name) {
    if (!validName(name)) throw new Error("bad name");
    return fs.readFile(path.join(await this.dir(), name), "utf8");
  }

  async write({ name, data } = {}) {
    if (!validName(name)) throw new Error("bad name");
    if (typeof data !== "string") throw new Error("data is required");
    const d = await this.dir(), tmp = path.join(d, `.${name}.tmp`);
    await fs.writeFile(tmp, data);
    await fs.rename(tmp, path.join(d, name));
  }
}

module.exports = { HistoryFolder, validName };
