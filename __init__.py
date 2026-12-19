"""Display-only image output for ComfyUI.

Finished images are encoded (PNG by default; JPEG and lossless WebP
optional) and held in a small in-memory ring buffer on the server.
Nothing is written to disk: no output file, no temp file, no embedded
prompt/workflow metadata. The browser gallery
(web/display-only-gallery.js) fetches images over HTTP from
/display_only/*, so a dropped websocket, a backgrounded phone tab, or
a page reload no longer loses the image -- it stays fetchable until
evicted from the buffer, expired, cleared, or the server restarts.

Buffer bounds (environment variables, read once at startup):
  COMFY_DISPLAY_ONLY_MAX_IMAGES  count cap            (default 20)
  COMFY_DISPLAY_ONLY_MAX_BYTES   total encoded bytes  (default 256 MiB)
  COMFY_DISPLAY_ONLY_TTL_SECONDS auto-expire age, 0=off (default 0)
The newest image is always kept, even if it alone exceeds the byte
cap, so a single huge render is never silently dropped.

Security posture: this pack adds no authentication of its own --
anyone who can reach the ComfyUI HTTP API can list/fetch the buffer,
the same access that lets them queue workflows, so keep ComfyUI
behind access control you trust. What the endpoints do enforce is
same-origin: cross-site browser requests (Origin / Sec-Fetch-Site
mismatch) are rejected, and state-changing POSTs additionally require
a custom header, so a random website in your browser cannot read or
wipe the buffer (CSRF-style attacks from other origins). Responses are
no-store + nosniff + no-referrer.

Note this node alone does not make a whole ComfyUI install
disk-silent: core history, the assets database, input uploads, and
other save/preview nodes have their own footprints. See the README
for the launch flags that pair with this node.
"""

import io
import os
import re
import threading
import time
import uuid
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from urllib.parse import urlsplit

import numpy as np
from aiohttp import web
from PIL import Image

from server import PromptServer


def _env_int(name, default, lo, hi):
    try:
        return max(lo, min(hi, int(os.environ.get(name, default))))
    except (TypeError, ValueError):
        print(f"[display-only] ignoring invalid {name}, using {default}")
        return default


MAX_IMAGES = _env_int("COMFY_DISPLAY_ONLY_MAX_IMAGES", 20, 1, 1000)
MAX_BYTES = _env_int(
    "COMFY_DISPLAY_ONLY_MAX_BYTES", 256 * 1024 * 1024, 1024 * 1024, 64 * 1024**3
)
TTL_SECONDS = _env_int("COMFY_DISPLAY_ONLY_TTL_SECONDS", 0, 0, 30 * 24 * 3600)

_lock = threading.Lock()
_buffer = deque()  # dicts: id, seq, epoch, filename, data, content_type, width, height, time
_total_bytes = 0
_counter = 0
# Protocol state (see DESIGN.md): boot_id distinguishes server restarts
# (counters reset), epoch increments on clear, version increments on
# every buffer mutation, seq orders entries by commit.
BOOT_ID = uuid.uuid4().hex
_epoch = 0
_version = 0
_seq = 0
_executor = None
_executor_lock = threading.Lock()

_FORMATS = {
    "png": ("png", "image/png"),
    "jpeg": ("jpg", "image/jpeg"),
    "webp (lossless)": ("webp", "image/webp"),
}


def _safe_prefix(prefix):
    prefix = re.sub(r'[\\/:*?"<>|\x00-\x1f\x7f]+', "_", str(prefix or "display")).strip()
    return (prefix or "display")[:64]


def _entry_bytes(entry):
    return len(entry["data"]) + len(entry.get("preview") or b"")


def _expire_locked(now=None):
    """Drop entries older than the TTL. Caller holds _lock.

    Returns True if anything expired (a buffer mutation)."""
    global _total_bytes
    if not TTL_SECONDS:
        return False
    cutoff = (now or time.time()) - TTL_SECONDS
    dropped = False
    while _buffer and _buffer[0]["time"] < cutoff:
        _total_bytes -= _entry_bytes(_buffer.popleft())
        dropped = True
    return dropped


