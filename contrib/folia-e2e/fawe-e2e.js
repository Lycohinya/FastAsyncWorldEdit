#!/usr/bin/env node
'use strict'
// FastAsyncWorldEdit end-to-end harness for Folia-based servers (Lecithin 26.3), driven by mineflayer bots.
// See README.md in this folder. Never prints the RCON password; never starts or stops a server.
//
// Truth model: for every edit we read the block twice.
//   client view  = bot.blockAt() after the edit, on the same connection (what the client was repainted with)
//   server truth = quit, reconnect, wait for chunks, bot.blockAt() (what the server really stores)
// client != server after a completed edit is a GHOST BLOCK (missed repaint) and fails separately from wrong data.

const fs = require('fs')
const path = require('path')
const net = require('net')

// MINEFLAYER_MODULES: a node_modules directory holding mineflayer + vec3; unset = normal module resolution
const MODULES = process.env.MINEFLAYER_MODULES
const load = (name) => require(MODULES ? path.join(MODULES, name) : name)
const mineflayer = load('mineflayer')
const { Vec3 } = load('vec3')

// ---------------------------------------------------------------- config
const HOST = process.env.FAWE_E2E_HOST || '127.0.0.1'
const PROPS_PATH = process.env.FAWE_E2E_PROPS
const LOG_PATH = process.env.FAWE_E2E_LOG || ''
const FAR = Number(process.env.FAWE_E2E_FAR || 4000)
const VERSION = process.env.FAWE_E2E_VERSION || '1.21.11' // 26.3 reached through ViaVersion on the server
const CASE_FILTER = (process.env.FAWE_E2E_CASES || '').split(',').map((s) => s.trim()).filter(Boolean)
const CMD_GAP_MS = 1600 // min spacing between chat commands of one bot (vanilla spam kick)
const RELOG_GAP_MS = 2500
const T0 = Date.now()

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const log = (tag, msg) => console.log(`[${((Date.now() - T0) / 1000).toFixed(1).padStart(7)}s] [${tag}] ${msg}`)
const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout: ' + what)), ms))])

function parseProps (file) {
  const out = {}
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([^#=\s][^=]*?)\s*=(.*)$/.exec(line)
    if (m) out[m[1]] = m[2].trim()
  }
  return out
}

// ---------------------------------------------------------------- RCON (Source protocol, one connection per command)
let RCON = { port: 25575, password: '', mcPort: 25565 }

function rconExec (cmd, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(RCON.port, HOST)
    let buf = Buffer.alloc(0)
    let stage = 'auth'
    let done = false
    const finish = (err, val) => { if (done) return; done = true; clearTimeout(timer); sock.destroy(); err ? reject(err) : resolve(val) }
    const timer = setTimeout(() => finish(new Error('rcon timeout: ' + cmd.slice(0, 60))), timeoutMs)
    const send = (id, type, body) => {
      const b = Buffer.from(body, 'utf8')
      const p = Buffer.alloc(14 + b.length) // len + id + type + body + 2 NULs
      p.writeInt32LE(10 + b.length, 0); p.writeInt32LE(id, 4); p.writeInt32LE(type, 8); b.copy(p, 12)
      sock.write(p)
    }
    sock.on('connect', () => send(1, 3, RCON.password))
    sock.on('error', (e) => finish(e))
    sock.on('close', () => finish(new Error('rcon closed early')))
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d])
      while (buf.length >= 4) {
        const len = buf.readInt32LE(0)
        if (buf.length < 4 + len) break
        const id = buf.readInt32LE(4); const type = buf.readInt32LE(8)
        const body = buf.toString('utf8', 12, 4 + len - 2)
        buf = buf.subarray(4 + len)
        if (stage === 'auth') {
          if (type === 2) {
            if (id === -1) return finish(new Error('rcon auth failed (check rcon.password)'))
            stage = 'exec'; send(2, 2, cmd)
          }
        } else if (id === 2) return finish(null, body)
      }
    })
  })
}

async function rcon (cmd) {
  let res
  for (let i = 0; i < 2; i++) {
    try { res = await rconExec(cmd); break } catch (e) { if (i) throw e; await sleep(500) }
  }
  log('rcon', `${cmd.slice(0, 150)} -> ${String(res).replace(/\s+/g, ' ').slice(0, 120)}`)
  return res
}
const ow = (cmd) => `execute in minecraft:overworld run ${cmd}`

// ---------------------------------------------------------------- bot connection (26.3 needs tick_end after every move packet)
const MOVE_PACKETS = new Set(['position', 'position_look', 'look', 'flying'])
function installTickEnd (bot) {
  const client = bot._client
  const orig = client.write.bind(client)
  client.write = (name, params) => {
    const r = orig(name, params)
    if (MOVE_PACKETS.has(name) && client.state === 'play') orig('tick_end', {})
    return r
  }
}

const ERR_REPLY_RE = /unknown or incomplete|unknown command|don'?t have permission|do not have permission|incorrect usage|nothing left to (undo|redo)|your clipboard is empty|you aren't holding a brush/i

class Player {
  constructor (name, opts = {}) { this.name = name; this.op = opts.op !== false; this.bot = null; this.chat = []; this.ended = true; this.lastSend = 0; this.kick = null; this.endReason = '' }

  async connect (retries = 3) {
    for (let attempt = 1; ; attempt++) {
      try { return await this._connectOnce() } catch (e) {
        log(this.name, `connect attempt ${attempt} failed: ${e.message}`)
        if (attempt >= retries) throw e
        await sleep(3000)
      }
    }
  }

