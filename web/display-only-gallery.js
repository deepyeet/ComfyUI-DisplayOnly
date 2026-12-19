// Display-only gallery, RAM-buffer edition.
//
// The DisplayOnlyImage node stores finished images in a small
// server-side RAM buffer (count/byte/TTL capped, nothing on disk) and
// sends a small JSON event. This gallery fetches images over HTTP and
// re-syncs from /display_only/list on load, on websocket reconnect,
// whenever the panel is opened, when the tab becomes visible, and on
// an adaptive poll (5 s panel open, 30 s closed, exponential backoff
// while the server is unreachable) -- so a dropped socket,
// backgrounded tab, or reload no longer loses images. Fetches time
// out so a hung connection cannot wedge syncing, missing images fetch
// in parallel but display in server order, and rendering is skipped
// entirely when nothing changed, so polling never churns the DOM,
// resets scroll, or yanks the large view away from a pinned image.
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const items = []; // {id, filename, contentType, url, thumbUrl}, server order
let button, panel, latestImg, latestName, thumbs, countLabel, statusLabel;
let syncing = false;
let serverInfo = null; // {bytes_total, max_images, max_bytes, ttl_seconds}
let lastSignature = "";
let pollTimer = null;
let backoffMs = 0;
// Which image the large view shows. null = follow the newest image as
// generations arrive. Clicking an older thumbnail pins that image:
// renders (polls, reconnect/visibility syncs, new arrivals) must not
// yank the view back to the newest. Clicking the newest thumbnail
// resumes following.
let selectedId = null;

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

function revoke(item) {
  if (item.url) URL.revokeObjectURL(item.url);
  if (item.thumbUrl) URL.revokeObjectURL(item.thumbUrl);
}

async function fetchWithTimeout(path, options = {}, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await api.fetchApi(path, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchItem(meta) {
  const res = await fetchWithTimeout(`/display_only/image/${meta.id}`, {
    cache: "no-store",
  });
  if (!res.ok) return null; // Evicted/expired/cleared before we fetched it.
  const blob = await res.blob();
  return {
    id: meta.id,
    filename: meta.filename,
    contentType: meta.content_type || blob.type,
    url: URL.createObjectURL(blob),
    thumbUrl: await makeThumb(blob),
  };
}

async function syncList() {
  if (syncing) return true;
  syncing = true;
  try {
    const res = await fetchWithTimeout("/display_only/list", {
      cache: "no-store",
    });
    if (!res.ok) return false;
    const data = await res.json();
    serverInfo = data;
    const serverIds = new Set(data.items.map((i) => i.id));
    for (let i = items.length - 1; i >= 0; i--) {
      if (!serverIds.has(items[i].id)) {
        revoke(items[i]);
        items.splice(i, 1);
      }
    }
    const missing = data.items.filter(
      (meta) => !items.some((i) => i.id === meta.id)
    );
    if (missing.length) {
      const fetched = await Promise.all(missing.map(fetchItem));
      for (const item of fetched) {
        if (!item) continue;
        if (items.some((i) => i.id === item.id)) revoke(item); // websocket beat us
        else items.push(item);
      }
      const order = new Map(data.items.map((meta, idx) => [meta.id, idx]));
      items.sort((a, b) => order.get(a.id) - order.get(b.id));
    }
    render();
    return true;
  } catch (e) {
    return false; // Server unreachable; poll backoff handles retry.
  } finally {
    syncing = false;
  }
}

function shownItem() {
  const latest = items[items.length - 1];
  if (!selectedId) return latest;
  const pinned = items.find((i) => i.id === selectedId);
  if (!pinned) selectedId = null; // discarded/expired/evicted: follow again
  return pinned || latest;
}

function fmtBytes(n) {
  if (n == null) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function setStatus(text) {
  if (statusLabel) statusLabel.textContent = text;
}

function render() {
  if (!button) return;
  const shown = shownItem();
  const signature =
    items.map((i) => i.id).join(",") + "|" + (shown ? shown.id : "");
  countLabel.textContent = items.length ? ` (${items.length})` : "";
  if (serverInfo) {
    setStatus(
      `${items.length} image${items.length === 1 ? "" : "s"} · ` +
        `${fmtBytes(serverInfo.bytes_total)} in server RAM` +
        (serverInfo.ttl_seconds
          ? ` · auto-expire ${Math.round(serverInfo.ttl_seconds / 60)} min`
          : "")
    );
  }
  if (signature === lastSignature) return; // poll with no change: no DOM churn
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
      wrap.style.cssText = "display:flex;flex-direction:column;gap:4px;width:104px";
      const img = document.createElement("img");
      img.src = item.thumbUrl || item.url;
      img.alt = item.filename;
      img.tabIndex = 0;
      img.setAttribute("role", "button");
      img.setAttribute("aria-label", `Show ${item.filename} large`);
      img.style.cssText =
        "width:104px;height:104px;object-fit:cover;border-radius:6px;cursor:pointer;background:#111" +
        (shown && item.id === shown.id
          ? ";outline:2px solid #2b6cb0;outline-offset:1px"
          : "");
      img.title = "Show large";
      const pin = () => {
        // Pin this image, unless it is the newest: clicking that one
        // means "follow new generations again".
        selectedId =
          item.id === items[items.length - 1]?.id ? null : item.id;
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
      rm.onclick = async () => {
        try {
          await api.fetchApi(`/display_only/remove/${item.id}`, {
            method: "POST",
            headers: { "X-Display-Only": "1" },
          });
        } catch (e) {}
        revoke(item);
        const at = items.findIndex((i) => i.id === item.id);
        if (at >= 0) items.splice(at, 1);
        if (selectedId === item.id) selectedId = null;
        render();
      };
      row.append(dl, rm);
      wrap.append(img, row);
      return wrap;
    })
  );
}

function step(delta) {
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
  if (!shown) return;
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
    setStatus("Clipboard copy not available in this browser.");
    return;
  }
  try {
    let blob = await (await fetch(shown.url)).blob();
    if (blob.type !== "image/png") {
      // ClipboardItem reliably accepts PNG; convert jpeg/webp via canvas.
      const bmp = await createImageBitmap(blob);
      const canvas = document.createElement("canvas");
      canvas.width = bmp.width;
      canvas.height = bmp.height;
      canvas.getContext("2d").drawImage(bmp, 0, 0);
      bmp.close();
      blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    }
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    setStatus(`Copied ${shown.filename} to clipboard.`);
  } catch (e) {
    setStatus("Copy failed — use Download instead.");
  }
}

