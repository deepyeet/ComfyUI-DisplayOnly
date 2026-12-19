"""Node-side tests with ComfyUI's server module and aiohttp stubbed.

Run: python3 tests/test_node.py
"""

import asyncio
import importlib.util
import io
import json
import pathlib
import re
import sys
import time
import types

import numpy as np
from PIL import Image

# --- stub aiohttp.web -------------------------------------------------------
aiohttp = types.ModuleType("aiohttp")
web = types.ModuleType("aiohttp.web")


class FakeResponse:
    def __init__(self, body=None, status=200, text=None, content_type=None, headers=None):
        self.body = body
        self.status = status
        self.text = text
        self.content_type = content_type
        self.headers = headers or {}


def json_response(data, headers=None):
    return FakeResponse(
        body=json.dumps(data).encode(), content_type="application/json",
        headers=headers,
    )


web.Response = FakeResponse
web.json_response = json_response
aiohttp.web = web
sys.modules["aiohttp"] = aiohttp
sys.modules["aiohttp.web"] = web

# --- stub ComfyUI's server.PromptServer ------------------------------------
routes = {}


class FakeRoutes:
    def get(self, path):
        return lambda fn: routes.setdefault(("GET", path), fn)

    def post(self, path):
        return lambda fn: routes.setdefault(("POST", path), fn)


sent = []


class FakePromptServer:
    instance = types.SimpleNamespace(
        routes=FakeRoutes(),
        client_id="test-client",
        send_sync=lambda event, data, sid=None: sent.append((event, data, sid)),
    )


server = types.ModuleType("server")
server.PromptServer = FakePromptServer
sys.modules["server"] = server

# --- load the pack ----------------------------------------------------------
root = pathlib.Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("display_only", root / "__init__.py")
pack = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pack)

fails = []


def check(label, cond):
    print(("PASS " if cond else "FAIL ") + label)
    if not cond:
        fails.append(label)


class FakeTensor:
    def __init__(self, arr):
        self._arr = arr

    def cpu(self):
        return self

    def numpy(self):
        return self._arr


def solid(h=4, w=6, channels=3, value=0.5):
    return FakeTensor(np.full((h, w, channels), value, dtype=np.float32))


def reset():
    pack._buffer.clear()
    pack._total_bytes = 0
    pack._counter = 0
    sent.clear()


class Req:
    def __init__(self, headers=None, query=None, **match_info):
        self.headers = headers or {}
        self.query = query or {}
        self.match_info = match_info


POST_OK = {"X-Display-Only": "1"}

check("node registered", pack.NODE_CLASS_MAPPINGS["DisplayOnlyImage"] is pack.DisplayOnlyImage)
check("web directory exported", pack.WEB_DIRECTORY == "./web")
check(
    "routes registered",
    set(routes)
    == {
        ("GET", "/display_only/list"),
        ("GET", "/display_only/image/{image_id}"),
        ("GET", "/display_only/preview/{image_id}"),
        ("POST", "/display_only/clear"),
        ("POST", "/display_only/remove/{image_id}"),
    },
)

node = pack.DisplayOnlyImage()
reset()
node.send_images([solid(), solid(channels=4), solid(channels=1)], filename_prefix="a/b:c")
check("batch stored in order", len(pack._buffer) == 3 and len(sent) == 3)
check("websocket hints carry no image bytes", all("data" not in d for _, d, _ in sent))
check("jpeg preview stored alongside original",
      all(e["preview"][:2] == b"\xff\xd8" for e in pack._buffer))
first = pack._buffer[0]
check(
    "filename sanitized, timestamped, counted",
    re.fullmatch(r"a_b_c_\d{8}-\d{6}_00001\.png", first["filename"]) is not None,
)
check(
    "PNG magic, no text chunks",
    first["data"][:8] == b"\x89PNG\r\n\x1a\n"
    and b"tEXt" not in first["data"]
    and b"iTXt" not in first["data"],
)
check("dimensions recorded", (first["width"], first["height"]) == (6, 4))
px = Image.open(io.BytesIO(first["data"])).getpixel((0, 0))
check("0.5 rounds to 128, not truncated 127", px == (128, 128, 128))