  async _connectOnce () {
    const bot = mineflayer.createBot({ host: HOST, port: RCON.mcPort, username: this.name, auth: 'offline', version: VERSION, checkTimeoutInterval: 120000 })
    this.bot = bot; this.ended = false; this.kick = null; this.endReason = ''
    try { bot.physics.gravity = 0 } catch (_) {} // bots hover; they are creative and never need ground
    installTickEnd(bot)
    const mine = () => this.bot === bot
    bot.on('messagestr', (m) => { if (mine() && m) this.onChat(m) })
    bot.on('actionBar', (jm) => { try { if (mine()) this.onChat('[actionbar] ' + jm.toString()) } catch (_) {} })
    bot.on('kicked', (r) => { if (mine()) { this.kick = JSON.stringify(r).slice(0, 300); log(this.name, 'KICKED ' + this.kick) } })
    bot.on('error', (e) => log(this.name, 'bot error: ' + e.message))
    bot.on('end', (why) => { if (mine()) { this.ended = true; this.endReason = String(why) } })
    await new Promise((resolve, reject) => {
      const to = setTimeout(() => reject(new Error('spawn timeout')), 90000)
      bot.once('spawn', () => { clearTimeout(to); resolve() })
      bot.once('end', (why) => { clearTimeout(to); reject(new Error('ended before spawn: ' + why + ' ' + (this.kick || ''))) })
    })
    log(this.name, 'spawned')
    await rcon(this.op ? `op ${this.name}` : `deop ${this.name}`)
    await rcon(`gamemode creative ${this.name}`)
    for (let i = 0; i < 20 && bot.game.gameMode !== 'creative'; i++) await sleep(250)
    try { bot.creative.startFlying() } catch (_) { bot.physics.gravity = 0 }
  }

  onChat (text) { this.chat.push({ t: Date.now(), text }); log(this.name, '< ' + text) }
  pos () { return this.bot.entity.position }
  blockPos () { const p = this.pos(); return [Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)] }
  get alive () { return !this.ended }

  async ensure () {
    if (this.ended) { log(this.name, 'was disconnected (' + this.endReason + ' ' + (this.kick || '') + '), reconnecting'); await this.connect(); await this.loadAround() }
  }

  async quit () {
    if (!this.ended) { try { this.bot.quit() } catch (_) {} }
    for (let i = 0; i < 40 && !this.ended; i++) await sleep(150)
    this.ended = true
  }

  async relog () {
    const before = this.ended ? null : this.pos().clone()
    log(this.name, 'relog (server-truth read)')
    await this.quit(); await sleep(RELOG_GAP_MS)
    await this.connect(); await this.loadAround()
    if (before && this.pos().distanceTo(before) > 8) { log(this.name, 'relog placed bot far from before; tp back'); await this.tp(before.x, before.y, before.z) }
  }

  async loadAround () {
    try { await withTimeout(this.bot.waitForChunksToLoad(), 15000, 'waitForChunksToLoad') } catch (e) { log(this.name, 'chunk wait: ' + e.message) }
    const p = this.pos().floored()
    for (let i = 0; i < 80; i++) { if (this.bot.blockAt(p) !== null) return true; await sleep(250) }
    log(this.name, 'WARN chunk under bot not loaded after 20s')
    return false
  }

  async tp (x, y, z) {
    await rcon(ow(`minecraft:tp ${this.name} ${x} ${y} ${z}`))
    const t0 = Date.now()
    for (;;) {
      const p = this.pos()
      if (Math.abs(p.x - x) < 3 && Math.abs(p.z - z) < 3 && Math.abs(p.y - y) < 3) break
      if (this.ended) throw new Error('bot disconnected during tp')
      if (Date.now() - t0 > 40000) throw new Error(`tp to ${x},${y},${z} not observed (bot at ${p.x.toFixed(1)},${p.y.toFixed(1)},${p.z.toFixed(1)})`)
      await sleep(200)
    }
    await this.loadAround()
    await sleep(500)
  }

  // chat command with min spacing; returns a handle for expect()
  async send (text) {
    const wait = this.lastSend + CMD_GAP_MS - Date.now()
    if (wait > 0) await sleep(wait)
    if (this.ended) throw new Error(`${this.name} is disconnected (${this.endReason} ${this.kick || ''})`)
    log(this.name, '> ' + text)
    const h = { from: this.chat.length, t0: Date.now(), text }
    this.bot.chat(text); this.lastSend = Date.now()
    return h
  }

  // wait for `count` chat lines matching re after handle h. Returns {ok, line, ms, err}
  async expect (h, re, timeoutMs = 30000, count = 1) {
    for (;;) {
      const lines = this.chat.slice(h.from)
      const hits = lines.filter((c) => re.test(c.text))
      if (hits.length >= count) { const ms = hits[count - 1].t - h.t0; log(this.name, `reply ok in ${ms}ms`); return { ok: true, line: hits[count - 1].text, ms } }
      const bad = lines.find((c) => ERR_REPLY_RE.test(c.text))
      if (bad) return { ok: false, err: 'error reply: ' + bad.text, ms: Date.now() - h.t0 }
      if (this.ended) return { ok: false, err: 'disconnected ' + this.endReason + ' ' + (this.kick || ''), ms: Date.now() - h.t0 }
      if (Date.now() - h.t0 > timeoutMs) { log(this.name, `reply TIMEOUT after ${timeoutMs}ms for "${h.text}"`); return { ok: false, err: `no reply within ${timeoutMs}ms`, ms: Date.now() - h.t0 } }
      await sleep(100)
    }
  }

  async cmd (text, re, timeoutMs = 30000) { return this.expect(await this.send(text), re, timeoutMs) }
}

// ---------------------------------------------------------------- reply patterns (FAWE strings differ by version; adjust after first live run)
const POS_RE = /position|pos ?[12]/i
const SET_RE = /operation completed|blocks? (have been |were |was )?(affected|changed|set|replaced)|\d blocks?\b.*(affected|changed|replaced)/i
const UNDO_RE = /undid|undo successful|redid|redo successful|operation completed|blocks? .*(affected|changed)/i
const COPY_RE = /copied|\bcopy\b|\d+ blocks affected/i
const PASTE_RE = /pasted|operation completed|blocks? .*(affected|changed)/i
const SAVED_RE = /saved/i
const LOADED_RE = /loaded|clipboard/i
const BRUSH_RE = /brush|equipped|sphere/i
const WAND_RE = /wand|left.?click|right.?click|select/i

// ---------------------------------------------------------------- geometry / sampling
const UNL = '<unloaded>'
const AIRS = ['air', 'cave_air', 'void_air']
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
const ctr = (b) => [Math.floor((b[0] + b[3]) / 2), Math.floor((b[1] + b[4]) / 2), Math.floor((b[2] + b[5]) / 2)]
const sub = (b, [x0, y0, z0, x1, y1, z1]) => [b[0] + x0, b[1] + y0, b[2] + z0, b[0] + x1, b[1] + y1, b[2] + z1]

