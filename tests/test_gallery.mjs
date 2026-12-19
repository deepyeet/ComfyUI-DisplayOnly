// Gallery tests with a stubbed DOM and stubbed ComfyUI app/api modules.
//
// Run: node tests/test_gallery.mjs
//
// The gallery imports ../../scripts/app.js and ../../scripts/api.js
// (its location inside a ComfyUI install), so the test copies it into
// a temp tree with stub modules at those relative paths.

import { cpSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(join(tmpdir(), "display-only-test-"));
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
  async fetchApi(path, opts = {}){
    const server = globalThis.__server;
    globalThis.__calls.push({ path, method: opts.method || "GET", headers: opts.headers || {} });
    if (path.startsWith("/display_only/list"))
      return { ok: true, json: async () => ({
        items: server.map(id => ({ id, filename: id + ".png", content_type: "image/png", preview_bytes: 10 })),
        bytes_total: server.length * 1000, max_images: 20,
        max_bytes: 268435456, ttl_seconds: 0,
      }) };
    if (path.startsWith("/display_only/image/") || path.startsWith("/display_only/preview/")){
      const id = path.split("/").pop();
      const delay = (globalThis.__delays || {})[id] || 0;
      if (delay) await new Promise(r => setTimeout(r, delay));
      return { ok: true, blob: async () => new Blob(["x"], { type: "image/png" }) };
    }
    if (path.startsWith("/display_only/remove/")){
      const id = path.split("/").pop();
      globalThis.__server = server.filter(s => s !== id);
      return { ok: true };
    }
    if (path === "/display_only/clear"){ globalThis.__server = []; return { ok: true }; }
    return { ok: false };
  }
};
`
);
cpSync(join(root, "web", "display-only-gallery.js"), join(tmp, "custom", "web", "gallery.js"));

// --- stub DOM ----------------------------------------------------------------
class El {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.style = {};
    this.dataset = {};
    this.attrs = {};
    this._span = null;
  }
  append(...els) { this.children.push(...els); }
  appendChild(el) { this.children.push(el); return el; }
  replaceChildren(...els) { this.children = els; }
  querySelector() { if (!this._span) this._span = new El("span"); return this._span; }
  setAttribute(k, v) { this.attrs[k] = v; }
  addEventListener(name, fn) { (this.listeners ||= {})[name] = fn; }
  getBoundingClientRect() { return { left: 0, top: 0, width: 400, height: 600 }; }
  remove() {}
  click() { if (this.onclick) this.onclick(); }
}
const docListeners = {};
globalThis.document = {
  body: new El("body"),
  visibilityState: "visible",
  createElement: (t) => new El(t),
  addEventListener(name, fn) { docListeners[name] = fn; },
};
let urlN = 0;
URL.createObjectURL = () => "blob:" + ++urlN;
URL.revokeObjectURL = () => {};
globalThis.window = { open() {} };
Object.defineProperty(globalThis, "navigator", {
  value: { clipboard: { write: async (items) => { await items[0].data?.['image/png']; globalThis.__copied = true; } } },
});
globalThis.ClipboardItem = class { constructor(parts) { this.parts = parts; } };
globalThis.fetch = async () => ({ ok: true, status: 200, blob: async () => new Blob(["x"], { type: "image/png" }) });

// Record long timers (poll scheduling, fetch timeouts) instead of running them.
const realSetTimeout = setTimeout;
const timerDelays = [];
globalThis.setTimeout = (fn, delay, ...rest) => {
  if (delay >= 1000) { timerDelays.push(delay); return 0; }
  return realSetTimeout(fn, delay, ...rest);
};
globalThis.clearTimeout = () => {};

globalThis.__server = ["a", "b"];
globalThis.__calls = [];
globalThis.__delays = {};

await import(join(tmp, "custom", "web", "gallery.js"));
await globalThis.__ext.setup();
const flush = async (n = 1) => { for (let i = 0; i < n; i++) await new Promise((r) => realSetTimeout(r, 40)); };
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
const latestName = stage.children[3];
const statePill = stage.children[2];
const status = panel.children[5];
const toast = panel.children[6];
const thumbs = panel.children[4];
const prevBtn = byLabel("Show previous image");
const nextBtn = byLabel("Show next image");
const copyBtn = byLabel("Copy");
const refreshBtn = byLabel("Refresh");
const clearBtn = byLabel("Clear all (empties server RAM)");
const shown = () => latestName.textContent + " · " + (statePill.innerHTML.match(/(\d+ \/ \d+)/)?.[1] || "");
const thumbImg = (i) => thumbs.children[i].children[0];
const thumbRm = (i) => ({ onclick: async () => { thumbImg(i).click(); await byLabel("Discard").onclick(); } });

let fails = 0;
const check = (label, cond) => {
  console.log((cond ? "PASS " : "FAIL ") + label + " | shown=" + shown());
  if (!cond) fails++;
};

check("initial follows latest b, position shown", shown() === "b.png · 2 / 2");
check("footer reports RAM usage", status.textContent.includes("2 images") && status.textContent.includes("nothing written to disk"));
check("closed-panel poll scheduled at 30s", timerDelays.includes(30000));

button.click(); // open panel
await flush();
check("open-panel poll scheduled at 5s", timerDelays.includes(5000));

thumbImg(0).click();
await flush();
check("click older a pins a", shown() === "a.png · 1 / 2");

const firstThumbNode = thumbs.children[0];
refreshBtn.click();
await flush();
check("poll/refresh does not yank pinned view", shown().startsWith("a.png"));
check("no-change render does not rebuild thumbs DOM", thumbs.children[0] === firstThumbNode);

globalThis.__server = ["a", "b", "c", "d"];
globalThis.__delays = { c: 25, d: 0 }; // d finishes first; order must stay server order
refreshBtn.click();
await flush();
check("new arrivals do not yank pinned a", shown() === "a.png · 1 / 4");
check("parallel fetch preserves server order", thumbs.children.length === 4);

nextBtn.click(); await flush();
check("Next steps to b (still pinned)", shown() === "b.png · 2 / 4");
docListeners.keydown({ key: "ArrowRight", target: { tagName: "DIV" } });
await flush();
check("ArrowRight steps to c", shown() === "c.png · 3 / 4");
nextBtn.click(); await flush();
check("Next onto newest resumes following", shown() === "d.png · 4 / 4");
prevBtn.click(); await flush();
check("Prev pins c again", shown() === "c.png · 3 / 4");

copyBtn.click(); await flush();
check("Copy writes clipboard", globalThis.__copied === true);

await thumbRm(2).onclick(); await flush();
check("removing pinned c falls back to latest d", shown() === "d.png · 3 / 3");
const removeCall = globalThis.__calls.find((c) => c.path.startsWith("/display_only/remove/"));
check("remove POST carries CSRF header", removeCall?.headers["X-Display-Only"] === "1");

// Zoom: dblclick toggles 2.5x, wheel zooms, stepping resets.
const stageImg = stage.children[0];
stage.listeners.dblclick({ clientX: 200, clientY: 300 });
check("double-tap zooms to 2.5x", stageImg.style.transform.includes("scale(2.5)"), stageImg.style.transform);
stage.listeners.dblclick({ clientX: 200, clientY: 300 });
check("double-tap again resets", stageImg.style.transform === "");
stage.listeners.wheel({ clientX: 200, clientY: 300, deltaY: -100, preventDefault() {} });
check("wheel zooms in", stageImg.style.transform.includes("scale(1.16"), stageImg.style.transform);
prevBtn.click(); await flush();
check("stepping to another image resets zoom", stageImg.style.transform === "");
nextBtn.click(); await flush();

clearBtn.click(); await flush(1);
check("clear first tap only arms", thumbs.children.length === 3);
await clearBtn.onclick(); await flush();
check("clear second tap empties view", thumbs.children.length === 0);
const clearCall = globalThis.__calls.find((c) => c.path === "/display_only/clear");
check("clear POST carries CSRF header", clearCall?.headers["X-Display-Only"] === "1");
check("clear confirms removal in toast", toast.children[1].textContent.includes("Buffer cleared") && toast.style.display === "flex");
check("panel is bottom sheet, no vertical scroll", panel.style.cssText.includes("flex-direction:column") && panel.style.cssText.includes("overflow:hidden") && panel.style.cssText.includes("border-radius:20px"));
check("thumbs are horizontal strip", thumbs.style.cssText.includes("overflow-x:auto") && thumbs.style.cssText.includes("flex-wrap:nowrap"));

console.log(fails ? fails + " FAILURES" : "ALL PASS");
process.exit(fails ? 1 : 0);
