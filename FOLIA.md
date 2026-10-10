# Folia Support

This fork adds Folia support to FastAsyncWorldEdit. It carries no third-party scheduler
library: everything goes through an in-plugin scheduler under
`com.github.ssquadteam.fawe.scheduler` in the `worldedit-bukkit` module.

## Why an in-plugin scheduler

The fork previously shaded [FoliaLib](https://github.com/TechnicallyCoded/FoliaLib). That
meant an extra maven repository, an extra shade/relocate rule, and a dependency whose bugs
were not fixable on this fork's timeline - all for a handful of methods. The in-plugin
scheduler exposes only what FAWE actually uses, and it is one place to fix when Folia's API
moves.

## Layout

| Type | Role |
| --- | --- |
| `FaweScheduler` | Static entry point. Detects Folia once, builds the right implementation on enable, cancels everything on disable. |
| `PlatformScheduler` | The scheduler contract, grouped by *what a task touches*. |
| `SchedulerTask` | Platform-independent cancellable task handle. |
| `BukkitPlatformScheduler` | Bukkit / Spigot / non-regionised Paper. Everything maps onto the main thread. |
| `FoliaScheduler` | Folia's region, entity, global, and async schedulers. |
| `FoliaSchedulerFactory` | The only reference to `FoliaScheduler`, so Spigot never loads a class that links against Folia-only API. |
| `RegionSync` | The blocking "give me this value from the right thread" helper, plus fire-and-forget `dispatch`. |

## Ownership rules

Folia has no single main thread. A task's owner is decided by what it *touches*, not by
where it was started.

- **Location owned** - blocks, chunks, world state at a point: `runAtLocation`,
  `runAtLocationTimer`, `supplyAtLocation`, or `RegionSync.supply` / `RegionSync.dispatch`.
- **Entity owned** - state belonging to one entity, following it across regions and worlds:
  `runAtEntity`, `supplyAtEntity`, `RegionSync.supplyAtEntity`.
- **Global** - server-wide state and plugin lifecycle: `runNextTick`, `runLater`, `runTimer`.
- **No server state** - blocking IO, compression, CPU work: `runAsync`, `runLaterAsync`,
  `runTimerAsync`. Hop back to the correct owner before touching anything.

`runAtLocation` and `runAtEntity` run the task inline when the calling thread already owns
the target. That is deliberate: without it, a caller that blocks on the result would be
waiting on its own region thread.

## What the fork changes

Detection is capability based - the presence of any of several regionised marker classes -
and cached once in `FaweScheduler`. More than one marker is checked so that Folia's forks,
such as Canvas, are recognised too: they inherit the regionised internals but are free to
move any single class, and a check hinging on one name would silently treat such a server as
ordinary, putting FAWE back on the wrong thread. `Fawe.setFoliaServer` mirrors the result
into `worldedit-core`, which has no Bukkit classes of its own.

**Core (`worldedit-core`)**

- `Fawe` - carries the `isFoliaServer` flag.
- `QueueHandler` - the "not main thread" assertion is skipped on Folia, and sync tasks are
  always queued for the tick loop rather than run inline, because the thread FAWE captured at
  startup owns no particular region.
- `TaskManager` - `sync` and `syncWhenFree` run on the calling thread on Folia. The tick loop
  draining the sync queue runs on the global region thread, so a caller already there would
  otherwise block waiting for itself. Call sites needing a specific owner schedule against
  that owner directly instead.
- `PlatformManager` - tool actions stay on the region thread that fired the interaction event
  rather than being pushed onto an async task.

**Fork fixes that are not Folia specific** (found while testing on Windows / Lecithin, also marked
`//FAWE-Folia`)

- `HistoryExtent` - bulk `setBlocks` / `replaceBlocks` go through its own `setBlock`. They used to
  be handed straight to the wrapped extent, so with a limit of `fast-placement: false` (the
  world-native-access path) `//set` and `//replace` recorded no history and `//undo` did nothing.
- `DiskOptimizedClipboard` - the NBT footer read on load is unmapped afterwards; on Windows the
  leftover mapping made the next `//copy` after a rejoin fail with "user-mapped section open".
- `BaseEntity` - reads the entity type from `id` as well as `Id`, so a restored disk clipboard
  with entities no longer throws.
- `UpdateNotification` - the upstream update check is skipped; it would recommend replacing this
  build with an upstream release that lacks the Folia changes.
- `BukkitCommandInspector` - help topics fall back to the JVM locale when WorldEdit failed to
  enable, instead of crashing the server's tick.

**Platform (`worldedit-bukkit`)**

- `WorldEditPlugin` - initialises the scheduler before FAWE starts, cancels through it on
  disable.
- `BukkitTaskManager` - reimplemented over `PlatformScheduler`. It now keeps a real task-id
  registry, so `cancel(int)` works on both platforms.
- `AbstractBukkitGetBlocks` - the single place all adapters funnel their chunk sync work
  through. On Folia the whole chain runs on the region owning that chunk, which is why the
  version adapters need almost no Folia code of their own.
- `BukkitWorld`, `BukkitEntity`, `BukkitEntityProperties`, `BukkitPlayer`,
  `BukkitPlayerBlockBag`, `BukkitBlockCommandSender`, `BukkitServerInterface`, `FaweAdapter`,
  `IBukkitAdapter`, `Regenerator` - each routes its server-state access to the correct owner.
- `ChunkListener` and `RenderListener` - see the behaviour differences below.

**Version adapters**

- `PaperweightFaweWorldNativeAccess` - block writes go to the region owning each chunk. This
  one is easy to miss: the writes sit behind `TaskManager#sync`, which runs *inline* on
  Folia, so the unpatched path mutates the world straight from a FAWE worker thread. The
  writes are grouped per chunk and each chunk is repainted from the same region task, after
  its writes; sending the repaint separately raced the region and could leave the client on
  the old blocks.

- `PaperweightFaweAdapter` - feature, structure, and tree generation run on the target
  block's region. Folia moves Paper's block-capture state (`captureBlockStates`,
  `captureTreeGeneration`, `capturedBlockStates`) off `ServerLevel` into the per-region
  `RegionizedWorldData`; the adapters reach it through `FoliaBlockCapture` (reflection, as
  the Paper dev bundle has no `getCurrentWorldData`). The direct field access threw
  `NoSuchFieldError` on Lecithin for `//generate`, `//tree` and structure placement.
- `PaperweightGetBlocks` - beacon block entity removal runs on the beacon's region; supplies
  the Bukkit world for the shared chunk routing above. `tile(x, y, z)` reads the chunk's
  committed `blockEntities` map directly instead of `LevelChunk#getBlockEntity(BlockPos)`,
  whose first step dereferences `level.getCurrentWorldData()` - null on any thread that owns
  no region, which is every thread this read is reached from (the queue and relight workers).
- `PaperweightPlatformAdapter` - chunk tickets and the fallback chunk load in `ensureLoaded`
  run on the chunk's region instead of the server tick executor. `sendChunk` is the exception:
  it builds and sends the post-edit chunk packet inline on the calling worker thread (see the
  behaviour note below).

## Behaviour differences on Folia

- **Teleports are asynchronous.** Folia can only move an entity across regions
  asynchronously, so `BukkitPlayer` and `BukkitEntity` use `teleportAsync` and report success
  optimistically instead of blocking for a result.
- **Command block session state refreshes one call late.** `BukkitBlockCommandSender`
  schedules the refresh on the block's region and returns the previously known value, which
  matches what the Bukkit path already did off the main thread.
- **`Platform#schedule` returns a placeholder id** on Folia. Nothing in WorldEdit cancels
  through that id; callers only test it against `-1`.
- **The tick limiter is off.** `ChunkListener`'s counters are plain hash maps written
  straight from `BlockPhysicsEvent`, `EntityChangeBlockEvent` and `ItemSpawnEvent`, which
  fire on many region threads at once. It is deprecated and untouched since 1.12, so it is
  disabled with a warning rather than made thread-safe. Set `tick-limiter.enabled` to
  `false` to silence the warning.
- **Lighting uses FAWE's own relighter, not starlight.** `StarlightRelighter` batches up to
  32x32 chunks - more than one region - and drives the server light engine for the whole
  batch from the global region thread, which cannot be split by owner. Expect relighting to
  behave as it does on a server without the starlight relighter available. `NMSRelighter`
  runs on a FAWE worker thread and reads block state through the adapter's `GetBlocks`; those
  reads must not touch region-thread-local server state. The one that did -
  `LevelChunk#getBlockEntity(BlockPos)` via `PaperweightGetBlocks#tile` - is routed around
  above; an edit that pastes a block entity into a region other than the one the command was
  issued from used to NPE in `getCurrentWorldData()` at the end of the paste.
- **Dynamic chunk rendering hops threads.** `RenderListener`'s timer walks every player from
  the global region thread, so each `setViewDistance` is dispatched to its own player and
  applies a tick or so later than it would elsewhere.
- **Post-edit chunk repaints are sent inline, not region-hopped.** `PaperweightPlatformAdapter
  .sendChunk` - reached from the queue callback and both relighters - builds the
  `ClientboundLevelChunkWithLightPacket` and writes it to each nearby player's connection on
  whatever worker thread called it. The reads it needs (`getPlayerChunk`,
  `getChunkAtIfLoadedImmediately`, `chunkMap#getPlayers`) are concurrent, and a Netty
  `Connection#send` is thread-safe, so no owning-region thread is required. Handing the send to
  the chunk's region scheduler instead - which is what this adapter does for tickets and chunk
  loads - queued it behind that region's tick; for a chunk outside the command's origin region
  during a large or teleport-distant `//paste`, FAWE's short load ticket expired and the chunk
  unloaded before the queued task ran, so the packet was built from a dead `LevelChunk` or
  never sent at all. The blocks were on disk but the client kept its stale chunk until it
  reloaded it (a relog); near the command it worked only because the player's own tickets kept
  those chunks live. Off Folia the send still hops to the server tick executor, as upstream.
- **The edit finalizer chain drains on the global region tick queue.**
  `AbstractBukkitGetBlocks#handleCallFinalizer` runs each chunk's sync-task chain (light-correct
  flag, tile / entity / beacon tasks, the send callback) through `queueHandler.sync(chain)`, as
  upstream does. On Folia that queue is drained by `QueueHandler#run` on the global region
  thread every tick, so many chunks batch into one sweep on a thread that is always ticking. The
  earlier per-chunk `runAtLocation` that blocked the edit on the region owning each chunk is not
  used: for a `//paste` landing in a region that is busy with worldgen or is not yet ticking,
  those blocking tasks strand and the whole edit hangs, so no repaint is ever sent (the paste
  shows only after a relog). The four sync tasks that do touch region-owned world state - beacon
  teardown, entity removal, entity spawn, tile-entity load - are each wrapped in
  `RegionSync.dispatch` at the chunk's block position, so they run on the owning region off the
  global drain and run inline off Folia. `Level#getBlockEntity` in the tile task dereferences
  `getCurrentWorldData()`, which is null on the global region thread, hence the wrap.
