// Display-only gallery, RAM-buffer edition.
//
// The DisplayOnlyImage node stores finished images in a bounded
// server-side RAM buffer (nothing on disk) and broadcasts a small JSON
// event. This gallery fetches images over HTTP and reconciles against
// /display_only/list. The state model (see DESIGN.md) is built so the
// async sources -- websocket events, list syncs, clear, remove --
// cannot resurrect cleared images or duplicate entries, in any
// interleaving:
//
// - itemsById is a Map: duplicate ids are structurally impossible.
// - Every fetch result is revalidated at commit time against
//   tombstones (ids the user cleared/removed) and the buffer
//   epoch/version/boot_id protocol; stale completions are discarded.
// - Commits are synchronous (no await between check and mutate), so
//   each is atomic on JavaScript's single thread.
// - Fetches are single-flight per id and abortable by clear/remove.
// - Sync requests coalesce (dirty flag) instead of being dropped.
// - Failed mutations roll back and resync; nothing fails silently.
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const FETCH_DEADLINE_MS = 15000; // fetch + thumbnail, overall
const TOMBSTONE_CAP = 1024;

const itemsById = new Map(); // id -> item
const tombstones = new Map(); // id -> {op, epoch, version, at, unknownClear}
const pendingFetches = new Map(); // id -> {promise, controller}
let button, panel, latestImg, latestName, thumbs, countLabel, statusLabel;
let selectedId = null; // null = follow newest; else pinned id
let serverInfo = null; // caps/ttl from last list response
let lastSignature = "";
let insertCounter = 0;

// Protocol state. Epoch/version checks stay disabled until a list
// response proves the server speaks the protocol (old servers omit
// the fields; tombstones alone then provide the previous behavior).
let protocolKnown = false;
let bootId = null;
let knownEpoch = 0;
let knownVersion = 0;

let opCounter = 0;
let clearPending = false;
let clearGeneration = 0;
let transientStatus = null; // {text, until}
let flashToken = 0;

// --- small utilities --------------------------------------------------------

function orderedItems() {
  return [...itemsById.values()].sort(
    (a, b) => a.seq - b.seq || a.insertIdx - b.insertIdx
  );
}

function revoke(item) {
  if (item.revoked) return;
  item.revoked = true;
  if (item.url) URL.revokeObjectURL(item.url);
  if (item.thumbUrl) URL.revokeObjectURL(item.thumbUrl);
}

// Single removal path: revocation is gated on actually deleting.
function deleteItem(id) {
  const item = itemsById.get(id);
  if (!item) return false;
  itemsById.delete(id);
  revoke(item);
  if (selectedId === id) selectedId = null;
  return true;
}

function tombstone(id, op, extra = {}) {
  tombstones.set(id, {
    op,
    epoch: knownEpoch,
    version: knownVersion,
    at: Date.now(),
    ...extra,
  });
  pruneTombstones();
}

function pruneTombstones() {
  if (tombstones.size <= TOMBSTONE_CAP) return;
  const now = Date.now();
  for (const [id, t] of tombstones) {
    if (tombstones.size <= TOMBSTONE_CAP) break;
    // Never evict a tombstone a stale completion could still hit.
    if (pendingFetches.has(id)) continue;
    if (now - t.at < FETCH_DEADLINE_MS) continue;
    tombstones.delete(id);
  }
}

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function setTransientStatus(text, ms = 6000) {
  transientStatus = { text, until: Date.now() + ms };
  renderStatus();
  setTimeout(renderStatus, ms + 50);
}

function renderStatus() {
  if (!statusLabel) return;
  if (transientStatus && Date.now() < transientStatus.until) {
    statusLabel.textContent = transientStatus.text;
    return;
  }
  transientStatus = null;
  const items = orderedItems();
  const bytes = items.reduce((sum, i) => sum + (i.bytes || 0), 0);
  statusLabel.textContent =
    `${items.length} image${items.length === 1 ? "" : "s"} · ` +
    `${fmtBytes(bytes)} shown` +
    (serverInfo?.ttl_seconds
      ? ` · auto-expire ${Math.round(serverInfo.ttl_seconds / 60)} min`
      : "");
}