function rng (seed) {
  let a = seed >>> 0
  return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
}

// corners + pairs straddling chunk boundaries on x and z + seeded random fill, all inside the inclusive box
function sampleGrid (b, n, seed = 1) {
  const [x0, y0, z0, x1, y1, z1] = b
  const r = rng(seed); const pts = new Map()
  const ri = (lo, hi) => lo + Math.floor(r() * (hi - lo + 1))
  const add = (x, y, z) => { if (x >= x0 && x <= x1 && y >= y0 && y <= y1 && z >= z0 && z <= z1) pts.set(`${x},${y},${z}`, [x, y, z]) }
  for (const x of [x0, x1]) for (const y of [y0, y1]) for (const z of [z0, z1]) add(x, y, z)
  let k = 0
  for (let bx = Math.floor(x0 / 16) * 16 + 16; bx <= x1 && k < n / 4; bx += 16, k++) { const y = ri(y0, y1); const z = ri(z0, z1); add(bx - 1, y, z); add(bx, y, z) }
  k = 0
  for (let bz = Math.floor(z0 / 16) * 16 + 16; bz <= z1 && k < n / 4; bz += 16, k++) { const y = ri(y0, y1); const x = ri(x0, x1); add(x, y, bz - 1); add(x, y, bz) }
  for (let guard = 0; pts.size < n && guard < n * 20; guard++) add(ri(x0, x1), ri(y0, y1), ri(z0, z1))
  return [...pts.values()]
}
const mkItems = (b, n, fn, seed) => sampleGrid(b, n, seed).map(([x, y, z]) => ({ x, y, z, exp: fn(x, y, z) }))
const match = (exp, got) => (Array.isArray(exp) ? exp.includes(got) : exp === got)
const readBlock = (P, it) => { const bl = P.bot.blockAt(new Vec3(it.x, it.y, it.z)); return bl === null ? UNL : bl.name }

// poll all items until done(vals) or waitMs; returns {vals, ms, matched}
async function pollItems (P, items, waitMs, done) {
  const t0 = Date.now(); let vals
  for (;;) {
    vals = items.map((it) => readBlock(P, it))
    const ok = done(vals)
    if (ok || Date.now() - t0 >= waitMs || P.ended) return { vals, ms: Date.now() - t0, matched: ok }
    await sleep(250)
  }
}
const allMatch = (items) => (vals) => vals.every((v, k) => match(items[k].exp, v))

// ---------------------------------------------------------------- test accumulator and verification
class T {
  constructor (name) { this.name = name; this.checks = [] }
  check (label, ok, detail = '') { this.checks.push({ label, ok: !!ok, detail }); log('T:' + this.name, `${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ' :: ' + detail : ''}`); return !!ok }
  info (msg) { log('T:' + this.name, 'INFO ' + msg) }
  reply (label, r) { return this.check(label + ' reply', r.ok, `${r.ms}ms ${r.ok ? r.line : r.err}`) }
  get ok () { return this.skipped || (this.checks.length > 0 && this.checks.every((c) => c.ok)) }
}

// client read (same connection) -> optional relog -> server read; ghost = client != server
async function verify (t, P, label, items, o = {}) {
  if (o.anchor) await P.tp(...o.anchor)
  const c = await pollItems(P, items, o.clientWaitMs ?? 8000, allMatch(items))
  let s = null
  if (o.relog !== false) {
    await P.relog()
    s = await pollItems(P, items, 25000, (vals) => !vals.includes(UNL))
  }
  let wrong = 0; let ghost = 0; let unl = 0; const ex = []
  items.forEach((it, k) => {
    const cv = c.vals[k]; const sv = s ? s.vals[k] : null
    const at = `(${it.x},${it.y},${it.z})`
    if (cv === UNL || sv === UNL) { unl++; ex.push(`UNLOADED ${at} client=${cv} server=${sv}`); return }
    if (s && cv !== sv) { ghost++; ex.push(`GHOST ${at} client=${cv} server=${sv}`) }
    const truth = s ? sv : cv
    if (!match(it.exp, truth)) { wrong++; ex.push(`WRONG ${at} want=${JSON.stringify(it.exp)} got=${truth}`) }
  })
  const n = items.length
  t.check(`${label}: data correct${s ? ' (server truth)' : ' (client view)'}`, wrong === 0 && unl === 0, `n=${n} wrong=${wrong} unloaded=${unl} clientSettle=${c.matched ? c.ms + 'ms' : 'never'}`)
  if (s) t.check(`${label}: no ghost blocks (client == server)`, ghost === 0, `n=${n} ghost=${ghost}`)
  ex.slice(0, 6).forEach((e) => log('T:' + t.name, '   ' + e))
  return { c, s }
}

// after sending a command (handle h): poll reply and sample visibility in parallel. times are ms since send.
async function awaitMatch (P, h, re, items, { maxMs, graceMs }) {
  let tReply = null; let tVis = null; let vals = []
  for (;;) {
    const now = Date.now() - h.t0
    if (tReply === null) { const m = P.chat.slice(h.from).find((c) => re.test(c.text)); if (m) tReply = m.t - h.t0 }
    vals = items.map((it) => readBlock(P, it))
    if (tVis === null && allMatch(items)(vals)) tVis = now
    if (P.ended || now > maxMs) break
    if (tReply !== null && (tVis !== null || now > tReply + graceMs)) break
    await sleep(200)
  }
  return { tReply, tVis }
}

// ---------------------------------------------------------------- FAWE command helpers
async function selectBox (P, b) {
  const r1 = await P.cmd(`//pos1 ${b[0]},${b[1]},${b[2]}`, POS_RE, 15000)
  const r2 = await P.cmd(`//pos2 ${b[3]},${b[4]},${b[5]}`, POS_RE, 15000)
  if (!r1.ok || !r2.ok) throw new Error(`selection of ${b} failed: ${r1.err || ''} ${r2.err || ''}`)
}
async function editBox (P, b, text, re = SET_RE, timeoutMs = 90000) { await selectBox(P, b); return P.cmd(text, re, timeoutMs) }
async function fillBox (t, P, b, block, label) { const r = await editBox(P, b, `//set ${block}`); t.reply(label || `//set ${block} ${b.join(',')}`, r); return r }