# NaN / inf / out-of-range must not produce garbage or crash.
reset()
weird = np.array([[[np.nan, np.inf, -np.inf], [2.0, -1.0, 0.25]]], dtype=np.float32)
node.send_images([FakeTensor(weird)])
px = list(Image.open(io.BytesIO(pack._buffer[0]["data"])).getdata())
check("nan/inf/range clamped", px == [(0, 255, 0), (255, 0, 64)])

# Formats.
reset()
node.send_images([solid(channels=4)], format="jpeg", quality=90)
check(
    "jpeg drops alpha, jpg ext",
    pack._buffer[0]["filename"].endswith(".jpg")
    and pack._buffer[0]["content_type"] == "image/jpeg"
    and Image.open(io.BytesIO(pack._buffer[0]["data"])).mode == "RGB",
)
node.send_images([solid(channels=4)], format="webp (lossless)")
check(
    "webp lossless keeps alpha",
    pack._buffer[1]["filename"].endswith(".webp")
    and Image.open(io.BytesIO(pack._buffer[1]["data"])).mode == "RGBA",
)
node.send_images([solid()], format="bogus")
check("unknown format falls back to png", pack._buffer[2]["filename"].endswith(".png"))

# Endpoints + same-origin / CSRF enforcement.
listing = json.loads(asyncio.run(routes[("GET", "/display_only/list")](Req())).body)
check("list endpoint", [i["id"] for i in listing["items"]] == [e["id"] for e in pack._buffer])
check("list reports caps", listing["max_images"] == pack.MAX_IMAGES and listing["bytes_total"] == pack._total_bytes)
img = asyncio.run(routes[("GET", "/display_only/image/{image_id}")](Req(image_id=pack._buffer[0]["id"])))
check(
    "image endpoint no-store/nosniff",
    img.headers.get("Cache-Control") == "no-store"
    and img.headers.get("X-Content-Type-Options") == "nosniff",
)
missing = asyncio.run(routes[("GET", "/display_only/image/{image_id}")](Req(image_id="nope")))
check("unknown id 404s", missing.status == 404)
cross = asyncio.run(
    routes[("GET", "/display_only/list")](
        Req(headers={"Origin": "https://evil.example", "Host": "comfy.local:8188"})
    )
)
check("cross-origin GET rejected", cross.status == 403)
cross2 = asyncio.run(
    routes[("GET", "/display_only/list")](
        Req(headers={"Sec-Fetch-Site": "cross-site", "Host": "comfy.local:8188"})
    )
)
check("cross-site fetch metadata rejected", cross2.status == 403)
same = asyncio.run(
    routes[("GET", "/display_only/list")](
        Req(headers={"Origin": "http://comfy.local:8188", "Host": "comfy.local:8188",
                     "Sec-Fetch-Site": "same-origin"})
    )
)
check("same-origin GET allowed", same.status == 200)
unchanged = asyncio.run(
    pack.display_only_list(
        Req(query={"boot_id": pack.BOOT_ID, "version": str(pack._version)})
    )
)
check("poll short-circuit unchanged", unchanged.status == 200
      and b"unchanged" in unchanged.body)
nohdr = asyncio.run(routes[("POST", "/display_only/clear")](Req()))
check("POST without custom header rejected (CSRF)", nohdr.status == 403 and len(pack._buffer) == 3)
# Behind a reverse proxy (Tailscale Serve): Origin host is the public
# name, Host is the backend; Sec-Fetch-Site same-origin must win.
proxied = asyncio.run(
    pack.display_only_list(
        Req(headers={"Origin": "https://juju.example.ts.net:8443",
                     "Host": "172.19.32.1:8188",
                     "Sec-Fetch-Site": "same-origin"})
    )
)
check("proxied same-origin GET allowed", proxied.status == 200)
proxied_clear = asyncio.run(
    pack.display_only_clear(
        Req(headers={"Origin": "https://juju.example.ts.net:8443",
                     "Host": "172.19.32.1:8188",
                     "Sec-Fetch-Site": "same-origin",
                     "X-Display-Only": "1"})
    )
)
check("proxied same-origin clear allowed", proxied_clear.status == 200)