// --- fetching ---------------------------------------------------------------

async function fetchWithTimeout(path, options = {}, timeoutMs = 10000) {
  // Combine external abort + timeout manually: AbortSignal.any is not
  // universal, and silently dropping either signal breaks deadlines.
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) controller.abort();
    else options.signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await api.fetchApi(path, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener?.("abort", onExternalAbort);
  }
}

async function makeThumb(blob) {
  try {
    const bmp = await createImageBitmap(blob, {
      resizeWidth: 208,
      resizeHeight: 208,
      resizeQuality: "medium",
    });
    const canvas = document.createElement("canvas");
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    canvas.getContext("2d").drawImage(bmp, 0, 0);
    bmp.close();
    const thumbBlob = await new Promise((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", 0.8)
    );
    if (thumbBlob) return URL.createObjectURL(thumbBlob);
  } catch (e) {
    // Fall through to full-size.
  }
  return null;
}

// Single-flight fetch of one image. Returns one of:
// {item} | {gone:true} | {aborted:true} | {error:true}
// The same promise (and item object) is shared by concurrent callers;
// commitItem is idempotent and owns revocation of discarded items.
function fetchItem(meta) {
  const existing = pendingFetches.get(meta.id);
  if (existing) return existing.promise;
  const controller = new AbortController();
  // Order keys are assigned at registration, not fetch completion, so
  // parallel fetches cannot reorder entries (old servers omit seq).
  const fallbackSeq = meta.seq ?? ++insertCounter;
  const insertIdx = ++insertCounter;
  const deadline = setTimeout(() => controller.abort(), FETCH_DEADLINE_MS);
  const entry = { controller, promise: null };
  entry.promise = (async () => {
    try {
      const res = await fetchWithTimeout(
        `/display_only/image/${meta.id}`,
        { cache: "no-store", signal: controller.signal },
        FETCH_DEADLINE_MS
      );
      if (res.status === 404) return { gone: true };
      if (!res.ok) return { error: true };
      const abortPromise = new Promise((_, reject) => {
        if (controller.signal.aborted) reject(new Error("aborted"));
        else controller.signal.addEventListener(
          "abort", () => reject(new Error("aborted")), { once: true });
      });
      const blob = await Promise.race([res.blob(), abortPromise]);
      const item = {
        id: meta.id,
        seq: fallbackSeq,
        epoch: meta.epoch ?? knownEpoch,
        bootId: meta.boot_id ?? bootId,
        filename: meta.filename,
        contentType: meta.content_type || blob.type,
        bytes: meta.bytes ?? blob.size,
        url: URL.createObjectURL(blob),
        thumbUrl: null,
        insertIdx,
        revoked: false,
      };
      try {
        item.thumbUrl = await Promise.race([makeThumb(blob), abortPromise]);
      } catch (e) {
        revoke(item);
        return { aborted: true };
      }
      return { item };
    } catch (e) {
      return controller.signal.aborted ? { aborted: true } : { error: true };
    } finally {
      clearTimeout(deadline);
      if (pendingFetches.get(meta.id) === entry) pendingFetches.delete(meta.id);
    }
  })();
  pendingFetches.set(meta.id, entry);
  return entry.promise;
}

// Synchronous commit: revalidate, then mutate. Returns true if added.
function commitItem(item) {
  if (item.revoked) return false;
  if (protocolKnown && item.bootId && bootId && item.bootId !== bootId) {
    revoke(item);
    return false;
  }
  if (itemsById.has(item.id)) return false; // shared single-flight item
  if (tombstones.has(item.id)) {
    revoke(item);
    return false;
  }
  if (protocolKnown && item.epoch < knownEpoch) {
    revoke(item);
    return false;
  }
  itemsById.set(item.id, item);
  return true;
}

async function addFromMeta(meta) {
  const result = await fetchItem(meta);
  if (!result.item) return result;
  return { ...result, added: commitItem(result.item) };
}

// --- sync -------------------------------------------------------------------

let syncRunning = false;
let syncDirty = false;
let syncWaiters = [];

function adoptProtocol(data) {
  if (!data || data.boot_id === undefined) return "old";
  if (bootId !== null && data.boot_id !== bootId) {
    // Server restarted: counters reset, buffer empty. Drop everything
    // local and start from the new boot's baselines.
    for (const id of [...itemsById.keys()]) deleteItem(id);
    for (const entry of pendingFetches.values()) entry.controller.abort();
    tombstones.clear();
    selectedId = null;
    knownEpoch = 0;
    knownVersion = 0;
  }
  bootId = data.boot_id;
  protocolKnown = true;
  return "ok";
}

async function syncOnce() {
  try {
    return await syncOnceInner();
  } catch (e) {
    return "fail"; // unexpected throw must not kill poll/setup
  }
}

async function syncOnceInner() {
  const genAtStart = clearGeneration;
  let data;
  try {
    const res = await fetchWithTimeout("/display_only/list", {
      cache: "no-store",
    });
    if (!res.ok) return "fail";
    data = await res.json();
  } catch (e) {
    return "fail";
  }
  if (!data || !Array.isArray(data.items)) return "fail";
  if (genAtStart !== clearGeneration || clearPending) {
    // Snapshot may predate a clear in flight; discard and rerun after.
    syncDirty = true;
    return "ok";
  }
  adoptProtocol(data);
  if (protocolKnown && data.epoch !== undefined) {
    if (data.epoch < knownEpoch || data.version < knownVersion) {
      return "ok"; // stale snapshot; newer state already known
    }
    knownEpoch = Math.max(knownEpoch, data.epoch);
    knownVersion = Math.max(knownVersion, data.version);
  }
  serverInfo = data;

  // Unknown-outcome clear reconciliation: if the authoritative list
  // still holds tombstoned ids at the pre-clear epoch, the clear did
  // not apply -- lift those tombstones so the images restore. If the
  // epoch advanced, it applied and the tombstones are pruned below.
  const serverIds = new Set(data.items.map((i) => i.id));
  for (const [id, t] of tombstones) {
    if (t.unknownClear && serverIds.has(id) &&
        (data.epoch === undefined || data.epoch === t.epoch)) {
      tombstones.delete(id);
    }
  }

  // Reconcile deletions. Stale snapshots are already discarded by the
  // epoch/version check above, so absence from this list is truth:
  // removed/expired/evicted elsewhere must disappear here too.
  for (const item of [...itemsById.values()]) {
    if (!serverIds.has(item.id)) deleteItem(item.id);
  }

  const missing = data.items.filter(
    (meta) => !itemsById.has(meta.id) && !tombstones.has(meta.id)
  );
  let partial = false;
  if (missing.length) {
    // Bounded concurrency: a raised server cap must not turn tab
    // load into hundreds of simultaneous image+thumbnail fetches.
    const queue = [...missing];
    const workers = Array.from({ length: Math.min(6, queue.length) }, async () => {
      while (queue.length) {
        const meta = queue.shift();
        const r = await addFromMeta(meta).catch(() => ({ error: true }));
        if (r?.error) partial = true;
      }
    });
    await Promise.allSettled(workers);
  }

  // Evidence-based tombstone pruning: a successful sync at a newer
  // epoch/version makes older tombstones redundant.
  if (protocolKnown) {
    for (const [id, t] of tombstones) {
      if (pendingFetches.has(id)) continue;
      if (t.epoch < knownEpoch) tombstones.delete(id);
      else if (t.version < knownVersion && !serverIds.has(id)) {
        tombstones.delete(id);
      }
    }
  }
  render();
  return partial ? "partial" : "ok";
}

// Coalescing sync: requests during a sync set the dirty flag and
// resolve with the rerun's result. Never dropped, never livelocked.
function requestSync() {
  if (syncRunning) {
    syncDirty = true;
    return new Promise((resolve) => syncWaiters.push(resolve));
  }
  syncRunning = true;
  return (async () => {
    let result = "ok";
    let reruns = 0;
    try {
      do {
        syncDirty = false;
        try {
          result = await syncOnce();
        } catch (e) {
          result = "fail";
        }
        reruns += 1;
      } while (syncDirty && reruns < 3);
      if (syncDirty) schedulePoll(1000);
    } finally {
      syncRunning = false;
      const waiters = syncWaiters;
      syncWaiters = [];
      for (const resolve of waiters) resolve(result);
    }
    return result;
  })();
}

// --- mutations ----------------------------------------------------------------

async function postMutation(path) {
  // Returns {kind:"ok", data} | {kind:"http", status} | {kind:"unknown"}
  try {
    const res = await fetchWithTimeout(path, {
      method: "POST",
      headers: { "X-Display-Only": "1" },
    });
    if (!res.ok) return { kind: "http", status: res.status };
    let data = {};
    try {
      data = await res.json();
    } catch (e) {}
    return { kind: "ok", data };
  } catch (e) {
    return { kind: "unknown" };
  }
}

function adoptMutationResponse(data) {
  if (!data || data.boot_id === undefined) return;
  adoptProtocol(data);
  if (data.epoch !== undefined) knownEpoch = Math.max(knownEpoch, data.epoch);
  if (data.version !== undefined) {
    knownVersion = Math.max(knownVersion, data.version);
  }
}

function rollbackTombstones(op) {
  for (const [id, t] of tombstones) {
    if (t.op === op) tombstones.delete(id);
  }
}

async function clearAll() {
  if (clearPending) return; // serialize: double-clicks coalesce
  clearPending = true;
  clearGeneration += 1;
  const op = ++opCounter;
  const preEpoch = knownEpoch;
  try {
    // Scope frozen at click time: everything known or in flight.
    const ids = new Set([...itemsById.keys(), ...pendingFetches.keys()]);
    for (const id of ids) tombstone(id, op);
    for (const id of ids) pendingFetches.get(id)?.controller.abort();
    let deletedShown = 0;
    for (const id of [...itemsById.keys()]) {
      if (deleteItem(id)) deletedShown += 1;
    }
    render();

    const result = await postMutation("/display_only/clear");
    if (result.kind === "ok") {
      adoptMutationResponse(result.data);
      // Purge anything stored before the clear landed (e.g. another
      // tab's image added while our POST was in flight); keep items
      // stored at the response epoch -- they are post-clear images.
      if (protocolKnown && result.data.epoch !== undefined) {
        for (const item of [...itemsById.values()]) {
          if (item.epoch < result.data.epoch) {
            tombstone(item.id, op);
            deleteItem(item.id);
          }
        }
      }
      render();
      setTransientStatus(
        deletedShown
          ? `Cleared ${deletedShown} shown image${deletedShown === 1 ? "" : "s"} — server RAM emptied.`
          : "Buffer cleared — server RAM is empty."
      );
      requestSync();
    } else if (result.kind === "http") {
      rollbackTombstones(op);
      setTransientStatus(`Clear failed (HTTP ${result.status}) — resyncing.`);
      requestSync();
    } else {
      // Unknown outcome: keep tombstones tagged for reconciliation;
      // the resync's epoch evidence decides whether it applied.
      for (const t of tombstones.values()) {
        if (t.op === op) {
          t.unknownClear = true;
          t.epoch = preEpoch;
        }
      }
      setTransientStatus("Clear outcome unknown — resyncing to check.");
      requestSync();
    }
  } finally {
    clearPending = false;
  }
}

async function removeItem(item) {
  const op = ++opCounter;
  tombstone(item.id, op);
  pendingFetches.get(item.id)?.controller.abort();
  deleteItem(item.id);
  render();
  const result = await postMutation(`/display_only/remove/${item.id}`);
  if (result.kind === "ok") {
    adoptMutationResponse(result.data);
    setTransientStatus(
      result.data.ok === false
        ? `${item.filename} was already gone from server RAM.`
        : `Discarded ${item.filename} — removed from server RAM.`
    );
    requestSync();
  } else if (result.kind === "http") {
    rollbackTombstones(op);
    setTransientStatus(`Discard failed (HTTP ${result.status}) — resyncing.`);
    requestSync();
  } else {
    // Unknown: lift the tombstone and let the authoritative list
    // decide -- if the remove applied, the id is simply absent.
    rollbackTombstones(op);
    setTransientStatus("Discard outcome unknown — resyncing to check.");
    requestSync();
  }
}

// --- rendering ----------------------------------------------------------------

function shownItem() {
  const items = orderedItems();
  if (selectedId && itemsById.has(selectedId)) return itemsById.get(selectedId);
  return items[items.length - 1];
}

function render() {
  if (!button) return;
  const items = orderedItems();
  const shown = shownItem();
  countLabel.textContent = items.length ? ` (${items.length})` : "";
  renderStatus();
  const signature =
    items.map((i) => i.id).join(",") +
    "|" + (shown ? shown.id : "") +
    "|" + (selectedId || "");
  if (signature === lastSignature) return; // no change: no DOM churn
  lastSignature = signature;

  if (latestImg.dataset.shownId !== (shown ? shown.id : "")) {
    latestImg.dataset.shownId = shown ? shown.id : "";
    latestImg.src = shown ? shown.url : "";
  }
  latestImg.style.display = shown ? "block" : "none";
  const latest = items[items.length - 1];
  const pos = shown ? items.indexOf(shown) + 1 : 0;
  latestName.textContent = shown
    ? `${shown.filename} · ${pos}/${items.length}` +
      (selectedId && shown !== latest
        ? " (pinned — click the newest thumbnail to follow new images)"
        : "")
    : "No images yet. Queue a workflow ending in Display Only Image.";

  thumbs.replaceChildren(
    ...items.map((item) => {
      const wrap = document.createElement("div");
      wrap.style.cssText = "display:flex;flex-direction:column;gap:4px;width:76px;flex:none";
      const img = document.createElement("img");
      img.src = item.thumbUrl || item.url;
      img.alt = item.filename;
      img.tabIndex = 0;
      img.setAttribute("role", "button");
      img.setAttribute("aria-label", `Show ${item.filename} large`);
      img.style.cssText =
        "width:76px;height:76px;object-fit:cover;border-radius:6px;cursor:pointer;background:#111" +
        (shown && item.id === shown.id
          ? ";outline:2px solid #2b6cb0;outline-offset:1px"
          : "");
      img.title = "Show large";
      const pin = () => {
        const ordered = orderedItems();
        selectedId =
          item.id === ordered[ordered.length - 1]?.id ? null : item.id;
        render();
      };
      img.onclick = pin;
      img.onkeydown = (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          pin();
        }
      };
      const row = document.createElement("div");
      row.style.cssText = "display:flex;gap:4px";
      const dl = document.createElement("a");
      dl.href = item.url;
      dl.download = item.filename;
      dl.textContent = "Download";
      dl.style.cssText =
        "flex:1;text-align:center;padding:6px 0;border-radius:6px;background:#2b6cb0;color:#fff;text-decoration:none;font-size:13px";
      const rm = document.createElement("button");
      rm.textContent = "✕";
      rm.title = "Discard (also removes from server RAM)";
      rm.setAttribute("aria-label", `Discard ${item.filename}`);
      rm.style.cssText =
        "padding:6px 10px;border:0;border-radius:6px;background:#444;color:#fff;cursor:pointer";
      rm.onclick = () => removeItem(item);
      row.append(dl, rm);
      wrap.append(img, row);
      return wrap;
    })
  );
  // Keep the shown thumbnail visible in the strip without the user
  // scrolling: following jumps to the newest (rightmost).
  const shownIdx = shown ? items.indexOf(shown) : -1;
  const shownEl = shownIdx >= 0 ? thumbs.children[shownIdx] : null;
  if (shownEl?.scrollIntoView) {
    shownEl.scrollIntoView({ block: "nearest", inline: "nearest" });
  } else if (!selectedId) {
    thumbs.scrollLeft = thumbs.scrollWidth;
  }
}