def _store_many(encoded, prefix, ext, content_type):
    """Atomically store a batch; return surviving entries in order.

    One lock acquisition for the whole batch, so a list fetch sees all
    of it or none of it. Entries evicted by the caps before anyone was
    notified are not returned (never announced, never fetched).
    """
    global _counter, _total_bytes, _seq, _version
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    with _lock:
        if _expire_locked():
            _version += 1
        entries = []
        for data, preview, width, height in encoded:
            _counter += 1
            _seq += 1
            entry = {
                "id": uuid.uuid4().hex,
                "seq": _seq,
                "epoch": _epoch,
                "filename": f"{_safe_prefix(prefix)}_{stamp}_{_counter:05d}.{ext}",
                "data": data,
                "preview": preview,
                "content_type": content_type,
                "width": width,
                "height": height,
                "time": time.time(),
            }
            _buffer.append(entry)
            _total_bytes += len(data) + len(preview or b"")
            entries.append(entry)
        # Evict oldest until both caps hold; always keep the newest.
        while len(_buffer) > 1 and (
            len(_buffer) > MAX_IMAGES or _total_bytes > MAX_BYTES
        ):
            _total_bytes -= _entry_bytes(_buffer.popleft())
        if entries:
            _version += 1
            for entry in entries:
                entry["version"] = _version
        surviving = {e["id"] for e in _buffer}
        return [e for e in entries if e["id"] in surviving]


def _public(entry):
    return {
        "id": entry["id"],
        "seq": entry["seq"],
        "epoch": entry["epoch"],
        "boot_id": BOOT_ID,
        "version": entry.get("version", _version),
        "filename": entry["filename"],
        "content_type": entry["content_type"],
        "width": entry["width"],
        "height": entry["height"],
        "bytes": len(entry["data"]),
        "preview_bytes": len(entry.get("preview") or entry["data"]),
        "time": entry["time"],
    }


def _sweeper():
    global _version
    while True:
        time.sleep(min(30, max(1, TTL_SECONDS)))
        with _lock:
            if _expire_locked():
                _version += 1


if TTL_SECONDS:
    threading.Thread(target=_sweeper, daemon=True, name="display-only-ttl").start()


# --- HTTP endpoints ---------------------------------------------------------

routes = PromptServer.instance.routes

_NO_STORE = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
}


def _cross_site(request):
    """True if this looks like a cross-site browser request.

    Non-browser API clients send neither header and are trusted exactly
    as much as ComfyUI itself trusts them (they can queue workflows).
    """
    site = request.headers.get("Sec-Fetch-Site")
    if site:
        # Browser-set and unforgeable by web content. "same-origin" is
        # authoritative even behind a reverse proxy, where Origin's
        # host (the public name) legitimately differs from the Host
        # the backend sees (Tailscale Serve -> local proxy -> ComfyUI
        # made every clear/remove 403 before this).
        return site not in ("same-origin", "none")
    origin = request.headers.get("Origin")
    if origin:
        hosts = {
            request.headers.get("Host", ""),
            request.headers.get("X-Forwarded-Host", ""),
        }
        if urlsplit(origin).netloc not in hosts:
            return True
    return False


def _forbidden():
    return web.Response(status=403, text="cross-site request rejected", headers=_NO_STORE)


@routes.get("/display_only/list")
async def display_only_list(request):
    if _cross_site(request):
        return _forbidden()
    global _version
    with _lock:
        if _expire_locked():
            _version += 1
        # Poll short-circuit: client that already holds this exact
        # boot+version gets a tiny unchanged reply instead of the
        # full item list every 5 s.
        if (
            request.query.get("boot_id") == BOOT_ID
            and request.query.get("version") == str(_version)
        ):
            return web.json_response(
                {"unchanged": True, "boot_id": BOOT_ID,
                 "epoch": _epoch, "version": _version},
                headers=_NO_STORE,
            )
        payload = {
            "boot_id": BOOT_ID,
            "epoch": _epoch,
            "version": _version,
            "items": [_public(e) for e in _buffer],
            "bytes_total": _total_bytes,
            "max_images": MAX_IMAGES,
            "max_bytes": MAX_BYTES,
            "ttl_seconds": TTL_SECONDS,
        }
    return web.json_response(payload, headers=_NO_STORE)


@routes.get("/display_only/image/{image_id}")
async def display_only_image(request):
    if _cross_site(request):
        return _forbidden()
    global _version
    image_id = request.match_info["image_id"]
    with _lock:
        if _expire_locked():
            _version += 1
        entry = next((e for e in _buffer if e["id"] == image_id), None)
    if entry is None:
        return web.Response(
            status=404, text="not in buffer (evicted, expired, or cleared)",
            headers=_NO_STORE,
        )
    return web.Response(
        body=entry["data"],
        content_type=entry["content_type"],
        headers={
            **_NO_STORE,
            "Content-Disposition": f'inline; filename="{entry["filename"]}"',
        },
    )