let A = null // shared main bot
const ctx = { c1: false }

// ---------------------------------------------------------------- cases
const BOX1 = [-16, 200, -16, 15, 207, 15] // 32x8x32 across the x/z chunk boundary at 0

async function case1 (t) {
  const P = A; await P.ensure()
  await P.tp(0, 215, 0)
  await fillBox(t, P, BOX1, 'stone', '//set stone')
  await verify(t, P, 'set stone', mkItems(BOX1, 40, () => 'stone', 11))
  t.reply('//replace stone oak_planks', await editBox(P, BOX1, '//replace stone oak_planks'))
  await verify(t, P, 'replace -> planks', mkItems(BOX1, 40, () => 'oak_planks', 12))
  ctx.c1 = true
}

async function case2 (t) {
  const P = A; await P.ensure()
  await P.tp(0, 215, 0)
  if (!ctx.c1) { t.info('set_replace did not run; preparing state'); await editBox(P, BOX1, '//set stone'); await editBox(P, BOX1, '//replace stone oak_planks') }
  t.reply('//undo', await P.cmd('//undo', UNDO_RE, 60000))
  await verify(t, P, 'undo -> stone', mkItems(BOX1, 40, () => 'stone', 21))
  t.reply('//redo', await P.cmd('//redo', UNDO_RE, 60000))
  await verify(t, P, 'redo -> planks', mkItems(BOX1, 40, () => 'oak_planks', 22))
}

// three distinct blocks in sub-regions of a 16x8x16 structure; pattern in coordinates relative to the box minimum
const pat3 = (rx, ry, rz) => (rx <= 7 && ry <= 3 && rz <= 7 ? 'gold_block' : rx >= 8 && ry >= 4 && rz >= 8 ? 'lapis_block' : rx <= 3 && ry >= 4 && rz >= 8 ? 'oak_planks' : 'stone')

async function case3 (t) {
  const P = A; await P.ensure()
  const S = [-8, 220, 40, 7, 227, 55]
  await P.tp(0, 235, 48)
  await fillBox(t, P, S, 'stone', 'base stone')
  await fillBox(t, P, sub(S, [0, 0, 0, 7, 3, 7]), 'gold_block', 'gold sub-region')
  await fillBox(t, P, sub(S, [8, 4, 8, 15, 7, 15]), 'lapis_block', 'lapis sub-region')
  await fillBox(t, P, sub(S, [0, 4, 8, 3, 7, 15]), 'oak_planks', 'planks sub-region')
  await sleep(1500)
  const copyBot = P.blockPos()
  await selectBox(P, S)
  t.reply('//copy', await P.cmd('//copy', COPY_RE, 60000))
  await P.tp(40, 235, 48)
  const destBot = P.blockPos()
  const off = [destBot[0] - copyBot[0], destBot[1] - copyBot[1], destBot[2] - copyBot[2]]
  const D = [S[0] + off[0], S[1] + off[1], S[2] + off[2], S[3] + off[0], S[4] + off[1], S[5] + off[2]]
  t.info(`paste offset ${off} dest box ${D}`)
  t.reply('//paste', await P.cmd('//paste', PASTE_RE, 90000))
  const items = mkItems(D, 50, (x, y, z) => pat3(x - D[0], y - D[1], z - D[2]), 31)
    .concat(mkItems(S, 30, (x, y, z) => pat3(x - S[0], y - S[1], z - S[2]), 32))
  await verify(t, P, 'copy_paste dest+source grid', items)
}

async function openChest (P, pos) {
  const windows = []
  const onItems = (pk) => windows.push(pk.windowId)
  P.bot._client.on('window_items', onItems)
  try {
    const block = P.bot.blockAt(new Vec3(...pos))
    if (!block || block.name !== 'chest') return { err: 'no chest at ' + pos + ' (found ' + (block && block.name) + ')' }
    const win = await withTimeout(P.bot.openContainer(block), 10000, 'openContainer')
    for (let i = 0; i < 50 && !windows.includes(win.id); i++) await sleep(100) // window_items for THIS window must have arrived
    await sleep(300)
    const got = windows.includes(win.id)
    const diamonds = win.containerItems().filter((i) => i.name === 'diamond').reduce((s, i) => s + i.count, 0)
    try { win.close() } catch (_) {}
    return { diamonds, gotWindowItems: got }
  } catch (e) { return { err: e.message } } finally { P.bot._client.removeListener('window_items', onItems) }
}

const standsNear = (P, p, r = 3) => Object.values(P.bot.entities).filter((e) => e.name === 'armor_stand' && e.position.distanceTo(new Vec3(p[0], p[1], p[2])) <= r)
function signTextOf (P, pos) {
  const bl = P.bot.blockAt(new Vec3(...pos))
  if (!bl) return null
  try { if (typeof bl.getSignText === 'function') { const s = bl.getSignText(); if (s) return JSON.stringify(s) } } catch (_) {}
  try { if (bl.blockEntity) return JSON.stringify(bl.blockEntity) } catch (_) {}
  return null
}

