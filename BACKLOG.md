# Backlog

Prioritized follow-up work. P1 = next round, P2 = worthwhile,
P3 = exploratory. Privacy invariants from DESIGN.md apply to every
item: nothing to disk, no logging of image content or prompts.

## P1 — performance round

- [ ] Benchmark encode paths end-to-end on the target GPU machine
      (conversion copy, PNG level, JPEG/WebP) at 1K/2K/4K and batch
      sizes; tune thread-pool size and PNG `compress_level` from data.
- [ ] Client thumbnail cost: decoding a full 4K PNG on a phone just
      to make a 208px thumb is the gallery's biggest cost. Evaluate
      server-side thumbnails (RAM only, same buffer entry) vs
      `createImageBitmap` resize vs OffscreenCanvas worker; measure.
- [ ] Render diffing per thumbnail instead of full
      `replaceChildren` on any change; keep change-only signature.
- [ ] Poll payload: list response is small but unconditional; add
      `version` short-circuit (client sends known version, server
      replies 204/empty when unchanged) to cut idle traffic.
- [ ] Batch image fetch: one request for N missing images
      (multipart or length-prefixed) vs N parallel requests; measure
      on tailnet latency before adding protocol complexity.
- [ ] Avoid the extra float32 copy in conversion when the tensor is
      already CPU float32 contiguous; verify no mutation of caller
      tensor.

## P1 — code cleanup / quality

- [ ] CI on GitHub: run `tests/test_node.py` and
      `tests/test_gallery.mjs` on every push/PR.
- [ ] Type checking: JSDoc + `tsc --checkJs` for the gallery,
      `mypy`-clean annotations for the node; lint/format both.
- [ ] Split gallery JS into modules (state, transport, render, UI)
      only if it stays a single served file or ComfyUI serves the
      directory reliably; otherwise keep one file with section
      discipline.
- [ ] Fuzz/property tests for the client state machine: random
      interleavings of event/sync/clear/remove/failure against a
      fake server, asserting DESIGN.md invariants I1–I8.
- [ ] Server tests for caps interaction: batch larger than count and
      byte caps, TTL sweeper version bumps, eviction notification
      survivors only.

## P2 — edge cases not yet handled

- [ ] Cross-tab mutation events: broadcast clear/remove so other
      tabs update instantly instead of at next poll/event.
- [ ] Eviction/TTL visibility: badge or status note when images
      expire or are evicted, so disappearance is explained.
- [ ] Color management: ICC profile handling for PNG/JPEG/WebP,
      16-bit and grayscale inputs, alpha-to-JPEG background choice
      (currently drops alpha; offer black/white/checkerboard).
- [ ] Huge single image vs byte cap: currently always kept; surface
      a status warning when one image exceeds the cap.
- [ ] Clipboard fallback when `ClipboardItem` is unavailable
      (download prompt instead of error), and copy-as-JPEG option.
- [x] Mobile layout + professional redesign (2026-12-19): Buffer
      bottom sheet, action dock, LIVE/PINNED pill, toast, two-tap
      clear, safe-area, landscape mode, 44px targets. Remaining:
      peek-compare hold, flick-to-discard, desktop dock variant,
      focus trap and screen-reader announcements for new images.
- [ ] Filename prefix collisions across nodes/tabs are fine
      (counter), but two servers sharing a download folder can
      collide; consider boot-short-id in names (privacy tradeoff).

## P2 — UI integration

- [ ] Native ComfyUI integration instead of floating button:
      sidebar tab / top-bar menu entry via the frontend extension
      API, respecting themes (light/dark) and UI scale.
- [ ] Settings panel integration: buffer caps, TTL, default format
      editable in ComfyUI settings instead of env vars (server
      endpoint with same-origin + CSRF protection).
- [ ] In-node preview: optional thumbnail inside the node itself.
- [ ] Compare view: A/B slider or side-by-side for two pinned
      images; zoom/pan on the large view.
- [ ] Metadata line per image: dimensions, format, bytes, age,
      node/prefix; sort/filter by prefix.
- [ ] Send-to-workflow: drag a gallery image into a Load Image node
      or copy as input without touching disk (blob URL / clipboard).
- [ ] Toast on new image when panel closed (respecting a setting),
      replacing/augmenting the button flash.

## P3 — exploratory

- [ ] Optional encrypted-at-rest is explicitly out of scope (RAM
      only is the point); document why in README if asked.
- [ ] WebSocket binary preview channel as an alternative transport;
      only if HTTP fetch latency measurably hurts.
- [ ] Registry/Manager listing polish: screenshots, categories,
      changelog automation from git tags.

- [x] 2026-12-19 perf/bug round: poll version short-circuit (dirty-flag gated), thumb DOM reuse + sequence-only replace, 112px aspect-correct thumbs, parallel preview encode with fallback, preview capped 2048px, JPEG byte double-count fixed, clear-arm survives thumb arrival, gesture overlay-bubbling + tap-distance fixes, deadline-abort retry classification, copy activation preservation, download status check, prefix control-char strip.