function step(delta) {
  const items = orderedItems();
  if (!items.length) return;
  const shown = shownItem();
  const at = Math.min(
    items.length - 1,
    Math.max(0, items.indexOf(shown) + delta)
  );
  selectedId = at === items.length - 1 ? null : items[at].id;
  render();
}

function downloadShown() {
  const shown = shownItem();
  if (!shown || !itemsById.has(shown.id)) {
    setTransientStatus("That image is no longer in the buffer.");
    return;
  }
  const a = document.createElement("a");
  a.href = shown.url;
  a.download = shown.filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

async function copyShown() {
  const shown = shownItem();
  if (!shown || !navigator.clipboard?.write) {
    setTransientStatus("Clipboard copy not available in this browser.");
    return;
  }
  try {
    let blob = await (await fetch(shown.url)).blob();
    if (blob.type !== "image/png") {
      const bmp = await createImageBitmap(blob);
      const canvas = document.createElement("canvas");
      canvas.width = bmp.width;
      canvas.height = bmp.height;
      canvas.getContext("2d").drawImage(bmp, 0, 0);
      bmp.close();
      blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    }
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    setTransientStatus(`Copied ${shown.filename} to clipboard.`);
  } catch (e) {
    setTransientStatus("Copy failed — use Download instead.");
  }
}

// --- polling (single loop, generation-token ownership) ------------------------

let pollTimer = null;
let pollGen = 0;
let pollDueAt = 0;
let backoffMs = 0;

function panelOpen() {
  return panel && panel.style.display !== "none";
}

function schedulePoll(delayMs) {
  const dueAt = Date.now() + delayMs;
  if (pollTimer !== null && pollDueAt <= dueAt) return; // sooner timer wins
  const gen = ++pollGen;
  clearTimeout(pollTimer);
  pollDueAt = dueAt;
  pollTimer = setTimeout(() => {
    pollTimer = null;
    if (gen === pollGen) poll(gen);
  }, delayMs);
}

async function poll(gen) {
  if (document.visibilityState !== "visible") {
    schedulePoll(30000);
    return;
  }
  let result;
  try {
    result = await requestSync();
  } catch (e) {
    result = "fail";
  }
  if (gen !== pollGen) return; // superseded while syncing; timer owns loop
  if (result === "fail") {
    backoffMs = Math.min(60000, backoffMs ? backoffMs * 2 : 5000);
    setTransientStatus("Server unreachable — retrying…", backoffMs);
    schedulePoll(backoffMs);
  } else {
    backoffMs = 0;
    schedulePoll(result === "partial" ? 5000 : panelOpen() ? 5000 : 30000);
  }
}

// --- UI -----------------------------------------------------------------------

function buildUi() {
  button = document.createElement("button");
  button.style.cssText =
    "position:fixed;right:12px;bottom:12px;z-index:10000;padding:10px 14px;border:0;border-radius:999px;background:#1a202c;color:#fff;box-shadow:0 2px 10px rgba(0,0,0,.45);cursor:pointer;font-size:14px";
  button.innerHTML = "Display-only<span></span>";
  button.setAttribute("aria-label", "Toggle display-only image gallery");
  countLabel = button.querySelector("span");
  button.onclick = () => {
    const opening = !panelOpen();
    panel.style.display = opening ? "flex" : "none";
    if (opening) {
      requestSync();
      schedulePoll(5000);
    }
  };

  panel = document.createElement("div");
  panel.style.cssText =
    "position:fixed;left:8px;right:8px;bottom:60px;z-index:10000;display:none;flex-direction:column;height:min(82dvh,900px);overflow:hidden;background:rgba(20,22,28,.97);color:#eee;border:1px solid #444;border-radius:12px;padding:12px;box-shadow:0 4px 24px rgba(0,0,0,.55);font-family:sans-serif";
  panel.style.display = "none";

  const header = document.createElement("div");
  header.style.cssText =
    "display:flex;gap:8px;align-items:center;margin-bottom:10px;flex-wrap:wrap;flex:none";
  const title = document.createElement("strong");
  title.textContent = "Display-only images (server RAM)";
  title.style.cssText = "flex:1;min-width:180px";
  const mkBtn = (label, fn, aria) => {
    const b = document.createElement("button");
    b.textContent = label;
    b.onclick = fn;
    if (aria) b.setAttribute("aria-label", aria);
    b.style.cssText =
      "padding:8px 12px;border:0;border-radius:8px;background:#2b6cb0;color:#fff;cursor:pointer";
    return b;
  };
  const clearBtn = mkBtn("Clear all", clearAll);
  clearBtn.style.background = "#742a2a";
  const closeBtn = mkBtn("Close", () => (panel.style.display = "none"));
  closeBtn.style.background = "#444";
  header.append(
    title,
    mkBtn("‹ Prev", () => step(-1), "Show previous image"),
    mkBtn("Next ›", () => step(1), "Show next image"),
    mkBtn("Copy", copyShown, "Copy shown image to clipboard"),
    mkBtn("Refresh", () => requestSync()),
    mkBtn("Download shown", downloadShown),
    clearBtn,
    closeBtn
  );

  latestImg = document.createElement("img");
  latestImg.alt = "Display-only image";
  latestImg.title = "Open full-size in a new tab";
  latestImg.style.cssText =
    "display:none;flex:1 1 auto;min-height:0;width:100%;object-fit:contain;margin:0 auto;border-radius:8px;background:#111;cursor:zoom-in;touch-action:pan-y";
  latestImg.onclick = () => {
    const shown = shownItem();
    if (shown && itemsById.has(shown.id)) window.open(shown.url, "_blank");
  };
  let touchStartX = null;
  latestImg.addEventListener("touchstart", (e) => {
    touchStartX = e.changedTouches?.[0]?.clientX ?? null;
  }, { passive: true });
  latestImg.addEventListener("touchend", (e) => {
    const endX = e.changedTouches?.[0]?.clientX;
    if (touchStartX === null || endX === undefined) return;
    const dx = endX - touchStartX;
    touchStartX = null;
    if (Math.abs(dx) > 40) step(dx < 0 ? 1 : -1);
  }, { passive: true });
  latestName = document.createElement("div");
  latestName.style.cssText =
    "flex:none;text-align:center;margin:8px 0 4px;color:#bbb;font-size:13px;word-break:break-all";
  statusLabel = document.createElement("div");
  statusLabel.style.cssText =
    "flex:none;text-align:center;margin:0 0 8px;color:#888;font-size:12px";
  thumbs = document.createElement("div");
  thumbs.style.cssText =
    "flex:none;display:flex;flex-direction:row;flex-wrap:nowrap;gap:8px;overflow-x:auto;overflow-y:hidden;padding:2px 2px 6px;scrollbar-width:thin";

  panel.append(header, latestImg, latestName, statusLabel, thumbs);
  document.body.append(button, panel);

  document.addEventListener("keydown", (e) => {
    if (!panelOpen()) return;
    const tag = e.target?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || e.target?.isContentEditable)
      return;
    if (e.key === "ArrowLeft") step(-1);
    else if (e.key === "ArrowRight") step(1);
    else if (e.key === "Escape") panel.style.display = "none";
  });

  render();
}