async function case4 (t) {
  const P = A; await P.ensure()
  const S = [-8, 240, 100, 7, 243, 115]
  const chestP = [-5, 241, 103]; const signP = [-3, 241, 103]; const standP = [0.5, 241, 108.5]
  await P.tp(0, 252, 108)
  await fillBox(t, P, S, 'air', 'clear source')
  await fillBox(t, P, [S[0], S[1], S[2], S[3], S[1], S[5]], 'stone', 'source floor')
  await sleep(1500)
  await rcon(ow(`setblock ${chestP.join(' ')} minecraft:chest{Items:[{Slot:0b,id:"minecraft:diamond",count:5}]}`))
  await rcon(ow(`setblock ${signP.join(' ')} minecraft:oak_sign{front_text:{messages:["hello","","",""]}}`))
  await rcon(ow(`summon minecraft:armor_stand ${standP.join(' ')} {CustomName:"FaweStand"}`))
  const placed = await pollItems(P, [{ x: chestP[0], y: chestP[1], z: chestP[2], exp: 'chest' }, { x: signP[0], y: signP[1], z: signP[2], exp: 'oak_sign' }], 10000, (v) => v[0] === 'chest' && v[1] === 'oak_sign')
  t.check('source chest and sign placed via RCON', placed.matched, placed.vals.join(','))
  await sleep(2000)
  t.check('source armor_stand visible', standsNear(P, standP, 3).length >= 1, `count=${standsNear(P, standP, 3).length}`)
  const copyBot = P.blockPos()
  await selectBox(P, S)
  t.reply('//copy -e', await P.cmd('//copy -e', COPY_RE, 60000))
  t.reply('//schem save', await P.cmd('//schem save fawe_e2e_schem -f', SAVED_RE, 60000))
  await P.cmd('//clearclipboard', /clipboard|cleared/i, 15000) // best effort: proves the paste below comes from the loaded file
  t.reply('//schem load', await P.cmd('//schem load fawe_e2e_schem', LOADED_RE, 60000))
  await P.tp(60, 252, 108)
  const destBot = P.blockPos()
  const off = [destBot[0] - copyBot[0], destBot[1] - copyBot[1], destBot[2] - copyBot[2]]
  const dChest = chestP.map((v, i) => v + off[i]); const dSign = signP.map((v, i) => v + off[i]); const dStand = standP.map((v, i) => v + off[i])
  await sleep(2000)
  const baseline = standsNear(P, dStand, 3).length
  t.reply('//paste -e', await P.cmd('//paste -e', PASTE_RE, 90000))
  const names = [{ x: dChest[0], y: dChest[1], z: dChest[2], exp: 'chest' }, { x: dSign[0], y: dSign[1], z: dSign[2], exp: 'oak_sign' }, { x: dChest[0], y: dChest[1] - 1, z: dChest[2], exp: 'stone' }]
  await verify(t, P, 'schem paste block names', names, { anchor: [dChest[0], dChest[1] + 2, dChest[2] + 3] }) // ends with a relog next to the chest
  await sleep(2500)
  const res = await openChest(P, dChest)
  t.check('dest chest has 5 diamonds (window_items received)', !res.err && res.diamonds === 5 && res.gotWindowItems, res.err || `diamonds=${res.diamonds} windowItems=${res.gotWindowItems}`)
  let txt = null
  for (let i = 0; i < 30 && !(txt && /hello/.test(txt)); i++) { txt = signTextOf(P, dSign); if (!(txt && /hello/.test(txt))) await sleep(200) }
  if (txt === null) t.info('WARN sign text not readable through mineflayer (harness limit); sign check skipped')
  else t.check('dest sign text contains "hello"', /hello/.test(txt), txt.slice(0, 120))
  let stands = []
  for (let i = 0; i < 40 && stands.length <= baseline; i++) { stands = standsNear(P, dStand, 3); if (stands.length <= baseline) await sleep(250) }
  t.check('dest armor_stand present (entities pasted with -e)', stands.length > baseline, `near=${stands.length} baselineBeforePaste=${baseline}`)
  if (stands[0]) { let meta = ''; try { meta = JSON.stringify(stands[0].metadata) } catch (_) {} t.info(`armor_stand custom name ${/FaweStand/.test(meta) ? 'preserved' : 'not visible in metadata (may be a harness limit)'}`) }
  await P.tp(chestP[0], chestP[1] + 2, chestP[2] + 3)
  await sleep(1500)
  const src = await openChest(P, chestP)
  t.check('source chest still has 5 diamonds', !src.err && src.diamonds === 5, src.err || `diamonds=${src.diamonds}`)
}

async function case5 (t) {
  const P = A; await P.ensure()
  const plat = [-8, 230, -8, 7, 230, 7]
  await P.tp(0, 250, 0) // straight above the chunk corner x=0,z=0
  await fillBox(t, P, [-8, 224, -8, 7, 240, 7], 'air', 'brush area clear') // a sphere left by an earlier run would catch the click
  await fillBox(t, P, plat, 'smooth_stone', 'brush platform')
  await rcon(`minecraft:give ${P.name} minecraft:stick`)
  let stick = null
  for (let i = 0; i < 20 && !stick; i++) { stick = P.bot.inventory.items().find((i2) => i2.name === 'stick'); if (!stick) await sleep(250) }
  if (!t.check('bot received stick', !!stick)) return
  await P.bot.equip(stick, 'hand')
  t.reply('//br sphere stone 4', await P.cmd('//br sphere stone 4', BRUSH_RE, 20000))
  for (let i = 1; i <= 3; i++) {
    if (!P.alive) break
    await P.bot.lookAt(new Vec3(0.5, 231, 0.5), true)
    await sleep(300)
    P.bot.activateItem()
    log(P.name, `brush click ${i}`)
    await sleep(2000)
  }
  t.check('bot still connected after 3 brush clicks', P.alive, P.kick || P.endReason)
  const follow = P.alive ? await P.cmd('//pos1 0,230,0', POS_RE, 10000) : { ok: false, err: 'disconnected', ms: 0 }
  t.reply('follow-up command after brush', follow)
  t.check('follow-up answered within 10s', follow.ok && follow.ms <= 10000, `${follow.ms}ms`)
  // first click targets the top of (0,230,0): everything within distance 3 of it must be stone (also across the chunk corner)
  const r = rng(51); const near = []
  for (let dx = -3; dx <= 3; dx++) for (let dy = -3; dy <= 3; dy++) for (let dz = -3; dz <= 3; dz++) if (dx * dx + dy * dy + dz * dz <= 9) near.push([dx, dy, dz])
  const picks = new Map([[0, [0, 0, 0]], [1, [-1, 0, -1]], [2, [1, 0, 1]], [3, [-1, 0, 1]], [4, [1, 0, -1]], [5, [0, 3, 0]], [6, [-3, 0, 0]], [7, [3, 0, 0]], [8, [0, -3, 0]]])
  while (picks.size < 40) picks.set(picks.size, near[Math.floor(r() * near.length)])
  const items = [...picks.values()].map(([dx, dy, dz]) => ({ x: dx, y: 230 + dy, z: dz, exp: 'stone' }))
  items.push({ x: 7, y: 230, z: 7, exp: 'smooth_stone' }) // control, outside every brush sphere
  if (P.alive) await verify(t, P, 'brush sphere around chunk corner', items, { clientWaitMs: 10000 })
}