@routes.get("/display_only/preview/{image_id}")
async def display_only_preview(request):
    """JPEG preview for display; the original stays for download/copy.

    A 1024px PNG is ~2 MB; over a tailnet relay to a phone that is
    seconds. The q92 JPEG preview is ~8x smaller and encodes in
    ~10 ms alongside the lossless original."""
    if _cross_site(request):
        return _forbidden()
    global _version
    image_id = request.match_info["image_id"]
    with _lock:
        if _expire_locked():
            _version += 1
        entry = next((e for e in _buffer if e["id"] == image_id), None)
    if entry is None:
        return web.Response(status=404, text="no preview", headers=_NO_STORE)
    # JPEG originals have no separate preview; serve the original.
    return web.Response(
        body=entry.get("preview") or entry["data"],
        content_type="image/jpeg",
        headers=_NO_STORE,
    )


def _post_rejected(request):
    # Custom header: a cross-site form/fetch cannot set it without a
    # CORS preflight, which this server never approves.
    return _cross_site(request) or request.headers.get("X-Display-Only") != "1"


@routes.post("/display_only/clear")
async def display_only_clear(request):
    if _post_rejected(request):
        return _forbidden()
    global _total_bytes, _epoch, _version
    with _lock:
        _buffer.clear()
        _total_bytes = 0
        _epoch += 1
        _version += 1
        payload = {"ok": True, "boot_id": BOOT_ID, "epoch": _epoch,
                   "version": _version}
    return web.json_response(payload, headers=_NO_STORE)


@routes.post("/display_only/remove/{image_id}")
async def display_only_remove(request):
    if _post_rejected(request):
        return _forbidden()
    global _total_bytes, _version
    image_id = request.match_info["image_id"]
    with _lock:
        if _expire_locked():
            _version += 1
        kept = [e for e in _buffer if e["id"] != image_id]
        removed = len(kept) != len(_buffer)
        if removed:
            _buffer.clear()
            _buffer.extend(kept)
            _total_bytes = sum(_entry_bytes(e) for e in kept)
            _version += 1
        payload = {"ok": removed, "boot_id": BOOT_ID, "epoch": _epoch,
                   "version": _version}
    return web.json_response(payload, headers=_NO_STORE)


# --- encoding ---------------------------------------------------------------


def _encode_tensor(image, fmt, quality):
    """Convert+encode one tensor; None (logged) on any failure.

    One bad frame must not lose the rest of the batch or error the
    prompt; the gallery simply never sees that frame."""
    try:
        return _encode(image.cpu().numpy(), fmt, quality)
    except Exception as exc:
        print(f"[display-only] encode failed: {type(exc).__name__}")
        return None


def _encode(arr, fmt, quality):
    """Float HWC array -> (original bytes, jpeg preview, width, height)."""
    if arr.ndim == 2:
        arr = arr[:, :, None]
    channels = arr.shape[2]
    if channels <= 2:  # gray, or gray+alpha (alpha dropped)
        arr = arr[:, :, :1]
        mode = "L"
    elif channels == 3:
        mode = "RGB"
    else:  # 4, or more (extra channels dropped)
        arr = arr[:, :, :4]
        mode = "RGBA"
    # One scaled copy, cleaned in place: NaN -> 0, +-inf -> rails,
    # round-to-nearest instead of truncating toward black.
    scaled = np.multiply(arr, 255.0, dtype=np.float32)
    np.nan_to_num(scaled, copy=False, nan=0.0, posinf=255.0, neginf=0.0)
    np.clip(scaled, 0.0, 255.0, out=scaled)
    np.rint(scaled, out=scaled)
    pixels = scaled.astype(np.uint8)
    if mode == "L":
        pixels = pixels[:, :, 0]
    img = Image.fromarray(pixels, mode=mode)

    def encode_original():
        buf = io.BytesIO()
        if fmt == "jpeg":
            if mode == "RGBA":
                out = Image.new("RGB", img.size, (255, 255, 255))
                out.paste(img, mask=img.split()[3])
            else:
                out = img
            out.save(buf, format="JPEG", quality=int(quality))
        elif fmt == "webp (lossless)":
            # method=0: PIL's WebP encoder is slow; effort buys little.
            img.save(buf, format="WEBP", lossless=True, quality=0, method=0)
        else:
            # Level 1: filtering dominates PNG encode, not deflate.
            img.save(buf, format="PNG", compress_level=1)
        return buf.getvalue()

    def encode_preview():
        pimg = img.copy()
        if mode == "RGBA":
            bg = Image.new("RGB", img.size, (255, 255, 255))
            bg.paste(img, mask=img.split()[3])
            pimg = bg
        elif mode == "L":
            pimg = img.convert("RGB")
        if max(pimg.size) > 2048:
            pimg.thumbnail((2048, 2048))
        pbuf = io.BytesIO()
        pimg.save(pbuf, format="JPEG", quality=92)
        return pbuf.getvalue()

    if fmt == "jpeg":
        return encode_original(), None, img.width, img.height
    # PIL encoders release the GIL; run preview alongside original so
    # the ~10 ms JPEG does not serialize after the ~200 ms PNG.
    preview_box = {}

    def run_preview():
        try:
            preview_box["data"] = encode_preview()
        except Exception:
            preview_box["data"] = None  # degrade, never lose the frame

    worker = threading.Thread(target=run_preview, name="display-only-preview")
    worker.start()
    data = encode_original()
    worker.join()
    return data, preview_box.get("data"), img.width, img.height


