# Design: race-free display-only gallery

Status: implemented. Stage 3 revisions supersede Stage 2 where they differ. This document records the
failure analysis and the state model that replaced ad-hoc array
mutation, so future changes preserve the invariants instead of
reintroducing the races.

## Symptoms that motivated this

1. Duplicate images in the gallery (two thumbnails of the same image).
2. Clicking Clear sometimes did not make images disappear: they came
   back, then vanished later on their own.

## Stage 1 — failure analysis of the previous implementation

Client state was a plain array mutated from four independent async
sources (websocket event handler, list sync/poll, clear, remove) with
`await` points between every check and every mutation. The races:

- **R1. Event vs sync double-add (duplicates).** The websocket handler
  and the list sync could both fetch the same new image concurrently.
  A post-fetch existence check was added as a patch, but correctness
  depended on every add path remembering to check; the array itself
  happily held duplicate ids, and render faithfully drew both.
- **R2. Clear vs in-flight sync (resurrection).** A sync that fetched
  the list before Clear, then fetched image bytes that completed
  before the clear POST reached the server, pushed those images into
  local state *after* Clear had wiped it. The next poll reconciled
  against the now-empty server and they vanished — exactly symptom 2.
- **R3. Clear/remove vs in-flight event fetch.** Same resurrection via
  the websocket handler's fetch completing after the wipe.
- **R4. Ignored mutation failure.** Clear/remove ignored the POST
  result. A failed POST (e.g. a stale tab whose JS predates the
  CSRF-header requirement, getting 403) wiped local state, then the
  next poll re-synced everything back from the server.
- **R5. Dropped syncs.** A sync requested while one was in flight
  returned immediately claiming success, so Refresh/reconnect/visible
  triggers could be silently lost and poll backoff reset on a sync
  that never ran. Convergence depended on a later poll happening.
- **R6. Order corruption.** Sync sorted local items by their index in
  the list response; an item added by the websocket handler during
  the sync was absent from that map, producing a `NaN` comparator and
  unspecified order.
- **R7. Partial batch visibility (server).** Batch images were stored
  and announced one at a time, so a list fetch mid-batch saw a prefix
  of the batch. Not a duplicate source, but state was never atomic.
- **R8. Inconsistent encode failure (server).** A batch frame that
  failed to encode was skipped with a log line; a single image that
  failed propagated and errored the whole prompt.
- **R9. Stale footer.** RAM-usage footer came from the last list
  response, so websocket-added images were not counted until a poll.

Non-bugs that look like duplicates: identical frames inside one batch
(two entries, different filename counters — distinguishable in the
gallery), and two Display Only nodes in one graph.

## Stage 2 — design

### Protocol additions (backward compatible)

- Every buffered entry carries a server-monotonic `seq` and the
  buffer `epoch` it was stored in.
- `GET /display_only/list` returns `{epoch, items: [{id, seq, ...}]}`.
- The websocket event payload is the same public entry, with `epoch`.
- `POST /display_only/clear` increments the server epoch and returns
  `{ok, epoch}`. Remove returns `{ok, epoch}` (epoch unchanged).
- Old clients ignore the new fields; new clients treat a missing
  epoch/seq as 0/insertion order, so mixed versions degrade to the
  previous behavior instead of breaking.

### Server state

- One lock; all buffer mutations under it.
- A batch is encoded (parallel, order-preserving), then stored in a
  single lock acquisition (`_store_many`): list fetches see all of a
  batch or none of it. Notifications are sent after the commit, in
  seq order.
- Encode failure skips that frame with a log line, single or batch.
- `quality` is clamped server-side; `format` is allowlisted.

### Client state model

- `itemsById`: a `Map<id, item>`. Duplicate ids are structurally
  impossible (R1), regardless of which path adds.
- Display order is derived by sorting on `seq` at render time; no
  stored order to corrupt (R6).
- `knownEpoch`: the newest buffer epoch the client has evidence of.
  - A list response or event with `epoch < knownEpoch` is stale
    (predates a clear) and is discarded (R2).
  - An event with `epoch > knownEpoch` means another tab cleared;
    local state is stale, so the client resyncs instead of adding.
  - Optimistic clear bumps `knownEpoch` locally before the POST, so
    pre-clear list responses already in flight are recognized as
    stale even before the clear response returns. If the POST fails,
    the bump and the tombstones (below) are rolled back and a resync
    reconciles (R4).
- `tombstones`: ids the user cleared/removed, remembered for the tab
  session (ids are UUIDs, never reused; the set is capped). Any
  async completion that tries to add a tombstoned id is discarded
  (R2, R3). Clear tombstones all known ids plus all ids with fetches
  in flight; remove tombstones its id.
- `pendingFetches`: `Map<id, AbortController>`. Clear/remove abort
  in-flight fetches for affected ids instead of letting them complete
  into the void.
- Sync coalescing: a sync requested during a sync sets a dirty flag
  and runs again immediately after; it is never dropped, and the
  poll's success/backoff decision reflects a sync that actually ran
  (R5).
- Commits are synchronous: every check-then-mutate sequence (add,
  delete, reconcile) runs without an `await` between check and
  mutation, so JavaScript's single thread makes each commit atomic.
  All `await`s happen in fetch code whose results are revalidated
  (tombstone + epoch) at commit time.
- Mutation failure is surfaced in the status line and reconciled by
  resync; the UI never silently pretends a failed clear worked (R4).