const pat6 = (rx, ry, rz) => (rx <= 11 && ry <= 3 && rz <= 11 ? 'gold_block' : rx >= 12 && ry >= 4 && rz >= 12 ? 'diamond_block' : 'iron_block')

async function case6 (t) {
  const P = A; await P.ensure()
  const S = [-12, 260, -60, 11, 267, -37] // 24x8x24
  await P.tp(0, 275, -48)
  await fillBox(t, P, S, 'iron_block', 'base iron')
  await fillBox(t, P, sub(S, [0, 0, 0, 11, 3, 11]), 'gold_block', 'gold part')
  await fillBox(t, P, sub(S, [12, 4, 12, 23, 7, 23]), 'diamond_block', 'diamond part')
  await sleep(1500)
  const copyBot = P.blockPos()
  await selectBox(P, S)
  t.reply('//copy', await P.cmd('//copy', COPY_RE, 60000))
  await P.tp(FAR, 275, -48) // cold, unloaded, different Folia region
  await sleep(3000)
  const off = [P.blockPos()[0] - copyBot[0], P.blockPos()[1] - copyBot[1], P.blockPos()[2] - copyBot[2]]
  const D = [S[0] + off[0], S[1] + off[1], S[2] + off[2], S[3] + off[0], S[4] + off[1], S[5] + off[2]]
  const items = mkItems(D, 48, (x, y, z) => pat6(x - D[0], y - D[1], z - D[2]), 61)
  const h = await P.send('//paste')
  const w = await awaitMatch(P, h, PASTE_RE, items, { maxMs: 120000, graceMs: 10000 })
  t.check('far paste replied', w.tReply !== null, `reply after ${w.tReply}ms`)
  t.check('far paste visible WITHOUT relog (within 10s of reply)', w.tVis !== null, `time-to-visible=${w.tVis === null ? 'never' : w.tVis + 'ms'} (since //paste sent), reply=${w.tReply}ms`)
  await verify(t, P, 'far paste', items, { clientWaitMs: 0 }) // final client view vs relog truth
}

async function case7 (t) {
  const P = A; await P.ensure()
  const b = [FAR - 64, 280, -64, FAR + 63, 311, 63] // 128x32x128
  await P.tp(FAR, 315, 0)
  const rs = await editBox(P, b, '//set glass', SET_RE, 180000)
  t.reply('//set glass 128x32x128', rs)
  if (rs.ok) t.info(`set took ${rs.ms}ms`)
  await verify(t, P, 'large set glass', mkItems(b, 40, () => 'glass', 71), { relog: false, clientWaitMs: 30000 })
  const air = mkItems(b, 40, () => AIRS, 72)
  const h = await P.send('//undo')
  const w = await awaitMatch(P, h, UNDO_RE, air, { maxMs: 65000, graceMs: 60000 })
  t.check('undo reply within 60s', w.tReply !== null && w.tReply <= 60000, `reply=${w.tReply}ms`)
  t.check('undo samples are air within 60s', w.tVis !== null && w.tVis <= 60000, `visible=${w.tVis}ms`)
  await verify(t, P, 'large undo', air, { clientWaitMs: 0 })
}

async function case8 (t) {
  const P = A; await P.ensure()
  const S = [-80, 270, 200, 79, 277, 207] // 160x8x8
  await P.tp(0, 285, 204)
  await fillBox(t, P, S, 'stone', 'strip base')
  await fillBox(t, P, sub(S, [0, 0, 0, 7, 7, 7]), 'gold_block', 'strip left end')
  await fillBox(t, P, sub(S, [152, 0, 0, 159, 7, 7]), 'diamond_block', 'strip right end')
  await fillBox(t, P, sub(S, [76, 0, 0, 83, 7, 7]), 'emerald_block', 'strip middle')
  await sleep(1500)
  const copyBot = P.blockPos()
  await selectBox(P, S)
  t.reply('//copy 160x8x8', await P.cmd('//copy', COPY_RE, 90000))
  await P.tp(2080, 285, 204)
  const destBot = P.blockPos()
  const off = [destBot[0] - copyBot[0], destBot[1] - copyBot[1], destBot[2] - copyBot[2]]
  const D = [S[0] + off[0], S[1] + off[1], S[2] + off[2], S[3] + off[0], S[4] + off[1], S[5] + off[2]]
  t.info(`strip dest ${D}`)
  t.reply('//paste strip', await P.cmd('//paste', PASTE_RE, 180000))
  const pat8 = (rx) => (rx <= 7 ? 'gold_block' : rx >= 152 ? 'diamond_block' : rx >= 76 && rx <= 83 ? 'emerald_block' : 'stone')
  const items = mkItems(D, 120, (x) => pat8(x - D[0]), 81)
  const groups = [D[0] + 8, ctr(D)[0], D[3] - 8].map((ax) => ({ ax, its: items.filter((it) => Math.abs(it.x - ax) <= 48) }))
  const covered = new Set(groups.flatMap((g) => g.its.map((it) => `${it.x},${it.y},${it.z}`)))
  t.check('sample groups cover every sample', covered.size === items.length, `covered=${covered.size}/${items.length}`)
  for (const [i, g] of groups.entries()) await verify(t, P, `strip part ${['left', 'middle', 'right'][i]}`, g.its, { anchor: [g.ax, 285, ctr(D)[2]] })
}

async function case9 (t) {
  const P1 = A; await P1.ensure()
  const P2 = new Player('FaweBravo')
  try {
    await P2.connect(); await P2.loadAround()
    const cxB = Math.round(FAR / 2)
    const plan = (P, cx, big, small) => ({ P, cx, big, small, area: [cx - 48, 240, 302, cx + 47, 255, 397], sm: [cx + 56, 240, 348, cx + 59, 243, 351] })
    const jobs = [plan(P1, 0, 'emerald_block', 'gold_block'), plan(P2, cxB, 'lapis_block', 'redstone_block')]
    await Promise.all(jobs.map((j) => j.P.tp(j.cx, 262, 350)))
    await Promise.all(jobs.map(async (j) => {
      await selectBox(j.P, j.area)
      const h = await j.P.send(`//set ${j.big}`) // not awaited: the follow-up goes out while the big edit is still running
      await j.P.send(`//pos1 ${j.sm[0]},${j.sm[1]},${j.sm[2]}`)
      await j.P.send(`//pos2 ${j.sm[3]},${j.sm[4]},${j.sm[5]}`)
      await j.P.send(`//set ${j.small}`)
      j.r = await j.P.expect(h, SET_RE, 60000, 2)
    }))
    for (const j of jobs) {
      t.reply(`${j.P.name} big+follow-up set replies`, j.r)
      t.check(`${j.P.name} all replies within 60s`, j.r.ok && j.r.ms <= 60000, `${j.r.ms}ms`)
    }
    await Promise.all(jobs.map(async (j) => {
      const items = mkItems(j.area, 40, () => j.big, 91).concat(mkItems(j.sm, 8, () => j.small, 92))
      await verify(t, j.P, `${j.P.name} areas`, items, { clientWaitMs: 15000 })
    }))
  } finally { await P2.quit() }
}

