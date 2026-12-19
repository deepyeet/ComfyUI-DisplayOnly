# ComfyUI Display Only

A ComfyUI output node that shows generated images in the browser
**without writing them to disk** — no `output/`, no `temp/`, no
embedded prompt/workflow metadata — and keeps recent full-size images
in a bounded server-side RAM buffer so they survive page reloads,
websocket drops, and backgrounded phone tabs.

## Why not the existing no-save preview nodes?

Several packs already ship a preview node that pushes a base64 image
over the websocket and writes nothing (e.g. IMGNR-Utils' Preview
Image (No Save), WtlNodes' RAM Preview Image). Those are one-shot:
reload the page, background the tab at the wrong moment, or drop the
socket, and the image is gone; some also downscale before sending.

This pack takes the other trade:

- The node encodes each finished image (PNG by default; JPEG and
  lossless WebP optional) and holds it in a server RAM ring buffer.
  The websocket event is only a small JSON hint; the gallery fetches
  images over HTTP from `/display_only/*` and re-syncs on load, on
  reconnect, when the panel opens, when the tab becomes visible, and
  on an adaptive poll (5 s with the panel open, 30 s closed,
  exponential backoff while the server is unreachable). A missed
  event costs at most one poll interval instead of the image.
- The **Buffer** review surface: a bottom-sheet panel (launcher is
  an icon tile with a count badge (never an image preview — it sits on the canvas where workflow screenshots would capture it)) showing one image
  large, a filmstrip of the buffer, and a thumb-zone action dock
  (discard / copy / pin / download). A LIVE/PINNED pill shows
  follow state and position (`3 / 12`); swipe or chevrons step,
  arrow keys work, Esc or swipe-down on the grabber closes.
  Clear-all is a two-tap arm in the top bar. Discard/clear also
  wipe the server buffer. Thumbnails are downscaled in the
  browser; downloads are the original encoded bytes, named
  `<prefix>_<YYYYMMDD-HHMMSS>_<counter>.<ext>`.
- Clear/discard confirm by toast once the server has
  actually emptied its RAM; failures roll back and resync instead of
  silently resurrecting. The client state model (tombstones,
  epoch/version/boot protocol, single-flight fetches) is specified
  in DESIGN.md and pinned by deterministic race tests.
- Clicking an older thumbnail pins it in the large view — polls and
  new generations will not yank you back to the newest image.
  Clicking the newest thumbnail resumes following new generations.
- Rendering is change-only: a poll that finds nothing new does not
  touch the DOM, reset scroll, or re-decode thumbnails. Missing
  images fetch in parallel and display in server order.

Nothing is written to disk by this pack, and a server restart empties
the buffer. Reloading the tab discards the tab's copies but re-syncs
from the buffer, so images are recoverable until evicted, expired,
or cleared.

## Install

Clone into `custom_nodes` and restart ComfyUI:

```sh
cd ComfyUI/custom_nodes
git clone https://github.com/deepyeet/ComfyUI-DisplayOnly comfyui-display-only
```

No dependencies beyond what ComfyUI already ships (numpy, Pillow,
aiohttp). Then end a workflow with **Display Only Image (no save)**
instead of Save Image / Preview Image.

Node inputs: `filename_prefix` names downloads; optional `format`
(`png` default, `jpeg`, `webp (lossless)`) and `quality` (JPEG only,
default 92). PNG encode is the slow path — measured on a 2048×2048
photo-like image, PNG ≈ 0.71 s / 9.3 MB vs JPEG q92 ≈ 0.02 s /
1.2 MB vs lossless WebP ≈ 0.47 s / 9.3 MB (indicative, CPU-dependent).
Batches encode in parallel across up to 4 threads, stored and
announced strictly in batch order; one bad frame does not lose the
rest. Pixel conversion rounds to nearest and clamps NaN/±inf instead
of producing garbage.

## Configuration

Environment variables, read once at ComfyUI startup:

| Variable | Default | Meaning |
| --- | --- | --- |
| `COMFY_DISPLAY_ONLY_MAX_IMAGES` | `20` | Count cap; oldest evicted |
| `COMFY_DISPLAY_ONLY_MAX_BYTES` | `268435456` (256 MiB) | Total encoded-bytes cap; oldest evicted |
| `COMFY_DISPLAY_ONLY_TTL_SECONDS` | `0` (off) | Auto-expire images older than this; a sweeper thread wipes them even if no tab is polling, and tabs drop their copies on next sync |

The newest image is always kept, even if it alone exceeds the byte
cap, so a single huge render is never silently dropped. The gallery
footer shows current buffer count and RAM usage.

## HTTP endpoints

| Endpoint | Effect |
| --- | --- |
| `GET /display_only/list` | JSON metadata + buffer caps/usage |
| `GET /display_only/image/<id>` | Image bytes (`Cache-Control: no-store`) |
| `POST /display_only/remove/<id>` | Drop one image from the buffer |
| `POST /display_only/clear` | Empty the buffer |

## Security / privacy notes

- This pack adds **no authentication**. Anyone who can reach the
  ComfyUI HTTP API can list and fetch the buffer — the same access
  that lets them queue workflows. Keep ComfyUI behind access control
  you trust (localhost, VPN/tailnet, authenticated reverse proxy);
  do not expose it to the open internet.
- What the endpoints do enforce is same-origin: cross-site browser
  requests are rejected (`Origin` host mismatch or
  `Sec-Fetch-Site: cross-site`/`same-site`), and state-changing
  POSTs additionally require an `X-Display-Only: 1` header that a
  cross-site form/fetch cannot set without a CORS preflight this
  server never approves. So a random website open in your browser
  cannot read or wipe the buffer, even though ComfyUI itself is
  unauthenticated.
  Responses carry `no-store`, `nosniff`, and `no-referrer`.
- Image ids are unguessable UUIDs; filenames are sanitized and
  length-capped. The node logs only its buffer config and encode
  failure types — no filenames, prompts, or image data.
- The node alone does not make a whole install disk-silent. Core
  prompt history, the assets database, Load Image uploads in
  `input/`, saved workflows, browser storage, and other save/preview
  nodes (core Preview Image writes to `temp/`) all have their own
  footprints. For a stricter posture, pair this node with
  `--disable-metadata --disable-assets`, turn off workflow
  persist/autosave in settings, and audit the rest of your graph for
  enabled save/preview nodes.

### Verifying "display only" yourself

Checked on a live install (2026-12-19) after a day of generation:

- **Code**: the pack contains no file writes at all. Encoders save
  only into `io.BytesIO`; the buffer is a dict in process memory.
  Grep `__init__.py` for `open(`, `Path(`, `tempfile`, `shutil` —
  none. The only files the pack creates on disk are Python's
  `__pycache__` bytecode of its own source.
- **`output/`, `temp/`, `input/`**: empty. Nothing generated lands
  there, because no save/preview node runs.
- **History/queue**: `/history` returns `{}` with prompt history
  disabled; the queue holds prompts only while running/pending.
- **Logs**: the node logs only buffer config and encode-failure
  types. If you also discard ComfyUI's stdout/stderr (or run with
  `--disable-metadata`), no prompt text reaches a log file; there
  is no log file in the portable tree by default.
- **OS temp**: no image files appear in the Windows temp directory
  from generation.

Honest caveats — outside this pack's control:

- **Saved workflows** (`user/default/workflows/*.json`) contain
  whatever prompt text was in the graph when *you* saved them.
  The node neither writes nor reads them.
- **Browser storage**: the ComfyUI frontend autosaves the open
  workflow (including prompt text) in the browser's local storage
  on the viewing device. Image responses carry `no-store`, but
  the decoded image necessarily exists in the tab's memory.
- **RAM is not magic**: Windows pagefile/hibernation can page
  process memory (including the buffer) to disk under memory
  pressure or hibernate. Clear the buffer or restart ComfyUI
  before hibernating if that matters to you; a restart empties it.
- **Download/Copy** in the Buffer UI write to the viewing device,
  by explicit user action only.

## Tests

```sh
python3 tests/test_node.py    # caps, TTL, formats, endpoint security (stubbed ComfyUI)
node tests/test_gallery.mjs   # pin/follow, prev/next, no-churn render, CSRF headers (stubbed DOM)
node tests/test_races.mjs     # deterministic clear/remove/event/sync interleavings (fake server)
```

## License

MIT