- Footer RAM usage is computed from local items, not the last list
  response (R9).
- Blob URLs are revoked exactly once, on the single code path that
  removes an item from `itemsById`; a fetched item that loses a race
  at commit time is revoked immediately.

### Invariants

- I1. No duplicate ids in client state, ever. (Map)
- I2. Once clear/remove is applied locally, no stale async completion
  can re-add a removed id. (Tombstones + epoch + abort)
- I3. A stale list response never overwrites newer state. (Epoch)
- I4. Client converges to server state after at most one extra sync;
  sync requests are coalesced, never dropped.
- I5. Display order is server `seq` order.
- I6. A batch is visible atomically server-side.
- I7. Failed mutations are reported and reconciled, never silent.
- I8. Render is a pure function of state; unchanged state does not
  touch the DOM (pre-existing change-only rendering, kept).

### Testing strategy

Deterministic race tests with controllable deferred fetches (no
timing luck): clear during sync image fetch, clear during event
fetch, remove during sync fetch, event+sync same id, stale-epoch list
after clear, failed clear POST rollback, sync coalescing, and
server-side batch atomicity/seq/epoch. Each test names the race (R#)
it pins down.

## Stage 3 — design review findings and revisions

An independent adversarial review found the core shape sound but the
epoch protocol incomplete. Revisions adopted (these supersede the
Stage 2 text where they differ):

- **Boot identity.** Epoch/seq/version are in-memory counters; a
  server restart would reset them and a tab would discard new images
  as "stale" forever. Every list/event/mutation response carries a
  `boot_id` (UUID per server start). On boot change the client drops
  and revokes all local items, clears tombstones, resets
  epoch/version baselines, and resyncs.
- **Protocol detection.** Epoch checks are enabled only after a list
  response actually contains `epoch`/`boot_id`. Against an old server
  the client runs tombstones-only (previous behavior) instead of
  discarding every response as epoch 0. Missing `seq` falls back to
  a client insertion counter as tiebreak.
- **Mutation version.** Epoch versions only clears; a stale list from
  the same epoch could delete a just-added image or resurrect a
  removed one. The server increments `version` on *every* buffer
  mutation (store batch, remove, clear, eviction, expiry) and returns
  it in list/events/mutation responses. Clients adopt
  `knownVersion = max(...)` and discard lists with a lower version.
  Reconcile additionally never deletes a local item whose `seq` is
  newer than every seq in the list (defense in depth).
- **No optimistic epoch bump.** The optimistic value collided with a
  concurrent tab's real epoch. Instead: clear's tombstone/purge scope
  is frozen at click time; the response adopts the real epoch and
  purges+tombstones any local item stored in an earlier epoch,
  keeping items stored at the response epoch (generated after the
  clear landed). Fetches started before the click are aborted and
  their ids tombstoned, so pre-clear completions cannot commit.
- **Scoped rollback.** Tombstones are tagged with the operation id;
  rollback removes only its own. Clear is serialized/coalesced while
  one is pending. Definite failure (HTTP error) rolls back;
  unknown outcome (network/timeout) keeps tombstones and lets the
  resync decide: if the authoritative list still contains the
  tombstoned ids at the pre-clear epoch, the clear did not apply and
  tombstones are lifted; if the epoch advanced, it applied.
- **Single-flight fetches.** `pendingFetches` maps id -> shared
  promise + AbortController, registered synchronously before any
  await, covering fetch and thumbnail phases, with an overall 15 s
  deadline and abort checks after every await. Event and sync
  fetching the same id share one fetch and one item object; commit
  is idempotent and revocation is gated on actual removal, so blob
  URLs are revoked exactly once.
- **Partial sync failure.** Image fetches settle independently
  (`allSettled`); successes commit, failures are retried by the next
  sync (absent from the map, no negative cache), and poll treats
  partial as a short retry, not full backoff. Clear-aborted fetches
  are silent discards, never sync failures.
- **Sync coalescing semantics.** `requestSync()` resolves with the
  result of the rerun it triggered, capped at 3 consecutive reruns
  before deferring to a near-term poll, so triggers cannot livelock
  the loop or starve poll scheduling.
- **Single poll loop.** Poll scheduling has one owner (generation
  token); opening the panel only requests a sync. (Missed race R10:
  panel-open scheduling could fork a second poll loop.)
- **Render purity and status.** Selection reconciliation happens in
  commit/reconcile paths, not render. Transient error status has
  priority over the footer until it expires; render signature
  includes `selectedId`. Footer bytes are local shown-items bytes,
  labeled as such.
- **Tombstone pruning by evidence.** Clear-tombstones become
  redundant after a successful sync at a newer epoch;
  remove-tombstones after a successful sync past the remove's
  version with no pending fetch. Hard cap 1024 FIFO, never evicting
  a tombstone younger than the fetch deadline or with a pending
  fetch.
- **Broadcast events.** Notifications go to all tabs (`sid=None`,
  metadata only — same trust boundary as the list endpoint), so
  cross-tab convergence is event-driven, not poll-bound. I4 is
  eventual convergence assuming syncs eventually succeed.
- **Documented semantics.** A batch still encoding when Clear lands
  is stored afterward and appears (it is a new image, not a
  resurrection). A batch larger than the caps notifies only
  survivors. Seq order is commit order, not generation order, under
  concurrent prompts. Clearing revokes blob URLs an opened
  full-size tab may be using.