async function case10 (t) {
  const P = A; await P.ensure()
  await rcon(`clear ${P.name} minecraft:wooden_axe`)
  await sleep(1000)
  const h = await P.send('//wand')
  const r = await P.expect(h, WAND_RE, 10000)
  t.reply('//wand', r)
  t.check('//wand reply within 10s', r.ok && r.ms <= 10000, `${r.ms}ms`)
  let axeAt = null
  while (Date.now() - h.t0 < 15000 && axeAt === null) {
    if (P.bot.inventory.items().some((i) => i.name === 'wooden_axe')) axeAt = Date.now() - h.t0
    else await sleep(100)
  }
  t.check('wooden_axe in inventory within 5s of reply', axeAt !== null && axeAt <= (r.ok ? r.ms : 0) + 5000, `axeAt=${axeAt}ms reply=${r.ms}ms`)
}

// //feature and //structure go through the adapter's generateFeature / generateStructure, which run on the
// target's region and capture the placed blocks. Folia keeps that capture state per region; reading it from
// ServerLevel was a NoSuchFieldError on Lecithin.
const FEATURE_RE = /feature created|cannot go here/i
const STRUCTURE_RE = /structure created|failed to generate structure/i
async function case12 (t) {
  const P = A; await P.ensure()
  const G = [-208, 299, -208, -177, 300, -177]
  await P.tp(-192, 312, -192)
  await fillBox(t, P, G, 'dirt', 'generation base dirt')
  await fillBox(t, P, [G[0], 300, G[2], G[3], 300, G[5]], 'grass_block', 'generation grass')
  // features and structures are placed at the player's position (the placement position), so stand on the grass
  await P.tp(-200, 301, -200)
  await sleep(500)
  const rf = await P.cmd('//feature minecraft:oak', FEATURE_RE, 60000)
  t.reply('//feature minecraft:oak', rf)
  t.check('feature placed blocks', rf.ok && /feature created, [1-9]/i.test(rf.line || ''), rf.line || rf.err || '')
  await verify(t, P, 'oak feature trunk', [{ x: -200, y: 301, z: -200, exp: 'oak_log' }], { anchor: [-196, 306, -196] })
  await P.tp(-185, 301, -185)
  await sleep(500)
  const rs = await P.cmd('//structure minecraft:igloo', STRUCTURE_RE, 90000)
  t.reply('//structure minecraft:igloo', rs)
  t.info(`structure reply: ${rs.line || rs.err}`)
}

// A disk clipboard holding a block entity and an entity, restored on rejoin, used to leave its NBT footer
// mapped; on Windows the next //copy then failed with "user-mapped section open".
const COPY_ERR_RE = /please report this error|user-mapped|IOException|could not/i
async function case13 (t) {
  const P = A; await P.ensure()
  const B = [-136, 250, -136, -129, 253, -129]
  await P.tp(-132, 258, -132)
  await fillBox(t, P, B, 'air', 'clipboard area clear')
  await fillBox(t, P, [B[0], B[1], B[2], B[3], B[1], B[5]], 'stone', 'clipboard area floor')
  await sleep(1000)
  await rcon(ow(`setblock -134 251 -134 minecraft:chest{Items:[{Slot:0b,id:"minecraft:emerald",count:3}]}`))
  await rcon(ow(`summon minecraft:armor_stand -131.5 251 -131.5 {CustomName:"FaweRelog"}`))
  await sleep(1500)
  await selectBox(P, B)
  t.reply('//copy -e (chest + armor stand)', await P.cmd('//copy -e', COPY_RE, 60000))
  await P.relog()
  await sleep(3000) // the clipboard is restored from disk on join
  await selectBox(P, B)
  const from = P.chat.length
  const r = await P.cmd('//copy', COPY_RE, 60000)
  const errLine = P.chat.slice(from).find((c) => COPY_ERR_RE.test(c.text))
  t.reply('//copy after rejoin', r)
  t.check('//copy after rejoin has no clipboard file error', r.ok && !errLine, errLine ? errLine.text : 'clean')
}

// The world-native-access path (no chunk queue) is used when the actor's limit has fast-placement: false. Ops get
// the unlimited limit, so this needs a non-op bot with worldedit.* from a permissions plugin and
// limits.default.fast-placement: false in FAWE's config. Enabled with FAWE_E2E_WNA=1 (see README).
async function case14 (t) {
  if (process.env.FAWE_E2E_WNA !== '1') { t.skipped = true; t.info('skipped: set FAWE_E2E_WNA=1 after preparing the server (README)'); return }
  const P3 = new Player('FaweCharlie', { op: false })
  try {
    await P3.ensure()
    const box = [-24, 280, 40, 23, 283, 47] // 48x4x8 over three chunks along x
    await P3.tp(0, 288, 44)
    // 1536 blocks: more than one 1024-change batch, so the repaint of the first batch's chunks is deferred
    t.reply('//set gold_block (native access path)', await editBox(P3, box, '//set gold_block'))
    // repaint check without a relog first (the undo below needs this login's history), then server truth
    await verify(t, P3, 'native access set (client repaint)', mkItems(box, 40, () => 'gold_block', 141), { clientWaitMs: 15000, relog: false })
    // upstream FAWE does not record history for bulk //set in this mode (HistoryExtent has no setBlocks override),
    // so //undo is informational here; clear the area with a second native-access edit instead
    const u = await P3.cmd('//undo', UNDO_RE, 20000)
    t.info(`//undo in native-access mode: ${u.ok ? u.line : u.err} (upstream records no history for bulk sets here)`)
    t.reply('//set air (native access path)', await editBox(P3, box, '//set air'))
    await verify(t, P3, 'native access clear', mkItems(box, 40, () => 'air', 142), { clientWaitMs: 15000 })
  } finally { await P3.quit() }
}