async function clearAll() {
  try {
    await api.fetchApi("/display_only/clear", {
      method: "POST",
      headers: { "X-Display-Only": "1" },
    });
  } catch (e) {}
  for (const item of items) revoke(item);
  items.length = 0;
  selectedId = null;
  if (serverInfo) serverInfo.bytes_total = 0;
  render();
}

function panelOpen() {
  return panel && panel.style.display !== "none";
}

function schedulePoll(delayMs) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(poll, delayMs);
}

async function poll() {
  if (document.visibilityState !== "visible") {
    schedulePoll(30000);
    return;
  }
  const ok = await syncList();
  if (ok) {
    backoffMs = 0;
    schedulePoll(panelOpen() ? 5000 : 30000);
  } else {
    backoffMs = Math.min(60000, backoffMs ? backoffMs * 2 : 5000);
    setStatus("Server unreachable — retrying…");
    schedulePoll(backoffMs);
  }
}

function buildUi() {
  button = document.createElement("button");
  button.style.cssText =
    "position:fixed;right:12px;bottom:12px;z-index:10000;padding:10px 14px;border:0;border-radius:999px;background:#1a202c;color:#fff;box-shadow:0 2px 10px rgba(0,0,0,.45);cursor:pointer;font-size:14px";
  button.innerHTML = "Display-only<span></span>";
  button.setAttribute("aria-label", "Toggle display-only image gallery");
  countLabel = button.querySelector("span");
  button.onclick = () => {
    const opening = !panelOpen();
    panel.style.display = opening ? "block" : "none";
    if (opening) {
      syncList();
      schedulePoll(5000);
    }
  };

  panel = document.createElement("div");
  panel.style.cssText =
    "position:fixed;left:8px;right:8px;bottom:60px;z-index:10000;display:none;max-height:78vh;overflow:auto;background:rgba(20,22,28,.97);color:#eee;border:1px solid #444;border-radius:12px;padding:12px;box-shadow:0 4px 24px rgba(0,0,0,.55);font-family:sans-serif";
  panel.style.display = "none";

  const header = document.createElement("div");
  header.style.cssText =
    "display:flex;gap:8px;align-items:center;margin-bottom:10px;flex-wrap:wrap";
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
    mkBtn("Refresh", syncList),
    mkBtn("Download shown", downloadShown),
    clearBtn,
    closeBtn
  );

  latestImg = document.createElement("img");
  latestImg.alt = "Display-only image";
  latestImg.title = "Open full-size in a new tab";
  latestImg.style.cssText =
    "display:none;max-width:100%;max-height:46vh;object-fit:contain;margin:0 auto;border-radius:8px;background:#111;cursor:zoom-in";
  latestImg.onclick = () => {
    const shown = shownItem();
    if (shown) window.open(shown.url, "_blank");
  };
  latestName = document.createElement("div");
  latestName.style.cssText =
    "text-align:center;margin:8px 0 4px;color:#bbb;font-size:13px;word-break:break-all";
  statusLabel = document.createElement("div");
  statusLabel.style.cssText =
    "text-align:center;margin:0 0 12px;color:#888;font-size:12px";
  thumbs = document.createElement("div");
  thumbs.style.cssText = "display:flex;flex-wrap:wrap;gap:10px";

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

app.registerExtension({
  name: "DisplayOnlyGallery",
  async setup() {
    buildUi();
    api.addEventListener("display_only_image", async (event) => {
      const meta = event?.detail;
      if (!meta?.id || items.some((i) => i.id === meta.id)) return;
      const item = await fetchItem(meta);
      if (item && !items.some((i) => i.id === item.id)) {
        items.push(item);
        render();
      } else if (item) {
        revoke(item); // a sync beat us to it
      }
      // Badge flash instead of force-opening the panel over the canvas.
      button.style.background = "#2b6cb0";
      setTimeout(() => (button.style.background = "#1a202c"), 1200);
    });
    api.addEventListener("reconnected", () => syncList());
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") syncList();
    });
    await syncList();
    schedulePoll(30000);
  },
});
