// Deterministic race tests for the gallery state machine (DESIGN.md).
//
// Run: node tests/test_races.mjs
//
// A fake server speaking the epoch/version/boot_id protocol, with
// deferred gates on individual requests so each interleaving is
// exact, not timing luck. Each scenario gets a fresh module import.

import { cpSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(join(tmpdir(), "display-only-race-test-"));
mkdirSync(join(tmp, "scripts"), { recursive: true });
mkdirSync(join(tmp, "custom", "web"), { recursive: true });
writeFileSync(join(tmp, "package.json"), '{"type":"module"}');
writeFileSync(
  join(tmp, "scripts", "app.js"),
  "export const app = { registerExtension(ext){ globalThis.__ext = ext; } };\n"
);
writeFileSync(
  join(tmp, "scripts", "api.js"),
  `
export const api = {
  listeners: {},
  addEventListener(name, fn){ this.listeners[name] = fn; },
  fetchApi(path, opts = {}){ return globalThis.__handler(path, opts); }
};
`
);
cpSync(join(root, "web", "display-only-gallery.js"), join(tmp, "custom", "web", "gallery.js"));

class El {
  constructor(tag) {
    this.tag = tag; this.children = []; this.style = {};
    this.dataset = {}; this.attrs = {}; this._span = null;
  }
  append(...els) { this.children.push(...els); }
  appendChild(el) { this.children.push(el); return el; }
  replaceChildren(...els) { this.children = els; }
  querySelector() { if (!this._span) this._span = new El("span"); return this._span; }
  setAttribute(k, v) { this.attrs[k] = v; }
  addEventListener(name, fn) { (this.listeners ||= {})[name] = fn; }
  remove() {}
  click() { if (this.onclick) this.onclick(); }
}
let docListeners = {};
globalThis.document = {
  body: new El("body"), visibilityState: "visible",
  createElement: (t) => new El(t),
  addEventListener(name, fn) { docListeners[name] = fn; },
};
let urlN = 0;
URL.createObjectURL = () => "blob:" + ++urlN;
URL.revokeObjectURL = () => {};
globalThis.window = { open() {} };
Object.defineProperty(globalThis, "navigator", {
  value: { clipboard: { write: async () => {} } },
});
globalThis.ClipboardItem = class { constructor(p) { this.parts = p; } };
globalThis.fetch = async () => ({ blob: async () => new Blob(["x"], { type: "image/png" }) });

const realSetTimeout = setTimeout;
globalThis.setTimeout = (fn, delay, ...rest) =>
  delay >= 1000 ? 0 : realSetTimeout(fn, delay, ...rest);
globalThis.clearTimeout = () => {};
const flush = async (n = 3) => {
  for (let i = 0; i < n; i++) await new Promise((r) => realSetTimeout(r, 15));
};

// --- fake protocol server -----------------------------------------------------
class FakeServer {
  constructor(ids = []) {
    this.boot = "boot1"; this.epoch = 0; this.version = 0; this.seq = 0;
    this.items = new Map();
    for (const id of ids) this.add(id);
    this.gates = new Map(); // key -> deferred; request waits on it
    this.listCalls = 0;
    this.clearMode = "ok"; // ok | http403 | throw-applied | throw-notapplied
    this.imageErrors = new Set();
    this.staleListOnce = null;
  }
  add(id) {
    this.seq += 1; this.version += 1;
    const meta = { id, seq: this.seq, epoch: this.epoch, boot_id: this.boot,
      version: this.version, filename: id + ".png",
      content_type: "image/png", bytes: 1000 };
    this.items.set(id, meta);
    return meta;
  }
  gate(key) {
    let resolve;
    const promise = new Promise((r) => (resolve = r));
    const g = { promise, resolve };
    this.gates.set(key, g);
    return g;
  }
  async waitGate(key, signal) {
    const g = this.gates.get(key);
    if (!g) return;
    await Promise.race([
      g.promise,
      new Promise((_, reject) => {
        if (signal?.aborted) reject(new Error("aborted"));
        signal?.addEventListener?.("abort", () => reject(new Error("aborted")));
      }),
    ]);
  }
  listPayload() {
    return { boot_id: this.boot, epoch: this.epoch, version: this.version,
      items: [...this.items.values()].map((m) => ({ ...m })),
      bytes_total: this.items.size * 1000, max_images: 20,
      max_bytes: 268435456, ttl_seconds: 0 };
  }
  async handle(path, opts = {}) {
    const json = (obj) => ({ ok: true, status: 200, json: async () => obj });
    if (path.startsWith("/display_only/list")) {
      this.listCalls += 1;
      const q = new URLSearchParams(path.split("?")[1] || "");
      const unchanged = !this.staleListOnce && q.get("boot_id") === this.boot &&
        q.get("version") === String(this.version);
      const snapshot = this.staleListOnce || this.listPayload();
      this.staleListOnce = null;
      await this.waitGate("list", opts.signal);
      if (unchanged) {
        return json({ unchanged: true, boot_id: this.boot,
                      epoch: this.epoch, version: this.version });
      }
      return json(snapshot);
    }
    if (path.startsWith("/display_only/image/") || path.startsWith("/display_only/preview/")) {
      const id = path.split("/").pop();
      await this.waitGate("image:" + id, opts.signal);
      if (this.imageErrors.has(id)) return { ok: false, status: 500 };
      if (!this.items.has(id)) return { ok: false, status: 404 };
      return { ok: true, status: 200,
        blob: async () => new Blob(["x"], { type: "image/png" }) };
    }
    if (path === "/display_only/clear") {
      if (this.clearMode === "http403") return { ok: false, status: 403 };
      if (this.clearMode === "throw-notapplied") throw new Error("network");
      if (!this.clearResponseGate) await this.waitGate("clear", opts.signal);
      this.items.clear(); this.epoch += 1; this.version += 1;
      const payload = { ok: true, boot_id: this.boot, epoch: this.epoch, version: this.version };
      if (this.clearMode === "throw-applied") throw new Error("network");
      // clearResponseGate models a delayed response after atomic apply.
      if (this.clearResponseGate) await this.waitGate("clear", opts.signal);
      return json(payload);
    }
    if (path.startsWith("/display_only/remove/")) {
      const id = path.split("/").pop();
      await this.waitGate("remove:" + id, opts.signal);
      const removed = this.items.delete(id);
      if (removed) this.version += 1;
      return json({ ok: removed, boot_id: this.boot, epoch: this.epoch, version: this.version });
    }
    return { ok: false, status: 404 };
  }
}

let scenarioN = 0;
async function scenario(server) {
  scenarioN += 1;
  document.body = new El("body");
  docListeners = {};
  globalThis.__handler = (path, opts) => server.handle(path, opts);
  await import(join(tmp, "custom", "web", "gallery.js") + "?s=" + scenarioN);
  const { api } = await import(join(tmp, "scripts", "api.js"));
  await globalThis.__ext.setup();
  await flush();
  const [button, panel] = document.body.children;
  function findAll(el, pred, out = []) {
    if (pred(el)) out.push(el);
    for (const c of el.children || []) findAll(c, pred, out);
    return out;
  }
  const byLabel = (label) =>
    findAll(panel, (e) => e.attrs?.["aria-label"] === label)[0];
  const stage = panel.children[2];
  const thumbs = panel.children[4];
  const realClear = byLabel("Clear all (empties server RAM)");
  return {
    button, panel, api,
    latestName: stage.children[3],
    status: panel.children[5],
    toast: panel.children[6],
    thumbs,
    refreshBtn: byLabel("Refresh"),
    // Clear is two-tap arm in the UI; tests exercise the full gesture.
    clearBtn: { onclick: () => { realClear.click(); return realClear.onclick(); } },
    shown: () => stage.children[3].textContent,
    count: () => thumbs.children.length,
    fire: (meta) => api.listeners["display_only_image"]({ detail: meta }),
    thumbRm: (i) => ({ onclick: async () => { thumbs.children[i].children[0].click(); await byLabel("Discard").onclick(); } }),
  };
}

let fails = 0;
const check = (label, cond, extra = "") => {
  console.log((cond ? "PASS " : "FAIL ") + label + (extra ? " | " + extra : ""));
  if (!cond) fails++;
};

// R2: clear during in-flight sync image fetch must not resurrect.
{
  const s = new FakeServer(["a"]);
  const ui = await scenario(s);
  const metaB = s.add("b");
  const g = s.gate("image:b");
  ui.refreshBtn.click(); await flush(1); // sync fetching b, gated
  const clearing = ui.clearBtn.onclick(); await flush(1);
  g.resolve(); await clearing; await flush();
  check("R2 clear during sync fetch: empty", ui.count() === 0, ui.shown());
  ui.refreshBtn.click(); await flush();
  check("R2 stays empty after resync", ui.count() === 0, ui.shown());
}

// R1: event + sync fetching same id produce exactly one entry.
{
  const s = new FakeServer(["a"]);
  const ui = await scenario(s);
  const metaB = s.add("b");
  const g = s.gate("image:b");
  ui.fire(metaB);
  ui.refreshBtn.click(); await flush(1);
  g.resolve(); await flush();
  check("R1 event+sync same id: exactly 2 thumbs", ui.count() === 2, ui.shown());
}

// R3: clear during event fetch must not resurrect.
{
  const s = new FakeServer(["a"]);
  const ui = await scenario(s);
  const metaB = s.add("b");
  const g = s.gate("image:b");
  ui.fire(metaB); await flush(1);
  const clearing = ui.clearBtn.onclick(); await flush(1);
  g.resolve(); await clearing; await flush();
  check("R3 clear during event fetch: empty", ui.count() === 0, ui.shown());
}

// R4: clear POST 403 rolls back and restores, with error status.
{
  const s = new FakeServer(["a", "b"]);
  s.clearMode = "http403";
  const ui = await scenario(s);
  await ui.clearBtn.onclick(); await flush();
  check("R4 failed clear restores images", ui.count() === 2, ui.shown());
  check("R4 failed clear surfaces error", ui.toast.children[1].textContent.includes("Couldn't clear"),
    ui.toast.children[1].textContent);
}

// Unknown clear, applied server-side: stays empty.
{
  const s = new FakeServer(["a", "b"]);
  s.clearMode = "throw-applied";
  const ui = await scenario(s);
  await ui.clearBtn.onclick(); await flush();
  ui.refreshBtn.click(); await flush();
  check("unknown clear (applied): empty", ui.count() === 0, ui.shown());
}

// Unknown clear, not applied: images restore via epoch evidence.
{
  const s = new FakeServer(["a", "b"]);
  s.clearMode = "throw-notapplied";
  const ui = await scenario(s);
  await ui.clearBtn.onclick(); await flush();
  check("unknown clear (not applied): restored", ui.count() === 2, ui.shown());
}

// Stale pre-clear list response is discarded by epoch.
{
  const s = new FakeServer(["a"]);
  const ui = await scenario(s);
  const stale = s.listPayload(); // epoch 0, contains a
  await ui.clearBtn.onclick(); await flush();
  s.staleListOnce = stale;
  ui.refreshBtn.click(); await flush();
  check("stale epoch list discarded", ui.count() === 0, ui.shown());
}

// Server restart (boot change): new boot images accepted, old dropped.
{
  const s = new FakeServer(["a", "b"]);
  const ui = await scenario(s);
  await ui.clearBtn.onclick(); await flush(); // epoch 1 in old boot
  s.boot = "boot2"; s.epoch = 0; s.version = 0; s.seq = 0; s.items.clear();
  s.add("x");
  ui.refreshBtn.click(); await flush();
  check("boot change resyncs to new server", ui.count() === 1 && ui.shown().startsWith("x.png"),
    ui.shown());
}

// Remove vs stale list: removed image does not resurrect.
{
  const s = new FakeServer(["a", "b"]);
  const ui = await scenario(s);
  s.staleListOnce = s.listPayload(); // snapshot containing b, old version
  const g = s.gate("list");
  ui.refreshBtn.click(); await flush(1); // sync waiting on gated stale list
  await ui.thumbRm(1).onclick(); await flush(1); // remove b, version bumps
  g.resolve(); await flush();
  check("remove vs stale list: b stays gone", ui.count() === 1, ui.shown());
}

// Sync coalescing: 3 refreshes during one sync = one rerun, not dropped.
{
  const s = new FakeServer(["a"]);
  const ui = await scenario(s);
  const before = s.listCalls;
  const g = s.gate("list");
  ui.refreshBtn.click(); await flush(1);
  ui.refreshBtn.click(); ui.refreshBtn.click();
  g.resolve(); await flush();
  check("sync coalescing: initial + one rerun", s.listCalls - before === 2,
    "listCalls delta=" + (s.listCalls - before));
}

// Partial image failure: successes commit, failure retries next sync.
{
  const s = new FakeServer(["a"]);
  const ui = await scenario(s);
  s.add("b"); s.add("c");
  s.imageErrors.add("b");
  ui.refreshBtn.click(); await flush();
  check("partial failure commits successes", ui.count() === 2, ui.shown());
  s.imageErrors.delete("b");
  ui.refreshBtn.click(); await flush();
  check("partial failure retries and completes", ui.count() === 3, ui.shown());
}

// Event from newer epoch (other tab cleared): resync, old items gone.
{
  const s = new FakeServer(["a", "b"]);
  const ui = await scenario(s);
  s.items.clear(); s.epoch += 1; s.version += 1;
  const metaZ = s.add("z");
  ui.fire(metaZ); await flush();
  check("epoch-jump event resyncs", ui.count() === 1 && ui.shown().startsWith("z.png"),
    ui.shown());
}

// Image stored pre-clear, added during clear POST: purged on response.
{
  const s = new FakeServer(["a"]);
  const ui = await scenario(s);
  const metaB = s.add("b"); // epoch 0, other tab's image
  const g = s.gate("clear");
  const clearing = ui.clearBtn.onclick(); await flush(1);
  ui.fire(metaB); await flush(); // b added while clear POST in flight
  g.resolve(); await clearing; await flush();
  check("pre-clear image added during clear POST is purged", ui.count() === 0, ui.shown());
}

// Post-clear image (epoch == clear response epoch) is kept.
{
  const s = new FakeServer(["a"]);
  s.clearResponseGate = true; // clear applies, response delayed
  const ui = await scenario(s);
  const g = s.gate("clear");
  const clearing = ui.clearBtn.onclick(); await flush(1);
  // Clear already applied (epoch 1); new image stored at epoch 1
  // before the clear response reaches the client.
  const metaB = s.add("b");
  ui.fire(metaB); await flush(); // epoch jump -> sync adopts epoch 1, adds b
  g.resolve(); await clearing; await flush();
  check("post-clear image kept", ui.count() === 1 && ui.shown().startsWith("b.png"),
    ui.shown());
}

// Duplicate event delivery: still one entry.
{
  const s = new FakeServer([]);
  const ui = await scenario(s);
  const meta = s.add("a");
  ui.fire(meta); ui.fire(meta); await flush();
  ui.fire(meta); await flush();
  check("duplicate events: one entry", ui.count() === 1, ui.shown());
}


// Review #1: cross-tab removal of newest reconciles (no seq defense).
{
  const s = new FakeServer(["a", "b"]);
  const ui = await scenario(s);
  s.items.delete("b"); s.version += 1; // removed in another tab
  ui.refreshBtn.click(); await flush();
  check("cross-tab remove newest reconciles", ui.count() === 1, ui.shown());
  s.items.clear(); s.version += 1; // TTL/eviction empties buffer
  ui.refreshBtn.click(); await flush();
  check("empty list reconciles to empty", ui.count() === 0, ui.shown());
}

// Review #2: boot change aborts/discards pending pre-restart fetch.
{
  const s = new FakeServer(["a"]);
  const ui = await scenario(s);
  const metaC = s.add("c");
  const g = s.gate("image:c");
  ui.fire(metaC); await flush(1); // fetch pending
  s.boot = "boot2"; s.epoch = 0; s.version = 0; s.seq = 0; s.items.clear();
  s.add("x");
  ui.refreshBtn.click(); await flush(); // adopts new boot, aborts c fetch
  g.resolve(); await flush();
  check("boot change discards pending old-boot fetch",
    ui.count() === 1 && ui.shown().startsWith("x.png"), ui.shown());
}

// Review #5: old-server unknown clear that did not apply restores.
{
  const s = new FakeServer(["a", "b"]);
  // Strip protocol fields to simulate an old server.
  const origList = s.listPayload.bind(s);
  s.listPayload = () => {
    const p = origList();
    delete p.boot_id; delete p.epoch; delete p.version;
    p.items = p.items.map(({ seq, epoch, boot_id, version, ...rest }) => rest);
    return p;
  };
  s.clearMode = "throw-notapplied";
  const ui = await scenario(s);
  await ui.clearBtn.onclick(); await flush();
  check("old-server unknown clear restores", ui.count() === 2, ui.shown());
}

// Review #3: malformed list does not wedge sync; next sync works.
{
  const s = new FakeServer(["a"]);
  const ui = await scenario(s);
  s.staleListOnce = { nope: true };
  ui.refreshBtn.click(); await flush();
  s.add("b");
  ui.refreshBtn.click(); await flush();
  check("malformed list fails soft, sync recovers", ui.count() === 2, ui.shown());
}

console.log(fails ? fails + " FAILURES" : "ALL PASS");
process.exit(fails ? 1 : 0);