def _get_executor():
    global _executor
    with _executor_lock:
        if _executor is None:
            _executor = ThreadPoolExecutor(
                max_workers=min(4, os.cpu_count() or 2),
                thread_name_prefix="display-only-encode",
            )
    return _executor


class DisplayOnlyImage:
    @classmethod
    def INPUT_TYPES(s):
        return {
            "required": {
                "images": ("IMAGE",),
                "filename_prefix": ("STRING", {"default": "display"}),
            },
            "optional": {
                "format": (
                    list(_FORMATS),
                    {
                        "default": "png",
                        "tooltip": "png/webp are lossless; jpeg encodes "
                        "~30x faster and far smaller, at lossy quality.",
                    },
                ),
                "quality": (
                    "INT",
                    {
                        "default": 92,
                        "min": 1,
                        "max": 100,
                        "tooltip": "JPEG quality only.",
                    },
                ),
            },
            "hidden": {"unique_id": "UNIQUE_ID"},
        }

    RETURN_TYPES = ()
    FUNCTION = "send_images"
    OUTPUT_NODE = True
    CATEGORY = "image"
    DESCRIPTION = (
        "Display images in the browser gallery without saving them to disk. "
        "Images are held in server RAM (count/byte/TTL capped) and fetched "
        "by the tab; reloading or reconnecting recovers them until evicted, "
        "expired, or cleared."
    )
    SEARCH_ALIASES = ["display only", "no save", "ram gallery", "private output"]

    def send_images(
        self, images, filename_prefix="display", format="png", quality=92,
        unique_id=None,
    ):
        fmt = format if isinstance(format, str) and format in _FORMATS else "png"
        ext, content_type = _FORMATS[fmt]
        try:
            quality = max(1, min(100, int(quality)))
        except (TypeError, ValueError):
            quality = 92
        images = list(images)
        if len(images) > 1:
            # Convert+encode the batch in parallel (PIL/zlib release
            # the GIL); store and notify strictly in batch order.
            futures = [
                _get_executor().submit(_encode_tensor, image, fmt, quality)
                for image in images
            ]
            encoded = [future.result() for future in futures]
        elif images:
            encoded = [_encode_tensor(images[0], fmt, quality)]
        else:
            encoded = []
        ready = [item for item in encoded if item is not None]
        if not ready:
            return {}
        entries = _store_many(ready, filename_prefix, ext, content_type)
        server = PromptServer.instance
        for entry in entries:
            # Small JSON notification only, broadcast to every tab
            # (metadata only; same trust boundary as the list endpoint)
            # so cross-tab convergence is event-driven. The image
            # itself moves over HTTP, so a lost websocket frame costs
            # nothing -- galleries re-sync from /display_only/list.
            server.send_sync("display_only_image", _public(entry), sid=None)
        return {}

    @classmethod
    def IS_CHANGED(s, images, filename_prefix="display", format="png",
                   quality=92, unique_id=None):
        return time.time()


NODE_CLASS_MAPPINGS = {"DisplayOnlyImage": DisplayOnlyImage}
NODE_DISPLAY_NAME_MAPPINGS = {"DisplayOnlyImage": "Display Only Image (no save)"}
WEB_DIRECTORY = "./web"

print(
    f"[display-only] RAM gallery: max {MAX_IMAGES} images, "
    f"{MAX_BYTES // (1024 * 1024)} MiB"
    + (f", TTL {TTL_SECONDS}s" if TTL_SECONDS else "")
)