let LOG_OFFSET = 0
async function case11 (t) {
  if (!LOG_PATH) { t.check('FAWE_E2E_LOG is set', false, 'set it or exclude log_check via FAWE_E2E_CASES'); return }
  const fd = fs.openSync(LOG_PATH, 'r')
  let text
  try {
    const size = fs.fstatSync(fd).size
    const start = size < LOG_OFFSET ? 0 : LOG_OFFSET
    if (start === 0 && LOG_OFFSET > 0) t.info('log shrank (rotated?); reading from start')
    const buf = Buffer.alloc(size - start); fs.readSync(fd, buf, 0, buf.length, start)
    text = buf.toString('latin1') // server log may be CP950; only ASCII markers matter
  } finally { fs.closeSync(fd) }
  const lines = text.split(/\r?\n/)
  const COUNT_RE = /ERROR|Exception|Thread failed main thread check|not owned by current region|has not responded|Watchdog|region hop timed out/i
  const FATAL_RE = /Thread failed main thread check|not owned by current region|has not responded|Watchdog|region hop timed out/i
  const FAWE_RE = /fastasyncworldedit|sk89q|ssquadteam/i
  const hits = []; const fatal = []; const faweErr = []
  lines.forEach((ln, i) => {
    if (COUNT_RE.test(ln)) hits.push(`${i + 1}: ${ln.slice(0, 220)}`)
    if (FATAL_RE.test(ln)) fatal.push(`${i + 1}: ${ln.slice(0, 220)}`)
    // a player quitting cancels their queued FAWE work (upstream behaviour); the harness relogs right after edits
    if (/FaweException: Manual cancellation/.test(ln)) return
    if (/ERROR|Exception/.test(ln)) { // the line plus its stack continuation
      let block = ln
      for (let j = i + 1; j < lines.length && j < i + 80 && /^(\s+at |\s+\.\.\. \d+ more|Caused by|\s)/.test(lines[j]) && lines[j] !== ''; j++) block += '\n' + lines[j]
      if (FAWE_RE.test(block)) faweErr.push(`${i + 1}: ${ln.slice(0, 220)}`)
    }
  })
  t.info(`scanned ${lines.length} new log lines; matching lines=${hits.length}`)
  hits.slice(0, 20).forEach((h) => log('log', h))
  t.check('no watchdog / thread-check / region-ownership lines', fatal.length === 0, `count=${fatal.length}`)
  t.check('no ERROR/Exception attributed to FAWE/sk89q/ssquadteam', faweErr.length === 0, `count=${faweErr.length}`)
}

// ---------------------------------------------------------------- runner
const CASES = [
  ['set_replace', case1], ['undo_redo', case2], ['copy_paste_near', case3], ['schematic_nbt', case4], ['brush_boundary', case5],
  ['far_paste_cold', case6], ['large_edit_undo', case7], ['cross_region_paste', case8], ['concurrent', case9], ['wand_give', case10],
  ['generation', case12], ['clipboard_relog', case13], ['wna_path', case14], ['log_check', case11]
]

async function main () {
  if (!PROPS_PATH) { console.error('FAWE_E2E_PROPS (path to server.properties) is required'); return 2 }
  const props = parseProps(PROPS_PATH)
  RCON = { port: Number(props['rcon.port'] || 25575), password: props['rcon.password'] || '', mcPort: Number(props['server-port'] || 25565) }
  if (!RCON.password) { console.error('rcon.password missing in server.properties (enable-rcon=true needed)'); return 2 }
  log('main', `host=${HOST} mc-port=${RCON.mcPort} rcon-port=${RCON.port} FAR=${FAR} version=${VERSION}`)
  if (LOG_PATH) { try { LOG_OFFSET = fs.statSync(LOG_PATH).size } catch (e) { log('main', 'cannot stat FAWE_E2E_LOG: ' + e.message) } }
  const selected = CASES.filter(([name], i) => CASE_FILTER.length === 0 || CASE_FILTER.includes(name) || CASE_FILTER.includes(String(i + 1)))
  if (!selected.length) { console.error('FAWE_E2E_CASES matched nothing'); return 2 }
  const results = []
  A = new Player('FaweAlpha')
  try {
    await A.connect(); await A.loadAround()
    for (const [name, fn] of selected) {
      const t = new T(name)
      log('main', `=== ${name} ===`)
      try { await fn(t) } catch (e) { t.check('no exception', false, (e.stack || e.message).split('\n').slice(0, 3).join(' | ')) }
      results.push(t)
      log('main', `=== ${name}: ${t.ok ? 'PASS' : 'FAIL'} ===`)
    }
  } catch (e) {
    log('main', 'FATAL ' + (e.stack || e.message))
    const t = new T('setup'); t.check('connect main bot', false, e.message); results.push(t)
  } finally { await A.quit() }
  console.log('\n===== SUMMARY =====')
  for (const t of results) console.log(`${t.skipped ? 'SKIP' : t.ok ? 'PASS' : 'FAIL'}  ${t.name.padEnd(20)} ${t.checks.filter((c) => c.ok).length}/${t.checks.length} checks`)
  for (const t of results) for (const c of t.checks.filter((c2) => !c2.ok)) console.log(`  FAILED ${t.name}: ${c.label} :: ${c.detail}`)
  return results.every((t) => t.ok) ? 0 : 1
}

if (require.main === module) {
  process.on('unhandledRejection', (e) => log('main', 'unhandledRejection ' + (e && e.message)))
  setTimeout(() => { console.log('GLOBAL TIMEOUT'); process.exit(3) }, Number(process.env.FAWE_E2E_TOTAL_MS || 2 * 3600 * 1000)).unref()
  main().then((code) => process.exit(code), (e) => { console.error(e); process.exit(2) })
} else {
  module.exports = { rconExec, sampleGrid, parseProps, _setRcon: (r) => { RCON = r } }
}
