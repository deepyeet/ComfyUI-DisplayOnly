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
let lastServerCount = -1;
let localDirtySinceSync = true; // identity, not count, gates short-circuit
let serverSupportsPreview = null;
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
  localDirtySinceSync = true;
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

function setTransientStatus(text, kind = "check", ms = kind === "alert" ? 6000 : 3500) {
  transientStatus = { text, kind, until: Date.now() + ms };
  renderToast();
  setTimeout(renderToast, ms + 50);
}

function renderToast() {
  if (typeof toast === "undefined" || !toast) return;
  if (transientStatus && Date.now() < transientStatus.until) {
    const color = transientStatus.kind === "alert" ? "#ff5c5c" : "#3ddc84";
    toastIcon.style.color = color;
    toastIcon.innerHTML = icon(transientStatus.kind === "alert" ? "alert" : "check", 15);
    toastText.textContent = transientStatus.text;
    toast.style.display = "flex";
    return;
  }
  transientStatus = null;
  toast.style.display = "none";
}

function renderStatus() {
  if (!statusLabel) return;
  const items = orderedItems();
  const bytes = items.reduce((sum, i) => sum + (i.bytes || 0) + (i.previewBytes || 0), 0);
  statusLabel.textContent = items.length
    ? `${items.length} image${items.length === 1 ? "" : "s"} · ${fmtBytes(bytes)} in RAM · nothing written to disk` +
      (serverInfo?.ttl_seconds
        ? ` · auto-expire ${Math.round(serverInfo.ttl_seconds / 60)} min`
        : "")
    : "Nothing held in memory · nothing written to disk";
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

async function makeThumb(blob, width = 0, height = 0) {
  try {
    const bmp = await createImageBitmap(blob, {
      ...(width >= height ? { resizeWidth: 112 } : { resizeHeight: 112 }),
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
  const entry = { controller, promise: null, timedOut: false };
  const deadline = setTimeout(() => {
    entry.timedOut = true;
    controller.abort();
  }, FETCH_DEADLINE_MS);
  entry.promise = (async () => {
    try {
      let res = serverSupportsPreview === false
        ? { status: 404, ok: false }
        : await fetchWithTimeout(
        `/display_only/preview/${meta.id}`,
        { cache: "no-store", signal: controller.signal },
        FETCH_DEADLINE_MS
      );
      if (res.status === 404 && meta.preview_bytes === undefined) {
        serverSupportsPreview = false; // old server: stop paying 404s
        // Old server without previews: fetch the original.
        res = await fetchWithTimeout(
          `/display_only/image/${meta.id}`,
          { cache: "no-store", signal: controller.signal },
          FETCH_DEADLINE_MS
        );
      }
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
        width: meta.width || 0,
        height: meta.height || 0,
        previewBytes: meta.preview_bytes || 0,
        contentType: meta.content_type || blob.type,
        bytes: meta.bytes ?? blob.size,
        url: URL.createObjectURL(blob),
        thumbUrl: null,
        insertIdx,
        revoked: false,
      };
      item.blob = blob;
      return { item };
    } catch (e) {
      if (entry.timedOut) return { error: true }; // slow network: retry soon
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
  localDirtySinceSync = true;
  return true;
}

async function addFromMeta(meta) {
  const result = await fetchItem(meta);
  if (!result.item) return result;
  const added = commitItem(result.item);
  if (added && result.item.blob) {
    // Thumbnail after commit: the large view must not wait on a
    // phone-side decode+resize+re-encode.
    const blob = result.item.blob;
    result.item.blob = null;
    makeThumb(blob, result.item.width, result.item.height).then((thumbUrl) => {
      if (!thumbUrl) return;
      if (itemsById.get(result.item.id) === result.item && !result.item.revoked) {
        result.item.thumbUrl = thumbUrl;
        render();
      } else {
        URL.revokeObjectURL(thumbUrl);
      }
    });
  }
  return { ...result, added };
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
    // Short-circuit only when local state provably matches the last
    // server snapshot: no tombstones, no missing items.
    const canShortCircuit =
      protocolKnown && bootId && !localDirtySinceSync &&
      tombstones.size === 0 && itemsById.size === lastServerCount;
    const listUrl = canShortCircuit
      ? `/display_only/list?boot_id=${bootId}&version=${knownVersion}`
      : "/display_only/list";
    const res = await fetchWithTimeout(listUrl, { cache: "no-store" });
    if (!res.ok) return "fail";
    data = await res.json();
  } catch (e) {
    return "fail";
  }
  if (data?.unchanged) {
    if (genAtStart !== clearGeneration || clearPending) syncDirty = true;
    return "ok";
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
  lastServerCount = data.items.length;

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
  if (!partial) localDirtySinceSync = false;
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
          ? `Buffer cleared — server RAM emptied (${deletedShown} removed).`
          : "Buffer cleared — server RAM is empty.",
        "check"
      );
      requestSync();
    } else if (result.kind === "http") {
      rollbackTombstones(op);
      setTransientStatus(`Couldn't clear (HTTP ${result.status}) — resyncing.`, "alert");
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
      setTransientStatus("Clear outcome unknown — resyncing to check.", "alert");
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
        ? "Already gone from server RAM."
        : "Discarded — removed from server RAM.",
      "check"
    );
    requestSync();
  } else if (result.kind === "http") {
    rollbackTombstones(op);
    setTransientStatus(`Couldn't discard (HTTP ${result.status}) — resyncing.`, "alert");
    requestSync();
  } else {
    // Unknown: lift the tombstone and let the authoritative list
    // decide -- if the remove applied, the id is simply absent.
    rollbackTombstones(op);
    setTransientStatus("Discard outcome unknown — resyncing to check.", "alert");
    requestSync();
  }
}

// --- design tokens & icons ----------------------------------------------------
// "Buffer" review surface: image is the UI, chrome at the edges, one
// amber accent, neutral icon controls, actions in the thumb zone.

const T = {
  bg: "rgba(16,17,20,.96)",
  matte: "#08090b",
  surface: "#1b1d22",
  surfaceHi: "#26292f",
  hairline: "rgba(255,255,255,.09)",
  text: "#f2f3f5",
  text2: "#9aa0aa",
  text3: "#8a919c",
  accent: "#ffb224",
  live: "#3ddc84",
  danger: "#ff5c5c",
};

const ICONS = {
  stack: '<rect x="7" y="7" width="13" height="13" rx="2"/><path d="M4 15V6a2 2 0 0 1 2-2h9"/>',
  chevL: '<path d="M14.5 5.5L8 12l6.5 6.5"/>',
  chevR: '<path d="M9.5 5.5L16 12l-6.5 6.5"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/>',
  download: '<path d="M12 4v10.5m0 0L8 10.5m4 4l4-4"/><path d="M4.5 19.5h15"/>',
  refresh: '<path d="M20 12a8 8 0 1 1-2.34-5.66"/><path d="M20.5 3.5v4.5H16"/>',
  trash: '<path d="M4 7h16M9.5 7V5a1.5 1.5 0 0 1 1.5-1.5h2A1.5 1.5 0 0 1 14.5 5v2m3.2 0l-.7 11.1a2 2 0 0 1-2 1.9H9a2 2 0 0 1-2-1.9L6.3 7"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  pin: '<path d="M9 4h6l-1.2 6.5L17 14H7l3.2-3.5z"/><path d="M12 14v6.5"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  alert: '<path d="M12 4L2.8 19.5h18.4z"/><path d="M12 10v4.2"/><circle cx="12" cy="17.2" r=".4" fill="currentColor"/>',
  expand: '<path d="M9 4H4v5m11-5h5v5M9 20H4v-5m11 5h5v-5"/>',
};

function icon(name, size = 19) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;
}

function iconBtn(name, label, fn, size = 38) {
  const b = document.createElement("button");
  b.innerHTML = icon(name);
  b.title = label;
  b.setAttribute("aria-label", label);
  b.onclick = fn;
  b.style.cssText =
    `width:${size}px;height:${size}px;flex:none;display:flex;align-items:center;justify-content:center;` +
    `border:0;border-radius:10px;background:transparent;color:${T.text2};cursor:pointer;padding:0`;
  return b;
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
  const latest = items[items.length - 1];
  const pinned = Boolean(selectedId && shown);

  // Launcher: latest thumbnail + count badge.
  countLabel.textContent = items.length ? String(items.length) : "";
  countLabel.style.display = items.length ? "flex" : "none";
  button.setAttribute(
    "aria-label",
    `Open Buffer, ${items.length} image${items.length === 1 ? "" : "s"}`
  );
  // Launcher never shows an image preview: it sits on the canvas,
  // where workflow screenshots would capture it.
  metaLabel.textContent = items.length
    ? `${items.length} · ${fmtBytes(items.reduce((s, i) => s + (i.bytes || 0) + (i.previewBytes || 0), 0))} RAM`
    : "RAM only";
  renderStatus();

  const signature =
    items.map((i) => i.id + (i.thumbUrl ? "t" : "")).join(",") +
    "|" + (shown ? shown.id : "") +
    "|" + (selectedId || "");
  if (signature === lastSignature) return; // no change: no DOM churn
  lastSignature = signature;
  if (clearArmed && itemsById.size !== armedCount) disarmClear();


  // Stage.
  if (latestImg.dataset.shownId !== (shown ? shown.id : "")) {
    latestImg.dataset.shownId = shown ? shown.id : "";
    if (shown) latestImg.src = shown.url;
    else latestImg.removeAttribute?.("src");
    resetZoom();
  }
  latestImg.style.display = shown ? "block" : "none";
  emptyState.style.display = shown ? "none" : "flex";
  const pos = shown ? items.indexOf(shown) + 1 : 0;
  latestName.textContent = shown ? shown.filename : "";
  latestName.title = shown ? shown.filename : "";
  latestName.style.display = shown ? "block" : "none";
  statePill.innerHTML = pinned
    ? `${icon("pin", 12)}<span>PINNED · ${pos} / ${items.length}</span><span style="opacity:.65">resume</span>`
    : `<span style="width:6px;height:6px;border-radius:50%;background:${T.live};flex:none"></span><span>LIVE · ${pos} / ${items.length}</span>`;
  statePill.style.color = pinned ? T.accent : T.text;
  statePill.style.cursor = pinned ? "pointer" : "default";
  statePill.setAttribute("aria-label",
    pinned ? "Pinned; tap to resume following newest" : "Following newest");
  statePill.style.display = shown ? "flex" : "none";
  prevBtn.style.opacity = pos <= 1 ? ".25" : "1";
  prevBtn.style.pointerEvents = pos <= 1 ? "none" : "auto";
  nextBtn.style.opacity = pos >= items.length ? ".25" : "1";
  nextBtn.style.pointerEvents = pos >= items.length ? "none" : "auto";
  pinDockLabel.textContent = pinned ? "Follow" : "Pin";
  pinDockBtn.style.color = pinned ? T.accent : T.text;
  dock.style.opacity = shown ? "1" : ".35";
  dock.style.pointerEvents = shown ? "auto" : "none";
  for (const b of dock.children) b.disabled = !shown;

  // Filmstrip: reuse thumb elements by id so a new arrival does not
  // rebuild (and re-decode) the whole strip.
  const seen = new Set();
  const wraps = items.map((item) => {
    seen.add(item.id);
    const isShown = shown && item.id === shown.id;
    let rec = thumbEls.get(item.id);
    if (!rec) {
      const wrap = document.createElement("div");
      const img = document.createElement("img");
      img.alt = item.filename;
      img.tabIndex = 0;
      img.setAttribute("role", "button");
      img.setAttribute("aria-label", `Show ${item.filename} large`);
      img.style.cssText =
        "width:56px;height:56px;object-fit:cover;display:block;cursor:pointer";
      img.title = item.filename;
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
      const dot = document.createElement("div");
      dot.style.cssText =
        `position:absolute;top:5px;right:5px;width:7px;height:7px;border-radius:50%;background:${T.live};box-shadow:0 0 0 2px rgba(0,0,0,.45);display:none`;
      wrap.append(img, dot);
      rec = { wrap, img, dot, src: "" };
      thumbEls.set(item.id, rec);
    }
    rec.wrap.style.cssText =
      "position:relative;width:56px;height:56px;flex:none;border-radius:10px;overflow:hidden;background:#111;" +
      (isShown
        ? `outline:2px solid ${T.accent};outline-offset:2px`
        : "opacity:.55");
    const src = item.thumbUrl || item.url;
    if (rec.src !== src) {
      rec.src = src;
      rec.img.src = src;
    }
    rec.dot.style.display =
      latest && item.id === latest.id && pinned ? "block" : "none";
    return rec.wrap;
  });
  for (const id of [...thumbEls.keys()]) {
    if (!seen.has(id)) thumbEls.delete(id);
  }
  const seq = items.map((i) => i.id).join(",");
  if (seq !== lastThumbSeq) {
    lastThumbSeq = seq;
    lastScrolledId = null;
    thumbs.replaceChildren(...wraps);
  }
  thumbs.style.display = items.length ? "flex" : "none";
  const shownIdx = shown ? items.indexOf(shown) : -1;
  const shownEl = shownIdx >= 0 ? thumbs.children[shownIdx] : null;
  if (shownEl && shown.id !== lastScrolledId) {
    lastScrolledId = shown.id;
    if (thumbs.scrollTo) {
      thumbs.scrollTo({
        left: shownEl.offsetLeft - (thumbs.clientWidth - 56) / 2,
        behavior: "smooth",
      });
    }
  }
  const overflows = thumbs.scrollWidth > thumbs.clientWidth;
  const mask = overflows
    ? "linear-gradient(90deg,transparent,#000 14px,#000 calc(100% - 14px),transparent)"
    : "none";
  thumbs.style.maskImage = mask;
  thumbs.style.webkitMaskImage = mask;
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

function togglePin() {
  const shown = shownItem();
  if (!shown) return;
  selectedId = selectedId ? null : shown.id;
  render();
}

function discardShown() {
  const shown = shownItem();
  if (shown) removeItem(shown);
}

async function downloadShown() {
  const shown = shownItem();
  if (!shown || !itemsById.has(shown.id)) {
    setTransientStatus("That image is no longer in the buffer.", "alert");
    return;
  }
  try {
    const res = await fetch(`/display_only/image/${shown.id}`);
    if (!res.ok) throw new Error(String(res.status));
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement("a");
    a.href = url;
    a.download = shown.filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  } catch (e) {
    setTransientStatus("Download failed — image may have been cleared.", "alert");
  }
}

async function copyShown() {
  const shown = shownItem();
  if (!shown || !navigator.clipboard?.write) {
    setTransientStatus("Clipboard copy not available in this browser.", "alert");
    return;
  }
  try {
    // Promise form preserves transient activation across the fetch.
    const pngPromise = (async () => {
      const res = await fetch(`/display_only/image/${shown.id}`);
      if (!res.ok) throw new Error(String(res.status));
      let blob = await res.blob();
      if (blob.type !== "image/png") {
        const bmp = await createImageBitmap(blob);
        const canvas = document.createElement("canvas");
        canvas.width = bmp.width;
        canvas.height = bmp.height;
        canvas.getContext("2d").drawImage(bmp, 0, 0);
        bmp.close();
        blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
      }
      return blob;
    })();
    await navigator.clipboard.write([new ClipboardItem({ "image/png": pngPromise })]);
    setTransientStatus("Copied to clipboard.", "check");
  } catch (e) {
    setTransientStatus("Copy failed — use Download instead.", "alert");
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
    setTransientStatus("Connection lost — retrying…", "alert", backoffMs);
    schedulePoll(backoffMs);
  } else {
    backoffMs = 0;
    schedulePoll(result === "partial" ? 5000 : panelOpen() ? 5000 : 30000);
  }
}

// --- UI -----------------------------------------------------------------------

let fabIcon, metaLabel, stage, statePill;
let prevBtn, nextBtn, emptyState, dock, pinDockBtn, pinDockLabel, toast;
let clearBtn, clearArmed = false, clearArmTimer = null, lastScrolledId = null, armedCount = -1;
const thumbEls = new Map(); // id -> {wrap, img, dot, src}
let lastThumbSeq = "";
let toastIcon, toastText;

function setPanelOpen(open) {
  if (!open && clearArmed) disarmClear();
  panel.style.display = open ? "flex" : "none";
  button.style.display = open ? "none" : "block";
  if (open) {
    requestSync();
    schedulePoll(5000);
  }
}

// --- zoom ---------------------------------------------------------------------
let zoomScale = 1, zoomX = 0, zoomY = 0;
function applyZoom() {
  if (!latestImg) return;
  latestImg.style.transform =
    zoomScale === 1 ? "" : `translate(${zoomX}px,${zoomY}px) scale(${zoomScale})`;
  latestImg.style.cursor = zoomScale > 1 ? "grab" : "zoom-in";
}
function resetZoom() {
  zoomScale = 1; zoomX = 0; zoomY = 0;
  applyZoom();
}
function clampZoom() {
  zoomScale = Math.min(6, Math.max(1, zoomScale));
  if (zoomScale === 1) { zoomX = 0; zoomY = 0; return; }
  const w = stage?.clientWidth || 0, h = stage?.clientHeight || 0;
  const maxX = (w * (zoomScale - 1)) / 2, maxY = (h * (zoomScale - 1)) / 2;
  zoomX = Math.min(maxX, Math.max(-maxX, zoomX));
  zoomY = Math.min(maxY, Math.max(-maxY, zoomY));
}
function zoomAt(cx, cy, factor) {
  const next = Math.min(6, Math.max(1, zoomScale * factor));
  const ratio = next / zoomScale;
  zoomX = cx - (cx - zoomX) * ratio;
  zoomY = cy - (cy - zoomY) * ratio;
  zoomScale = next;
  clampZoom();
  applyZoom();
}

function buildUi() {
  // Launcher: latest-thumbnail tile + count badge.
  button = document.createElement("button");
  button.style.cssText =
    `position:fixed;right:14px;bottom:calc(14px + env(safe-area-inset-bottom,0px));z-index:10000;` +
    `width:52px;height:52px;border-radius:14px;border:1px solid ${T.hairline};background:${T.surface};` +
    `box-shadow:0 8px 28px rgba(0,0,0,.55);cursor:pointer;padding:0;overflow:visible`;
  fabIcon = document.createElement("span");
  fabIcon.innerHTML = icon("stack", 22);
  fabIcon.style.cssText =
    `display:flex;align-items:center;justify-content:center;width:100%;height:100%;color:${T.text2}`;
  countLabel = document.createElement("span");
  countLabel.style.cssText =
    `position:absolute;top:-7px;right:-7px;min-width:20px;height:20px;padding:0 5px;border-radius:999px;` +
    `background:${T.accent};color:#1a1200;font-size:11px;font-weight:700;display:none;align-items:center;justify-content:center;` +
    `font-variant-numeric:tabular-nums;box-shadow:0 2px 8px rgba(0,0,0,.5)`;
  button.append(fabIcon, countLabel);
  button.title = "Buffer — display-only images (RAM only)";
  button.onclick = () => setPanelOpen(true);

  // Panel: bottom sheet.
  panel = document.createElement("div");
  panel.style.cssText =
    `position:fixed;left:0;right:0;bottom:0;z-index:10000;display:none;flex-direction:column;` +
    `height:min(96dvh,980px);max-width:820px;margin:0 auto;overflow:hidden;` +
    `background:${T.bg};` +
    `color:${T.text};border:1px solid ${T.hairline};border-bottom:0;border-radius:20px 20px 0 0;` +
    `box-shadow:0 -12px 48px rgba(0,0,0,.6);font-family:inherit;` +
    `padding-bottom:env(safe-area-inset-bottom,0px)`;
  panel.style.display = "none";

  const grabber = document.createElement("div");
  grabber.style.cssText =
    "flex:none;width:36px;height:4px;border-radius:2px;background:rgba(255,255,255,.25);margin:8px auto 2px";

  // Top bar: identity + session actions.
  const header = document.createElement("div");
  header.style.cssText =
    `flex:none;display:flex;align-items:center;gap:4px;padding:4px 8px 8px 16px;border-bottom:1px solid ${T.hairline}`;
  const titleWrap = document.createElement("div");
  titleWrap.style.cssText = "flex:1;min-width:0;display:flex;align-items:baseline;gap:8px";
  const title = document.createElement("span");
  title.textContent = "Buffer";
  title.style.cssText = "font-size:15px;font-weight:650;letter-spacing:.01em";
  metaLabel = document.createElement("span");
  metaLabel.style.cssText =
    `font-size:11px;color:${T.text3};font-variant-numeric:tabular-nums;white-space:nowrap`;
  titleWrap.append(title, metaLabel);
  const refreshBtn = iconBtn("refresh", "Refresh", () => requestSync(), 44);
  clearBtn = iconBtn("trash", "Clear all (empties server RAM)", onClearTap, 44);
  clearBtn.style.width = "82px";
  clearBtn.style.gap = "5px";
  clearBtn.innerHTML = icon("trash", 17) + '<span style="font-size:12px;font-weight:600">Clear</span>';
  const closeBtn = iconBtn("close", "Close", () => setPanelOpen(false), 44);
  header.append(titleWrap, refreshBtn, clearBtn, closeBtn);


  // Stage with overlays.
  stage = document.createElement("div");
  stage.style.cssText =
    `position:relative;flex:1 1 auto;min-height:0;margin:0;background:${T.matte};overflow:hidden`;
  latestImg = document.createElement("img");
  latestImg.alt = "Display-only image";
  latestImg.title = "Pinch or double-tap to zoom";
  latestImg.style.cssText =
    "display:none;width:100%;height:100%;object-fit:contain";
  latestImg.decoding = "async";
  latestImg.style.transformOrigin = "center center";
  latestImg.style.willChange = "transform";

  // Gestures: pinch zoom, pan when zoomed, swipe prev/next at 1x,
  // double-tap toggles 2.5x at the tap point, wheel zooms (desktop).
  let pinchDist = 0, panLast = null, swipeStartX = null, lastTap = 0, lastTapPos = null, touchStartPos = null;
  const stagePoint = (t) => {
    const r = stage.getBoundingClientRect();
    return { x: t.clientX - r.left - r.width / 2, y: t.clientY - r.top - r.height / 2 };
  };
  stage.style.touchAction = "none";
  stage.addEventListener("touchstart", (e) => {
    if (e.target?.closest?.("button")) return; // overlay controls own their taps
    const ts = e.changedTouches;
    if (e.touches.length === 2) {
      pinchDist = Math.hypot(
        e.touches[0].clientX - e.touches[1].clientX,
        e.touches[0].clientY - e.touches[1].clientY
      );
      panLast = null; swipeStartX = null;
    } else if (ts?.[0]) {
      panLast = { x: ts[0].clientX, y: ts[0].clientY };
      touchStartPos = { x: ts[0].clientX, y: ts[0].clientY };
      swipeStartX = ts[0].clientX;
    }
  }, { passive: true });
  stage.addEventListener("touchmove", (e) => {
    if (e.touches.length === 2 && pinchDist > 0) {
      const dist = Math.hypot(
        e.touches[0].clientX - e.touches[1].clientX,
        e.touches[0].clientY - e.touches[1].clientY
      );
      const mid = stagePoint({
        clientX: (e.touches[0].clientX + e.touches[1].clientX) / 2,
        clientY: (e.touches[0].clientY + e.touches[1].clientY) / 2,
      });
      zoomAt(mid.x, mid.y, dist / pinchDist);
      pinchDist = dist;
      e.preventDefault();
    } else if (zoomScale > 1 && panLast && e.changedTouches?.[0]) {
      const t = e.changedTouches[0];
      zoomX += t.clientX - panLast.x;
      zoomY += t.clientY - panLast.y;
      panLast = { x: t.clientX, y: t.clientY };
      clampZoom();
      applyZoom();
      e.preventDefault();
    }
  }, { passive: false });
  stage.addEventListener("touchend", (e) => {
    const t = e.changedTouches?.[0];
    if (e.touches.length === 0) pinchDist = 0;
    if (e.touches.length === 1) {
      // Pinch -> one finger remains: pan from here, not dead.
      panLast = { x: e.touches[0].clientX, y: e.touches[0].clientY };
      touchStartPos = { ...panLast };
      swipeStartX = null;
      return;
    }
    if (!t) return;
    const moved = touchStartPos ? Math.hypot(t.clientX - touchStartPos.x, t.clientY - touchStartPos.y) : 99;
    if (zoomScale === 1 && swipeStartX !== null && Math.abs(t.clientX - swipeStartX) > 40) {
      step(t.clientX - swipeStartX < 0 ? 1 : -1);
      swipeStartX = null; panLast = null;
      return;
    }
    if (moved < 12) {
      const now = Date.now();
      if (now - lastTap < 320 && lastTapPos &&
          Math.hypot(t.clientX - lastTapPos.x, t.clientY - lastTapPos.y) < 40) {
        const pt = stagePoint(t);
        if (zoomScale > 1) resetZoom();
        else zoomAt(pt.x, pt.y, 2.5);
        lastTap = 0; lastTapPos = null;
      } else {
        lastTap = now;
        lastTapPos = { x: t.clientX, y: t.clientY };
      }
    }
    swipeStartX = null; panLast = null;
  }, { passive: true });
  stage.addEventListener("wheel", (e) => {
    e.preventDefault();
    const pt = stagePoint(e);
    zoomAt(pt.x, pt.y, Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0015)));
  }, { passive: false });
  stage.addEventListener("dblclick", (e) => {
    const pt = stagePoint(e);
    if (zoomScale > 1) resetZoom();
    else zoomAt(pt.x, pt.y, 2.5);
  });

  const chip = (extra = "") =>
    "position:absolute;display:flex;align-items:center;gap:6px;padding:8px 12px;border-radius:999px;" +
    `background:rgba(10,11,13,.62);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);` +
    `border:1px solid ${T.hairline};font-size:11px;font-weight:600;letter-spacing:.06em;` + extra;
  statePill = document.createElement("button");
  statePill.style.cssText = chip("top:10px;left:10px;cursor:pointer;font-family:inherit");
  statePill.title = "Following newest / pinned — tap to resume following";
  statePill.setAttribute("aria-label", "Follow state; tap to resume following newest");
  statePill.onclick = () => {
    if (selectedId) {
      selectedId = null;
      render();
    }
  };
  latestName = document.createElement("div");
  latestName.style.cssText =
    "position:absolute;left:10px;bottom:10px;max-width:55%;padding:5px 10px;border-radius:8px;" +
    `background:rgba(10,11,13,.62);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);` +
    `border:1px solid ${T.hairline};font-size:11px;color:${T.text2};` +
    "font-family:ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap;overflow:hidden;text-overflow:ellipsis";
  const navBtn = (name, label, delta, side) => {
    const b = iconBtn(name, label, () => step(delta), 44);
    b.style.cssText +=
      `;position:absolute;top:50%;transform:translateY(-50%);${side}:10px;border-radius:50%;` +
      `background:rgba(10,11,13,.55);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);` +
      `border:1px solid ${T.hairline};color:${T.text}`;
    return b;
  };
  prevBtn = navBtn("chevL", "Show previous image", -1, "left");
  nextBtn = navBtn("chevR", "Show next image", 1, "right");

  emptyState = document.createElement("div");
  emptyState.style.cssText =
    "position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;padding:24px;text-align:center";
  emptyState.innerHTML =
    `<span style="color:${T.text3}">${icon("stack", 30)}</span>` +
    `<div style="font-size:14px;font-weight:600;color:${T.text2}">Buffer is empty</div>` +
    `<div style="font-size:12px;color:${T.text3};max-width:270px;line-height:1.5">Queue a workflow ending in Display Only Image. Images land here, in RAM only — nothing written to disk.</div>`;

  const expandBtn = iconBtn("expand", "Open full-size in a new tab", () => {
    const shown = shownItem();
    if (shown && itemsById.has(shown.id)) window.open(`/display_only/image/${shown.id}`, "_blank");
  }, 40);
  expandBtn.style.cssText +=
    `;position:absolute;right:10px;bottom:10px;border-radius:50%;` +
    `background:rgba(10,11,13,.55);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);` +
    `border:1px solid ${T.hairline};color:${T.text}`;
  stage.append(latestImg, emptyState, statePill, latestName, prevBtn, nextBtn, expandBtn);

  // Action dock: shown-image actions in the thumb zone.
  dock = document.createElement("div");
  dock.style.cssText = "flex:none;display:flex;gap:8px;padding:8px 12px 8px;max-width:504px;width:100%;margin:0 auto;box-sizing:border-box";
  const dockBtn = (name, label, fn, opts = {}) => {
    const b = document.createElement("button");
    b.setAttribute("aria-label", label);
    b.title = label;
    b.onclick = fn;
    b.style.cssText =
      "flex:1;height:50px;border-radius:14px;border:1px solid " +
      (opts.primary ? "transparent" : T.hairline) +
      ";display:flex;flex-direction:column;align-items:center;justify-content:center;gap:3px;cursor:pointer;font-family:inherit;" +
      `background:${opts.primary ? T.accent : opts.danger ? "rgba(255,92,92,.10)" : T.surface};` +
      `color:${opts.primary ? "#1a1200" : opts.danger ? T.danger : T.text}`;
    const lab = document.createElement("span");
    lab.textContent = label;
    lab.style.cssText = "font-size:11px;font-weight:600";
    b.innerHTML = icon(name, 20);
    b.append(lab);
    return { btn: b, label: lab };
  };
  const discard = dockBtn("trash", "Discard", discardShown, { danger: true });
  const copy = dockBtn("copy", "Copy", copyShown);
  const pin = dockBtn("pin", "Pin", togglePin);
  pinDockBtn = pin.btn;
  pinDockLabel = pin.label;
  const download = dockBtn("download", "Download", downloadShown, { primary: true });
  dock.append(discard.btn, copy.btn, pin.btn, download.btn);

  // Filmstrip.
  thumbs = document.createElement("div");
  thumbs.style.cssText =
    "flex:none;display:flex;flex-direction:row;flex-wrap:nowrap;gap:8px;overflow-x:auto;overflow-y:hidden;" +
    "padding:2px 12px 8px;scrollbar-width:none;overscroll-behavior:contain;justify-content:safe center;" +
    "";

  statusLabel = document.createElement("div");
  statusLabel.style.cssText =
    `flex:none;padding:0 12px 7px;font-size:10.5px;color:${T.text3};font-variant-numeric:tabular-nums`;

  toast = document.createElement("div");
  toast.setAttribute("aria-live", "polite");
  toastIcon = document.createElement("span");
  toastIcon.style.cssText = "display:flex;flex:none";
  toastText = document.createElement("span");
  toastText.style.cssText = "overflow:hidden;text-overflow:ellipsis";
  toast.append(toastIcon, toastText);
  toast.style.cssText =
    "position:absolute;left:50%;transform:translateX(-50%);bottom:calc(172px + env(safe-area-inset-bottom,0px));z-index:5;display:none;pointer-events:none;" +
    "align-items:center;gap:8px;padding:9px 14px;border-radius:999px;max-width:88%;" +
    `background:${T.surfaceHi};border:1px solid ${T.hairline};box-shadow:0 10px 30px rgba(0,0,0,.55);` +
    `font-size:12.5px;color:${T.text};white-space:nowrap;overflow:hidden;text-overflow:ellipsis`;

  let grabStartY = null;
  grabber.style.touchAction = "none";
  grabber.style.padding = "6px 40px";
  grabber.style.backgroundClip = "content-box";
  grabber.addEventListener("touchstart", (e) => {
    grabStartY = e.changedTouches?.[0]?.clientY ?? null;
  }, { passive: true });
  grabber.addEventListener("touchend", (e) => {
    const endY = e.changedTouches?.[0]?.clientY;
    if (grabStartY !== null && endY !== undefined && endY - grabStartY > 50) {
      setPanelOpen(false);
    }
    grabStartY = null;
  }, { passive: true });

  const focusStyle = document.createElement("style");
  focusStyle.textContent =
    ".display-only-ui :focus-visible{outline:2px solid #ffb224;outline-offset:2px}";
  panel.classList?.add("display-only-ui");
  button.classList?.add("display-only-ui");
  document.head?.appendChild(focusStyle);

  panel.append(grabber, header, stage, dock, thumbs, statusLabel, toast);
  document.body.append(button, panel);

  const applyLayout = () => {
    const short = window.innerHeight < 560;
    panel.style.height = short ? "100dvh" : "min(96dvh,980px)";
    panel.style.borderRadius = short ? "0" : "20px 20px 0 0";
    statusLabel.style.display = short ? "none" : "block";
  };
  window.addEventListener?.("resize", applyLayout);
  applyLayout();

  document.addEventListener("keydown", (e) => {
    if (!panelOpen()) return;
    const tag = e.target?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || e.target?.isContentEditable)
      return;
    if (e.key === "ArrowLeft") step(-1);
    else if (e.key === "ArrowRight") step(1);
    else if (e.key === "Escape") setPanelOpen(false);
  });

  render();
}