- **Diagnostics, off by default: `-Dfawe.folia.debugRelight` / `-Dfawe.folia.debugSend`.**
  `NMSRelighter` logs, per relight flush, the sky/block pass boundaries and how many chunks
  entered the send loop; `sendChunk` logs each repaint's recipient count and every branch that
  drops one. Both log at INFO and are meant for chasing a missing repaint; on a large paste
  they produce thousands of lines.

## Adding Folia-aware code

1. Decide what the work touches, then pick the matching method - do not reach for
   `runNextTick` because it looks like "the main thread".
2. Need a value back? Use `RegionSync`. Do not hand-roll a `CompletableFuture` plus scheduler
   call; that shape exists once on purpose.
3. Fire and forget at a block position? Use `RegionSync.dispatch`, which runs inline off
   Folia and so leaves non-Folia behaviour exactly as upstream wrote it.
4. Mark the change with `//FAWE-Folia start` / `//FAWE-Folia end`, matching the surrounding
   `//FAWE start` convention, so the fork's delta stays greppable at merge time.
5. Never reformat the upstream code around your change.

## Supported versions

| Server | Adapter | Paper dev bundle | Status |
| --- | --- | --- | --- |
| Lecithin 26.3-86 (`19371af`) | `v26_3` | `26.3.build.147-beta` (Lecithin's Paper base, pinned) | verified on a server |
| Lecithin 26.2-73 (`bb85bdb`) | `v26_2` | `26.2.build.+` | verified on a server |
| 26.1 | `v26_1` | `26.1.2.build.+` | compiled only |

The loader tries the adapter whose package matches the running minor version first (`v26_3` on
26.3) and falls back to the others if it fails to construct. `v26_3` refuses data versions up to
26.2, and this fork makes `v26_2` refuse 26.3 and newer (upstream only warns), so a 26.3 server
either runs `v26_3` or starts without an adapter - it never runs `v26_2` silently. Check the
startup line `Using ...fawe.v26_3.PaperweightFaweAdapter as the Bukkit adapter`. When the deployed Lecithin moves to a newer Paper base, bump the 26.3 pin
with it: a dev bundle newer than the server links NMS members the server does not have.

## What has and has not been checked

Every Bukkit-module source touching server state has been read for main-thread assumptions,
not just searched for one call shape - the dangerous ones turned out to mention no scheduler
at all, being plain Bukkit calls on a thread that used to be the main one.

On top of that, two repeatable checks live in `contrib/folia-e2e/`:

- `linkcheck/` resolves every NMS / Bukkit reference of the version adapters against a server
  jar and its libraries, without running it. Against Lecithin 26.3 (`v26_3`) and 26.2 (`v26_2`)
  the only unresolved references are the Paper-only `ServerLevel` capture fields on the
  non-Folia branch, which is never executed on Folia.
- `fawe-e2e.js` drives mineflayer bots against a disposable server and checks every edit twice:
  what the client was repainted with, and what the server holds after a relog (a mismatch is
  reported as a ghost block). Cases: `//set`, `//replace`, `//undo`, `//redo`, `//copy` /
  `//paste`, schematic save / load / paste with a chest, a sign and an armor stand, a sphere
  brush on a chunk corner, a paste into a cold region 4000 blocks away, a 128x32x128 set and
  undo, a strip pasted across many chunks 2000 blocks away, two players editing at once,
  `//wand`, `//feature` / `//structure`, a disk clipboard restored on rejoin, and the
  world-native-access path. It ends by scanning the server log for watchdog, thread-check and
  region-ownership lines and for FAWE exceptions.

Both pass on Lecithin 26.3-86 and Lecithin 26.2-73 with the same jar (Windows host, JDK 25,
fresh worlds, ViaVersion 5.12 for the bots). Not covered: real clients (the bots have no
renderer, so lighting is only checked as "no stall"), production-sized worlds and player
counts, Canvas or upstream Folia, and the 26.1 adapter at runtime.

## Known limitations

- **Lighting at the seams of a far or large paste** may be briefly wrong; the block-light pass is
  budgeted (`fawe.folia.blockLightBudgetMs`) and the next natural relight fixes it.
- **A player quitting cancels their queued work** (upstream behaviour). If they quit right after
  an edit, the block-light pass of that edit is cancelled and logged as
  `FaweException: Manual cancellation`; the blocks are already written and repainted.
- **`generateTree` / `//feature` / `//structure` spilling into a neighbouring region** run on the
  target block's region only; generation that reaches far past it is subject to Folia's own
  cross-region checks.
- **Native-access flushes from a region thread** that already owns some chunks run those chunks'
  writes inline; a repaint for a chunk whose earlier writes are still queued elsewhere is queued
  behind them, so ordering holds per chunk.