async function onImageEvent(meta) {
  if (!meta?.id) return;
  if (protocolKnown && meta.boot_id !== undefined && meta.boot_id !== bootId) {
    requestSync(); // server restarted; resync from the new boot
    return;
  }
  if (protocolKnown && meta.epoch !== undefined) {
    if (meta.epoch < knownEpoch) return; // pre-clear event, stale
    if (meta.epoch > knownEpoch) {
      requestSync(); // another tab cleared; local state is stale
      return;
    }
    if (meta.version !== undefined && meta.version < knownVersion) return;
  }
  const versionGap =
    protocolKnown &&
    meta.version !== undefined &&
    meta.version > knownVersion + 1;
  if (protocolKnown && meta.version !== undefined) {
    knownVersion = Math.max(knownVersion, meta.version);
  }
  if (itemsById.has(meta.id) || tombstones.has(meta.id)) return;
  const result = await addFromMeta(meta);
  if (result.added) {
    render();
    const token = ++flashToken;
    button.style.background = "#2b6cb0";
    setTimeout(() => {
      if (token === flashToken) button.style.background = "#1a202c";
    }, 1200);
  }
  if (versionGap) requestSync(); // missed mutations: reconcile
}

app.registerExtension({
  name: "DisplayOnlyGallery",
  async setup() {
    buildUi();
    api.addEventListener("display_only_image", (event) => {
      onImageEvent(event?.detail);
    });
    api.addEventListener("reconnected", () => requestSync());
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") requestSync();
    });
    await requestSync();
    schedulePoll(30000);
  },
});