// Two-tap arm for the destructive, privacy-critical clear.
function onClearTap() {
  const count = itemsById.size + pendingFetches.size;
  if (!count) return;
  if (!clearArmed) {
    clearArmed = true;
    armedCount = itemsById.size;
    clearBtn.innerHTML =
      `<span style="font-size:12px;font-weight:700;color:${T.danger};white-space:nowrap">Clear ${count}?</span>`;
    clearBtn.style.background = "rgba(255,92,92,.14)";
    clearArmTimer = setTimeout(disarmClear, 3000);
    return;
  }
  disarmClear();
  clearAll();
}

function disarmClear() {
  clearArmed = false;
  if (clearArmTimer) clearTimeout(clearArmTimer);
  clearArmTimer = null;
  if (clearBtn) {
    clearBtn.innerHTML =
      icon("trash", 17) + '<span style="font-size:12px;font-weight:600">Clear</span>';
    clearBtn.style.background = "transparent";
  }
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
  localDirtySinceSync = true;
  const result = await addFromMeta(meta);
  if (result.added) {
    render();
    if (!panelOpen()) {
      const token = ++flashToken;
      button.style.boxShadow = `0 0 0 3px ${T.accent},0 8px 28px rgba(0,0,0,.55)`;
      setTimeout(() => {
        if (token === flashToken) {
          button.style.boxShadow = "0 8px 28px rgba(0,0,0,.55)";
        }
      }, 900);
    }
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
