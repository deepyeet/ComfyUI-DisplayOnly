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
wipe the buffer (CSRF / DNS-rebinding style attacks). Responses are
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
_buffer = deque()  # dicts: id, filename, data, content_type, width, height, time
_total_bytes = 0
_counter = 0
_executor = None
_executor_lock = threading.Lock()

_FORMATS = {
    "png": ("png", "image/png"),
    "jpeg": ("jpg", "image/jpeg"),
    "webp (lossless)": ("webp", "image/webp"),
}


def _safe_prefix(prefix):
    prefix = re.sub(r'[\\/:*?"<>|]+', "_", str(prefix or "display")).strip()
    return (prefix or "display")[:64]


def _expire_locked(now=None):
    """Drop entries older than the TTL. Caller holds _lock."""
    global _total_bytes
    if not TTL_SECONDS:
        return
    cutoff = (now or time.time()) - TTL_SECONDS
    while _buffer and _buffer[0]["time"] < cutoff:
        _total_bytes -= len(_buffer.popleft()["data"])


def _store(data, prefix, ext, content_type, width, height):
    global _counter, _total_bytes
    with _lock:
        _expire_locked()
        _counter += 1
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
        entry = {
            "id": uuid.uuid4().hex,
            "filename": f"{_safe_prefix(prefix)}_{stamp}_{_counter:05d}.{ext}",
            "data": data,
            "content_type": content_type,
            "width": width,
            "height": height,
            "time": time.time(),
        }
        _buffer.append(entry)
        _total_bytes += len(data)
        # Evict oldest until both caps hold; always keep the newest.
        while len(_buffer) > 1 and (
            len(_buffer) > MAX_IMAGES or _total_bytes > MAX_BYTES
        ):
            _total_bytes -= len(_buffer.popleft()["data"])
    return entry


def _public(entry):
    return {
        "id": entry["id"],
        "filename": entry["filename"],
        "content_type": entry["content_type"],
        "width": entry["width"],
        "height": entry["height"],
        "bytes": len(entry["data"]),
        "time": entry["time"],
    }


def _sweeper():
    while True:
        time.sleep(min(30, max(1, TTL_SECONDS)))
        with _lock:
            _expire_locked()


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
    if site and site not in ("same-origin", "none"):
        return True
    origin = request.headers.get("Origin")
    if origin:
        host = request.headers.get("Host", "")
        if urlsplit(origin).netloc != host:
            return True
    return False


def _forbidden():
    return web.Response(status=403, text="cross-site request rejected", headers=_NO_STORE)


@routes.get("/display_only/list")
async def display_only_list(request):
    if _cross_site(request):
        return _forbidden()
    with _lock:
        _expire_locked()
        payload = {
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
    image_id = request.match_info["image_id"]
    with _lock:
        _expire_locked()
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


def _post_rejected(request):
    # Custom header: a cross-site form/fetch cannot set it without a
    # CORS preflight, which this server never approves.
    return _cross_site(request) or request.headers.get("X-Display-Only") != "1"


@routes.post("/display_only/clear")
async def display_only_clear(request):
    if _post_rejected(request):
        return _forbidden()
    global _total_bytes
    with _lock:
        _buffer.clear()
        _total_bytes = 0
    return web.json_response({"ok": True}, headers=_NO_STORE)


@routes.post("/display_only/remove/{image_id}")
async def display_only_remove(request):
    if _post_rejected(request):
        return _forbidden()
    global _total_bytes
    image_id = request.match_info["image_id"]
    with _lock:
        kept = [e for e in _buffer if e["id"] != image_id]
        removed = len(kept) != len(_buffer)
        if removed:
            _buffer.clear()
            _buffer.extend(kept)
            _total_bytes = sum(len(e["data"]) for e in kept)
    return web.json_response({"ok": removed}, headers=_NO_STORE)


# --- encoding ---------------------------------------------------------------


def _encode(arr, fmt, quality):
    """Float HWC array in [0, 1] -> (encoded bytes, width, height)."""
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
    buf = io.BytesIO()
    if fmt == "jpeg":
        if mode == "RGBA":
            img = img.convert("RGB")  # JPEG has no alpha; drop it
        img.save(buf, format="JPEG", quality=int(quality))
    elif fmt == "webp (lossless)":
        # method=0: PIL's WebP encoder is slow; effort buys little size.
        img.save(buf, format="WEBP", lossless=True, quality=0, method=0)
    else:
        # Level 1 measured as fast as it gets before stored blocks:
        # filtering dominates PNG encode time, not deflate level.
        img.save(buf, format="PNG", compress_level=1)
    return buf.getvalue(), img.width, img.height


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
        fmt = format if format in _FORMATS else "png"
        ext, content_type = _FORMATS[fmt]
        arrays = [image.cpu().numpy() for image in images]
        if len(arrays) > 1:
            # Encode the batch in parallel (PIL/zlib release the GIL),
            # store and notify strictly in batch order.
            futures = [
                _get_executor().submit(_encode, arr, fmt, quality)
                for arr in arrays
            ]
            encoded = []
            for future in futures:
                try:
                    encoded.append(future.result())
                except Exception as exc:  # one bad frame must not lose the rest
                    print(f"[display-only] encode failed: {type(exc).__name__}")
                    encoded.append(None)
        else:
            encoded = [_encode(arrays[0], fmt, quality)] if arrays else []
        server = PromptServer.instance
        for item in encoded:
            if item is None:
                continue
            data, width, height = item
            entry = _store(data, filename_prefix, ext, content_type, width, height)
            # Small JSON notification only; the image itself moves over
            # HTTP so a lost websocket frame costs nothing -- the gallery
            # re-syncs from /display_only/list on reconnect and on open.
            server.send_sync("display_only_image", _public(entry), sid=server.client_id)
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
