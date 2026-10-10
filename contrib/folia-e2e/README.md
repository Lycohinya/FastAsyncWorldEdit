# FAWE Folia end-to-end harness

`fawe-e2e.js` drives real mineflayer bots against a running Folia-based server (Lecithin 26.3) that has the
FastAsyncWorldEdit fork installed, and checks edits on two levels:

- client view: `bot.blockAt()` right after the edit (what the player's client was repainted with)
- server truth: the bot quits, reconnects, waits for chunks and reads again

A position where the two differ after a completed edit is reported as a ghost block (missed repaint), separately
from wrong data. It never starts or stops a server and never prints the RCON password.

## Prerequisites

- Node.js 18+ with `mineflayer` and `vec3` resolvable (`npm i mineflayer vec3` next to the script, or point
  `MINEFLAYER_MODULES` at an existing `node_modules`).
- A running, offline-mode test server (never production) with FAWE and ViaVersion 5.12+ (bots connect as protocol 1.21.11).
- `enable-rcon=true`, `rcon.port`, `rcon.password` in `server.properties`.
- The test server is disposable: the harness builds in the sky (y 200-315) around x/z 0, `FAWE_E2E_FAR`, `FAWE_E2E_FAR/2`
  and x=2000-2160, and writes a schematic named `fawe_e2e_schem`.
- Bots `FaweAlpha` and `FaweBravo` are opped and put in creative through RCON.

## Environment variables

| Variable | Meaning |
|---|---|
| `FAWE_E2E_PROPS` | required, path to `server.properties` (reads `rcon.port`, `rcon.password`, `server-port`) |
| `FAWE_E2E_HOST` | server host, default `127.0.0.1` |
| `FAWE_E2E_LOG` | path to the server `logs/latest.log`, needed by `log_check` (offset recorded at harness start) |
| `FAWE_E2E_CASES` | comma list of case names or numbers (`1,3,wand_give`); default all |
| `FAWE_E2E_FAR` | far offset in blocks, default `4000` |
| `FAWE_E2E_VERSION` | mineflayer protocol version, default `1.21.11` |
| `FAWE_E2E_TOTAL_MS` | global watchdog, default 2 hours |
| `MINEFLAYER_MODULES` | node_modules folder holding mineflayer and vec3 (unset = normal module resolution) |
| `FAWE_E2E_WNA` | `1` runs `wna_path` (needs the server preparation below) |

## Run

```
set FAWE_E2E_PROPS=D:\path\to\server\server.properties
set FAWE_E2E_LOG=D:\path\to\server\logs\latest.log
node fawe-e2e.js
```

Every command and chat reply is logged with a timestamp. A summary table is printed at the end; exit code is 0 only if
every selected case passes (a missing `FAWE_E2E_LOG` fails `log_check`; leave it out of `FAWE_E2E_CASES` to skip it).
Run all cases in one go for the first time: `undo_redo` relies on the state left by `set_replace`
(it rebuilds the state itself if run alone).

## Cases

1. `set_replace`: `//set stone` on a 32x8x32 box across the chunk corner, then `//replace stone oak_planks`; 40 samples each, client + relog.
2. `undo_redo`: `//undo` restores stone, `//redo` restores planks; client + relog.
3. `copy_paste_near`: three-block pattern in a 16x8x16 box, `//copy`, move 40 blocks, `//paste`; source and destination grids compared against the pattern.
4. `schematic_nbt`: chest (5 diamonds), sign ("hello") and `FaweStand` armor stand; `//copy -e`, `//schem save`, `//clearclipboard`, `//schem load`, `//paste -e` elsewhere. Asserts destination chest holds 5 diamonds
   (after `window_items` for that window), sign text, an extra armor stand near the destination, and the source chest still full.
5. `brush_boundary`: `//br sphere stone 4` with a stick, 3 right-clicks at a chunk corner; stone sphere (client + relog), bot still connected, a later command answers within 10s.
6. `far_paste_cold`: copy 24x8x24, tp to x=FAR (cold region), `//paste`; blocks must become visible without relog (time-to-visible printed), then relog truth.
7. `large_edit_undo`: 128x32x128 `//set glass` at the far location, then `//undo`; reply and air samples within 60s; relog truth.
8. `cross_region_paste`: 160x8x8 strip pasted at x=2000..2159; left end, middle and right end checked (client + relog each, bot moves to each part).
9. `concurrent`: FaweAlpha (spawn) and FaweBravo (x=FAR/2) each `//set` 96x16x96, then immediately a small follow-up `//set`; all replies within 60s, samples correct for both.
10. `wand_give`: `//wand` replies within 10s and a `wooden_axe` shows up in the inventory within 5s of the reply.
11. `generation`: `//feature minecraft:oak` and `//structure minecraft:igloo` on a grass platform (placed at the bot's position);
    reply must report placed blocks and the oak trunk must be there (client + relog). Exercises Folia's per-region block capture.
12. `clipboard_relog`: `//copy -e` of a chest + armor stand, relog (the disk clipboard is restored on join), then `//copy` again
    must succeed. On Windows this used to fail with "user-mapped section open".
13. `wna_path` (opt-in, `FAWE_E2E_WNA=1`): a non-op bot `FaweCharlie` does a 1536-block `//set` through the world-native-access
    path (no chunk queue), checks the client repaint without relog, then clears it with `//set air` (client + relog).
    `//undo` is only reported: upstream FAWE records no history for bulk edits in this mode.
14. `log_check`: scans the new part of the server log. Fails on any watchdog / thread-check / region-ownership / "has not responded" /
    "region hop timed out" line, or any ERROR/exception block that mentions fastasyncworldedit, sk89q or ssquadteam. Prints up to 20 matching lines.

## Preparing `wna_path`

The native-access path is only taken when the actor's limit has `fast-placement: false`; ops always get the unlimited limit.
On a disposable server: install a permissions plugin (LuckPerms), `lp group default permission set worldedit.* true`,
`lp group default permission set fawe.bypass.regions true`, and set `limits.default.fast-placement: false` in
`plugins/FastAsyncWorldEdit/config.yml` before starting the server.

## Known harness limits

- Cases build in fixed areas and clear them first, but a world that already ran the harness can still carry entities
  (armor stands are not removed). Use a fresh world for a clean baseline.

- Reply detection is regex based (`SET_RE`, `UNDO_RE`, `PASTE_RE`, ... near the top of the script). FAWE wording differs across versions;
  adjust the patterns after the first live run. A reply line that arrives before the edit is really flushed is tolerated, because samples are polled afterwards.
- Bots hover (gravity 0) and are creative; tick_end is sent after every movement packet, as 26.3 requires.
- `bot.blockAt()` only sees chunks inside the client view distance, so large areas are sampled from an anchor near the samples; a sample in an unloaded chunk is reported as "unloaded", not as air.
- Sign text depends on mineflayer exposing the block entity; if it is not readable the sign check is skipped with a warning instead of failing.
- Armor-stand custom name is informational only (metadata decoding differs per protocol); the entity count near the destination is what is asserted, relative to a baseline taken before the paste.
- `undo_redo` assumes FAWE keeps the history across the relog done at the end of `set_replace`.
- RCON `tp`/`give`/`clear` are used for single named players; `@e` selectors are avoided (Folia), so leftover armor stands from earlier runs are not removed.
- Concurrent case replies are counted (two completion lines after the big `//set` was sent), so a FAWE version that prints two completion lines for one edit could mask a missing reply; the sample check still catches missing edits.
- Source RCON replies from Folia can be empty for async commands; success is judged from the bot's view, not from the RCON text.