# Count cap.
reset()
for _ in range(pack.MAX_IMAGES + 5):
    node.send_images([solid()], filename_prefix="fill")
check("count cap evicts oldest", len(pack._buffer) == pack.MAX_IMAGES)

# Byte cap: shrink it, newest always kept even if it alone exceeds.
reset()
saved_cap = pack.MAX_BYTES
pack.MAX_BYTES = 10
node.send_images([solid(64, 64)], filename_prefix="big")
node.send_images([solid(64, 64)], filename_prefix="big")
check("byte cap keeps only newest", len(pack._buffer) == 1 and pack._total_bytes == pack._entry_bytes(pack._buffer[0]))
pack.MAX_BYTES = saved_cap

# TTL expiry (lazy path).
reset()
node.send_images([solid()], filename_prefix="old")
pack._buffer[0]["time"] = time.time() - 3600
pack.TTL_SECONDS = 60
listing = json.loads(asyncio.run(routes[("GET", "/display_only/list")](Req())).body)
check("expired image dropped from list + buffer", listing["items"] == [] and len(pack._buffer) == 0 and pack._total_bytes == 0)
pack.TTL_SECONDS = 0

# Remove / clear with the header.
reset()
node.send_images([solid(), solid()])
victim = pack._buffer[0]["id"]
asyncio.run(routes[("POST", "/display_only/remove/{image_id}")](Req(headers=POST_OK, image_id=victim)))
check("remove drops one, byte total updated", len(pack._buffer) == 1 and pack._total_bytes == pack._entry_bytes(pack._buffer[0]))
asyncio.run(routes[("POST", "/display_only/clear")](Req(headers=POST_OK)))
check("clear empties + zeroes bytes", len(pack._buffer) == 0 and pack._total_bytes == 0)

# Protocol: seq/epoch/version/boot_id (DESIGN.md).
reset()
node.send_images([solid(), solid(), solid()])
seqs = [e["seq"] for e in pack._buffer]
check("seq monotonic in commit order", seqs == sorted(seqs) and len(set(seqs)) == 3)
check("events broadcast to all tabs (sid None)", all(sid is None for _, _, sid in sent))
check("events carry seq/epoch/boot/version",
      all({"seq", "epoch", "boot_id", "version"} <= set(d) for _, d, _ in sent))
listing = json.loads(asyncio.run(routes[("GET", "/display_only/list")](Req())).body)
check("list carries boot/epoch/version",
      listing["boot_id"] == pack.BOOT_ID and listing["epoch"] == pack._epoch
      and listing["version"] == pack._version)
epoch_before, version_before = pack._epoch, pack._version
resp = json.loads(asyncio.run(routes[("POST", "/display_only/clear")](Req(headers=POST_OK))).body)
check("clear bumps epoch+version and reports them",
      resp["epoch"] == epoch_before + 1 and resp["version"] == version_before + 1
      and resp["boot_id"] == pack.BOOT_ID)
node.send_images([solid()])
check("post-clear entry stored at new epoch", pack._buffer[0]["epoch"] == epoch_before + 1)
version_before = pack._version
resp = json.loads(asyncio.run(routes[("POST", "/display_only/remove/{image_id}")](
    Req(headers=POST_OK, image_id=pack._buffer[0]["id"]))).body)
check("remove bumps version, not epoch",
      resp["version"] == version_before + 1 and resp["epoch"] == epoch_before + 1)

# Batch larger than count cap: only survivors are notified.
reset()
pack.MAX_IMAGES = 2
node.send_images([solid(), solid(), solid(), solid()])
check("oversized batch notifies survivors only",
      len(pack._buffer) == 2 and len(sent) == 2
      and [d["id"] for _, d, _ in sent] == [e["id"] for e in pack._buffer])
pack.MAX_IMAGES = 20

# Single-image encode failure skips instead of erroring the prompt.
reset()
class BadTensor:
    def cpu(self): return self
    def numpy(self): raise RuntimeError("boom")
check("single encode failure skipped", node.send_images([BadTensor()]) == {} and len(pack._buffer) == 0)


print("ALL PASS" if not fails else f"{len(fails)} FAILURES")
sys.exit(1 if fails else 0)
