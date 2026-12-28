// Node 24. Start with exactly one argument, the public JSON config path.
// Caddy is the trusted TLS/Host boundary. Only its overwritten X-Real-IP counts.
// No request logging. SOC targets contain signatures. Never retry a POST here.
import http from 'node:http'
import { createHash, timingSafeEqual } from 'node:crypto'
import { isIPv4, isIP } from 'node:net'
import { constants, readFileSync, realpathSync, statSync } from 'node:fs'
import { lstat, open, realpath, rename, rm } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { pacer, pieceStore, sendPiece, viewerPlaces } from './viewer-pieces.mjs'

const loopback = '127.0.0.1'
const maxMedia = 16 * 1024 * 1024
const maxJson = 1024 * 1024
const maxHeaders = 16384
const maxStamp = 16384
const maxSites = 8
const maxBindings = 1024 * 1024
// Shorter than the request deadline, so a slow lookup is an explicit 503 refusal.
const stampTimeout = 5000
const batchHeader = 'swarm-postage-batch-id'
const statusPaths = new Set(['/health', '/readiness', '/addresses', '/chainstate', '/peers'])
const batchId = /^[0-9a-f]{64}$/
const stamp = /^\/stamps\/[0-9a-f]{64}$/
const bzz = /^\/bzz\/[0-9a-f]{64}\/$/
const chunk = /^\/chunks\/[0-9a-f]{64}$/
const media = /^\/bzz\?name=(?:init(?:-r[0-9]+)?|segment-[1-9][0-9]*)\.m4s$/
// Lowercase DNS name only: no wildcard, port, path, userinfo or IP address.
// A Handshake ending may hold digits, but the last label is never a number.
const dnsName = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?!0x[0-9a-f]*$)(?=[0-9-]*[a-z])[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const httpsOrigin = new RegExp('^https://' + dnsName.source.slice(1))
const playlist = /^\/bzz\?name=playlist-[0-9]+\.m3u8$/
const siteId = /^[a-z0-9][a-z0-9-]{0,53}$/
const bindingsPath = /^(?:\/[A-Za-z0-9._-]+){2,}$/
const bindingsSchema = 'pirate.bee-proxy-batch-bindings/1'
const bindingsCheckPath = '/pirate-writer/bindings-check'
const bindingsCheckReply = Buffer.from(JSON.stringify({ schema: 'pirate.bee-proxy-bindings-check/1', writable: true }))
const flock = '/usr/bin/flock'
// A reader proves its right and the whole way to this proxy with a piece that no
// node holds. Its reference is the SHA-256 of its bytes, which no Swarm reference is.
const testPiece = Buffer.from('pirate private playback test piece\n')
const testPath = '/bzz/' + createHash('sha256').update(testPiece).digest('hex') + '/'

const validHex = (s, n) => typeof s === 'string' && s.length === n &&
  /^[0-9a-f]+$/.test(s) && !/^0+$/.test(s)
const exactKeys = (v, keys) => v !== null && typeof v === 'object' && !Array.isArray(v) &&
  Object.keys(v).sort().join() === keys

function policy(config) {
  const check = ok => { if (!ok) throw Error('invalid_public_pins') }
  const unique = list => new Set(list).size === list.length
  const batchList = list => Array.isArray(list) && list.every(v => validHex(v, 64)) && unique(list)
  const hostname = v => typeof v === 'string' && v.length <= 253 && dnsName.test(v)
  // Only a host that already holds batches to protect lists any as retained.
  const optional = config !== null && typeof config === 'object' && Object.hasOwn(config, 'retainedBatches')
  // What all viewers together may use of the line. Without it nothing holds them.
  const limited = config !== null && typeof config === 'object' && Object.hasOwn(config, 'viewerMbit')
  check(exactKeys(config, 'batchBindingsFile,deniedBatches,gatewayHost,' +
    (optional ? 'retainedBatches,' : '') + 'sites,' + (limited ? 'viewerMbit,' : '') + 'writerHost'))
  check(!limited || (Number.isSafeInteger(config.viewerMbit) && config.viewerMbit > 0 && config.viewerMbit <= 100000))
  const { batchBindingsFile, deniedBatches, gatewayHost, retainedBatches = [], sites, writerHost } = config
  check(hostname(writerHost) && hostname(gatewayHost) && writerHost !== gatewayHost)
  check(typeof batchBindingsFile === 'string' && batchBindingsFile.length <= 255 &&
    bindingsPath.test(batchBindingsFile) && resolve(batchBindingsFile) === batchBindingsFile)
  check(batchList(deniedBatches) && batchList(retainedBatches))
  const denied = new Set([...retainedBatches, ...deniedBatches])
  check(Array.isArray(sites) && sites.length > 0 && sites.length <= maxSites)
  const credentials = []
  for (const site of sites) {
    const playback = exactKeys(site, 'allowedOrigins,feedOwner,id,playbackHash,serviceHash,serviceIP')
    check(playback || exactKeys(site, 'allowedOrigins,feedOwner,id,serviceHash,serviceIP'))
    check(typeof site.id === 'string' && siteId.test(site.id))
    check(typeof site.serviceIP === 'string' && isIPv4(site.serviceIP))
    check(validHex(site.serviceHash, 64) && !denied.has(site.serviceHash))
    check(validHex(site.feedOwner, 40))
    check(Array.isArray(site.allowedOrigins) && site.allowedOrigins.length > 0 &&
      site.allowedOrigins.every(v => typeof v === 'string' && v.length <= 255 && httpsOrigin.test(v)))
    const { id, serviceIP, serviceHash, playbackHash, feedOwner } = site
    const feed = new RegExp('^/feeds/' + feedOwner + '/[0-9a-f]{64}$')
    credentials.push({
      role: 'writer', id, feedOwner, serviceIP, feed, digest: Buffer.from(serviceHash, 'hex'),
      soc: new RegExp('^/soc/' + feedOwner + '/[0-9a-f]{64}[?]sig=[0-9a-f]{130}$'),
      pool: { active: 0, limit: 16 },
    })
    if (playback) {
      check(validHex(playbackHash, 64) && !denied.has(playbackHash))
      credentials.push({ role: 'playback', serviceIP, feed, digest: Buffer.from(playbackHash, 'hex'),
        pool: { active: 0, limit: 16 } })
    }
  }
  // A shared source IP is fine. A credential identifies exactly one site and role.
  for (const key of ['id', 'feedOwner']) check(unique(sites.map(site => site[key])))
  check(unique(credentials.map(entry => entry.digest.toString('hex'))))
  const origins = sites.flatMap(site => site.allowedOrigins)
  check(unique(origins))
  return {
    writer: writerHost,
    gateway: gatewayHost,
    bindings: batchBindingsFile,
    // No site may spend a retained batch, and a store that names one is corrupt.
    retained: new Set(retainedBatches),
    denied,
    origins: new Set(origins),
    viewerMbit: config.viewerMbit,
    viewers: { active: 0, limit: viewerPlaces(config.viewerMbit) },
    credentials,
  }
}

// Compare every digest, then require the source address of that same site.
function siteFor(header, ip, credentials) {
  if (!/^Bearer [\x21-\x7e]{32,1024}$/.test(header ?? '')) return null
  const digest = createHash('sha256').update(header.slice(7), 'ascii').digest()
  let match = null
  for (const entry of credentials) if (timingSafeEqual(digest, entry.digest)) match = entry
  return match?.serviceIP === ip ? match : null
}

function reject(res, status) {
  if (res.destroyed || res.writableEnded) return
  if (res.headersSent) return res.destroy()
  res.writeHead(status, { connection: 'close', 'content-length': '0' }).end()
}

function parseRange(header) {
  const match = /^bytes=(\d{0,16})-(\d{0,16})$/.exec(header)
  if (!match) return null
  const first = match[1] ? Number(match[1]) : null
  const last = match[2] ? Number(match[2]) : null
  if ([first, last].some(n => n !== null && !Number.isSafeInteger(n)) ||
      (first === null ? !last : last !== null && first > last)) return null
  return { first, last }
}

function playback(req, res, pins) {
  const { headers: h, method, url } = req
  const origin = h.origin
  if (!bzz.test(url) || h.authorization !== undefined ||
      (origin !== undefined && (typeof origin !== 'string' ||
        !pins.origins.has(origin)))) return reject(res, 403)
  res.setHeader('Vary', 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers')
  if (origin !== undefined) {
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Length, Content-Range, ETag')
  }
  if (method === 'OPTIONS') {
    if (origin === undefined || !['GET', 'HEAD'].includes(h['access-control-request-method']) ||
        !/^(?:range)?$/i.test(h['access-control-request-headers'] ?? '')) return reject(res, 403)
    res.writeHead(204, {
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': 'Range', 'Access-Control-Max-Age': '300',
    }).end()
    return
  }
  if (method !== 'HEAD' && method !== 'GET') return reject(res, 405)
  const route = { role: 'viewer', pool: pins.viewers }
  if (h.range !== undefined) {
    route.range = parseRange(h.range)
    if (method !== 'GET' || !route.range) return reject(res, 416)
  }
  return route
}

function routeFor(req, res, pins) {
  const { headers: h, url, method } = req
  if (req.socket.remoteAddress !== loopback || !isIP(h['x-real-ip'] ?? '') ||
      Object.values(req.headersDistinct).some(values => values.length !== 1) ||
      url.length > 512 || !/^\/[!-~]+$/.test(url) || /[%\\#]/.test(url) ||
      ['cookie', 'proxy-authorization', 'content-encoding', 'upgrade', 'trailer'].some(k => k in h))
    return reject(res, 400)
  const post = method === 'POST'
  const encoding = h['transfer-encoding']
  if (encoding !== undefined && (!post || encoding !== 'chunked')) return reject(res, 400)
  if (!post && (h['content-length'] ?? '0') !== '0') return reject(res, 400)
  const host = h.host?.replace(/:443$/, '')
  if (host !== pins.gateway && host !== pins.writer) return reject(res, 421)
  if (Object.keys(h).some(k => k.startsWith('swarm-') &&
      !(host === pins.writer && post && k === batchHeader))) return reject(res, 403)
  if (host === pins.gateway) return playback(req, res, pins)
  const site = siteFor(h.authorization, h['x-real-ip'], pins.credentials)
  if (!site || h.origin !== undefined || h.range !== undefined) return reject(res, 403)

  const route = { role: site.role, pool: site.pool, headers: {}, limit: maxJson }
  if (method === 'GET') {
    if (site.role === 'playback' && url === testPath) return { ...route, test: true }
    if (bzz.test(url)) return { ...route, limit: maxMedia }
    if (site.feed.test(url)) return { ...route, feed: true }
    if (chunk.test(url)) return route
  }
  if (site.role !== 'writer') return reject(res, 403)
  // paidLiveIssuer.getIssuer reads these concurrently, including during reconciliation.
  if (method === 'GET' && (statusPaths.has(url) || stamp.test(url))) return { ...route, json: true }
  if (post && url === bindingsCheckPath) {
    if (encoding !== undefined || (h['content-length'] ?? '0') !== '0') return reject(res, 400)
    if (batchHeader in h) return reject(res, 403)
    return { ...route, site, bindingsCheck: true }
  }
  const batch = h[batchHeader]
  if (!post || !batchId.test(batch ?? '') || pins.denied.has(batch)) return reject(res, 403)
  // Bee verifies the signature against this site's owner, identifier and SOC body.
  const soc = site.soc.test(url)
  const mime = soc ? 'application/octet-stream' : media.test(url) ? 'video/mp4' :
    playlist.test(url) ? 'application/vnd.apple.mpegurl' : null
  if (!mime || h['content-type'] !== mime) return reject(res, 403)
  return { ...route, json: true, uploadLimit: soc ? 4104 : maxMedia,
    batch, site, headers: { 'content-type': mime, [batchHeader]: batch } }
}

// Buffer a complete, bounded upload before Bee can spend any postage.
async function readUpload(req, res, limit) {
  const declared = req.headers['content-length']
  if (Number(declared) > limit) return reject(res, 413)
  // Keep a single bounded allocation even if a chunked sender fragments the body.
  const body = Buffer.alloc(declared === undefined ? limit : Number(declared))
  let size = 0
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    if (size + part.length > body.length) return reject(res, 413)
    part.copy(body, size)
    size += part.length
  }
  if (!size || !req.complete || req.rawTrailers.length ||
      (declared !== undefined && Number(declared) !== size)) return reject(res, 400)
  return body.subarray(0, size)
}

function sendToBee(port, method, path, extra, body, signal) {
  return new Promise((resolve, fail) => {
    const headers = { 'accept-encoding': 'identity', ...extra }
    if (body) headers['content-length'] = String(body.length)
    const upstream = http.request({
      host: loopback, port, method, path, headers,
      agent: false, maxHeaderSize: maxHeaders, signal,
    }, resolve)
    upstream.on('error', fail)
    upstream.end(body)
  })
}

// Ask Bee before every upload. No caching: a batch can expire.
// Returns 0 to proceed, 403 when Bee says no, 503 when Bee gives no clear answer.
async function refuseBatch(port, batch, signal) {
  let reply
  try {
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(stampTimeout)])
    reply = await sendToBee(port, 'GET', '/stamps/' + batch, {}, undefined, bounded)
    if (reply.statusCode === 400 || reply.statusCode === 404) return 403
    if (reply.statusCode !== 200 || (reply.headers['content-encoding'] ?? 'identity') !== 'identity' ||
        !/^application\/json(?:;|$)/i.test(reply.headers['content-type'] ?? '')) return 503
    const parts = []
    let size = 0
    for await (const part of reply) {
      size += part.length
      if (size > maxStamp) return 503
      parts.push(part)
    }
    const seen = JSON.parse(Buffer.concat(parts).toString('utf8'))
    if (seen?.batchID !== batch || typeof seen.exists !== 'boolean' ||
        typeof seen.usable !== 'boolean') return 503
    return seen.exists && seen.usable ? 0 : 403
  } catch {
    return 503
  } finally {
    reply?.destroy()
  }
}

function parseBindings(text, retained) {
  const must = ok => { if (!ok) throw Error('invalid_bindings') }
  const doc = JSON.parse(text)
  // No valid value has whitespace or an escape, so a round trip exposes duplicate keys.
  must(text.replace(/\s/g, '') === JSON.stringify(doc))
  must(exactKeys(doc, 'bindings,schema') && doc.schema === bindingsSchema)
  const { bindings } = doc
  must(bindings !== null && typeof bindings === 'object' && !Array.isArray(bindings))
  for (const [batch, entry] of Object.entries(bindings)) {
    must(batchId.test(batch) && !retained.has(batch))
    must(exactKeys(entry, 'boundAtUtc,feedOwner,site'))
    must(typeof entry.site === 'string' && siteId.test(entry.site) && validHex(entry.feedOwner, 40))
    must(typeof entry.boundAtUtc === 'string' && new Date(entry.boundAtUtc).toISOString() === entry.boundAtUtc)
  }
  return bindings
}

// The first authorized site to upload with a batch owns it, permanently.
// The file is provisioned once, at first installation. A missing file is a lost store,
// not an empty one, so nothing here creates it. Every doubt refuses every paid upload.
function bindingStore(path, retained) {
  const dir = dirname(path)
  const temp = path + '.next'
  const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK } = constants
  const must = ok => { if (!ok) throw Error('bindings_unavailable') }
  const ours = (info, mode) => info.uid === process.geteuid() && (info.mode & 0o7777) === mode
  let held = null // The locked directory. The kernel drops the lock if we die.
  let known = null // What the file holds, as { text, bindings }. We are the only writer.
  let writable = false // Set only by a complete write, cleared by any failed one.
  let replacing = null // The contents a rename is putting in place right now.
  let renames = 0 // Finished renames, so a reader can tell that the file moved under it.
  let closed = false
  let last = Promise.resolve()
  // Batches in the file that a crash could still forget. They stay with their site
  // but may not reach Bee until a complete write, directory sync included, succeeds.
  const unsynced = new Set()

  // One operation at a time in this process.
  const queue = task => (last = last.then(task, task))

  // One process at a time. flock(1) locks the open directory it inherits, and
  // the lock lasts as long as our own descriptor does.
  async function lock() {
    const handle = await open(dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
    try {
      const code = await new Promise((done, fail) => {
        spawn(flock, ['-n', '-x', '3'], { env: {}, timeout: 2000, stdio: ['ignore', 'ignore', 'ignore', handle.fd] })
          .on('error', fail).on('close', done)
      })
      must(code === 0)
      held = handle
    } finally {
      if (held !== handle) await handle.close()
    }
  }

  // Queue only. A crash at any point leaves either the old file or the new one, whole.
  async function write(next, added) {
    writable = false
    try {
      await rm(temp, { force: true })
      const file = await open(temp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
      try {
        await file.writeFile(next.text)
        await file.sync()
      } finally {
        await file.close()
      }
      const moved = rename(temp, path)
      replacing = { text: next.text, settled: moved.catch(() => {}) }
      try {
        await moved
        // The file has changed even if the sync below fails, so record that first.
        known = next
        if (added) unsynced.add(added)
      } finally {
        replacing = null
        renames++
      }
      await held.sync()
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {})
      throw error
    }
    unsynced.clear()
    writable = true
  }

  // Read the file, provided the lock, the directory and the file are all still sound.
  async function inspect() {
    must(!closed)
    const [here, info] = await Promise.all([lstat(dir), held.stat()])
    must(ours(info, 0o700) && here.dev === info.dev && here.ino === info.ino && await realpath(dir) === dir)
    const file = await open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
    try {
      const info = await file.stat()
      must(info.isFile() && ours(info, 0o600) && info.nlink === 1 && info.size <= maxBindings)
      return await file.readFile('utf8')
    } finally {
      await file.close()
    }
  }

  // Queue only, so no rename of ours can be in flight.
  async function load() {
    must(!closed)
    if (!held) await lock()
    const text = await inspect()
    // Contents we did not write are a lost or replaced store until a restart.
    if (known) return must(text === known.text)
    const bindings = parseBindings(text, retained)
    known = { text, bindings }
    // An earlier process may have stopped between its rename and its directory sync.
    // Only write() clears these: a bare sync succeeds even on a read-only filesystem.
    for (const batch of Object.keys(bindings)) unsynced.add(batch)
  }

  // The same proof without waiting in the queue, so a slow disk write for a new batch
  // cannot stall a live stream. Our own rename may land at any point meanwhile: the
  // reader then holds the old file or the new one, never a mixture. A mismatch counts
  // against the store only if no rename of ours can explain it.
  async function intact(signal) {
    for (;;) {
      const before = renames
      const text = await inspect().catch(() => null)
      if (text !== null && (text === known.text || text === replacing?.text)) return
      must(!signal.aborted && (replacing || renames !== before))
      await replacing?.settled
    }
  }

  // Returns 0 to proceed, 403 for another site's batch, and throws on any doubt.
  // With commit, 0 also means the binding is durable on disk.
  async function decide({ batch, site }, signal, commit) {
    const ruling = () => {
      if (!known || !Object.hasOwn(known.bindings, batch)) return null
      const entry = known.bindings[batch]
      return entry.site === site.id && entry.feedOwner === site.feedOwner ? 0 : 403
    }
    // Bindings are never removed or changed, so neither of these answers can go stale.
    const settled = ruling()
    if (settled === 403 || (settled === 0 && !unsynced.has(batch))) {
      await intact(signal)
      return settled
    }
    return queue(async () => {
      must(!signal.aborted) // Abandoned while waiting: no disk work at all.
      await load()
      must(!signal.aborted)
      const ruled = ruling()
      // Write the whole file again: a repeated sync alone can hide an earlier failure.
      if (ruled === 0 && unsynced.has(batch)) await write(known)
      if (ruled !== null) return ruled
      if (!commit) {
        if (!writable) await write(known)
        return 0
      }
      const bindings = { ...known.bindings,
        [batch]: { site: site.id, feedOwner: site.feedOwner, boundAtUtc: new Date().toISOString() } }
      const text = JSON.stringify({ schema: bindingsSchema, bindings }) + '\n'
      must(text.length <= maxBindings)
      await write({ text, bindings }, batch)
      return 0
    })
  }

  function nextFits(site) {
    // Match decide()'s compact JSON and trailing newline for one more batch of this site.
    const base = JSON.stringify({ schema: bindingsSchema, bindings: known.bindings })
    const entry = JSON.stringify({ site: site.id, feedOwner: site.feedOwner, boundAtUtc: new Date().toISOString() })
    const comma = Object.keys(known.bindings).length ? 1 : 0
    return base.length + comma + 67 + entry.length + 1 <= maxBindings
  }

  // Runs in the same queue as binding writes: prove the file is valid, one more
  // entry for this site still fits, and an unchanged durable rewrite succeeds.
  async function probe(site, signal) {
    return queue(async () => {
      must(!signal.aborted)
      await load()
      must(!signal.aborted && nextFits(site))
      await write(known)
      return 0
    })
  }

  // An abandoned request gives its upload slot back at once, even behind a slow write.
  const abandoned = signal => new Promise(done => {
    if (signal.aborted) done(503)
    else signal.addEventListener('abort', () => done(503), { once: true })
  })
  const check = (route, signal, commit) =>
    Promise.race([decide(route, signal, commit).catch(() => 503), abandoned(signal)])
  const verify = (site, signal) =>
    Promise.race([probe(site, signal).catch(() => 503), abandoned(signal)])

  // Lock and prove the store before the first upload.
  queue(async () => {
    await load()
    await write(known)
  }).catch(() => {})
  return {
    check,
    verify,
    close: () => queue(async () => {
      closed = true
      await held?.close()
      held = null
    }),
  }
}

function boundedBytes(limit, expected) {
  let bytes = 0
  return new Transform({
    transform(piece, encoding, done) {
      bytes += piece.length
      if (bytes > limit) return done(Error('response_limit'))
      done(null, piece)
    },
    flush(done) {
      done(expected !== undefined && bytes !== expected ? Error('short_response') : null)
    },
  })
}

async function relay(reply, res, route) {
  const { statusCode: status, headers: h } = reply
  if (status !== 200 && !(route.uploadLimit && status === 201)) {
    // Preserve missing-feed and collision semantics without exposing error text.
    return reject(res, [400, 401, 403, 404, 409, 413, 416, 429, 503].includes(status) ? status : 502)
  }
  if ((h['content-encoding'] ?? 'identity') !== 'identity' ||
      reply.headersDistinct['content-type']?.length > 1) return reject(res, 502)
  const length = h['content-length'] === undefined ? undefined : Number(h['content-length'])
  if (length !== undefined && (!Number.isSafeInteger(length) || length > route.limit)) return reject(res, 502)
  const out = {}
  out['content-type'] = route.json ? 'application/json' : 'application/octet-stream'
  if (route.feed) {
    for (const k of ['swarm-feed-index', 'swarm-feed-index-next']) {
      if (!/^[a-f0-9]{16}$/.test(h[k] ?? '')) return reject(res, 502)
      out[k] = h[k]
    }
  }
  if (length !== undefined) out['content-length'] = String(length)
  res.writeHead(status, out)
  await pipeline(reply, boundedBytes(length ?? route.limit, length), res)
}

// Only the offline tests pass ports. The command line always uses these defaults.
export function startProxy(config, { beePort = 1633, listenPort = 17633 } = {}) {
  const pins = policy(config)
  const store = bindingStore(pins.bindings, pins.retained)
  const pace = pacer(pins.viewerMbit)
  const withPiece = pieceStore((url, signal) => sendToBee(beePort, 'GET', url, {}, undefined, signal))
  async function serve(req, res) {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox")
    const route = routeFor(req, res, pins)
    if (!route) return
    const { pool } = route
    // The player asks again after 503 and gives up after 429.
    if (pool.active >= pool.limit) return reject(res, route.role === 'viewer' ? 503 : 429)
    pool.active++
    const controller = new AbortController()
    const cancel = () => controller.abort()
    res.once('close', cancel)
    const deadline = setTimeout(() => {
      cancel()
      reject(res, 504)
    }, 19000)
    let reply
    try {
      if (route.role === 'viewer') {
        const { signal } = controller
        return await withPiece(req.url, signal, piece =>
          sendPiece(piece, res, { range: route.range, head: req.method === 'HEAD', pace, signal }))
      }
      if (route.test) {
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(testPiece.length) }).end(testPiece)
        return
      }
      if (route.bindingsCheck) {
        const refused = await store.verify(route.site, controller.signal)
        if (refused) return reject(res, refused)
        if (controller.signal.aborted || res.destroyed) return
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(bindingsCheckReply.length) })
          .end(bindingsCheckReply)
        return
      }
      let body
      if (route.uploadLimit) {
        // Refuse early where possible, but bind only a complete, acceptable upload.
        let refused = await store.check(route, controller.signal, false) ||
          await refuseBatch(beePort, route.batch, controller.signal)
        if (refused) return reject(res, refused)
        body = await readUpload(req, res, route.uploadLimit)
        if (!body) return
        refused = await store.check(route, controller.signal, true)
        if (refused) return reject(res, refused)
      }
      if (controller.signal.aborted || res.destroyed) return
      reply = await sendToBee(beePort, req.method, req.url, route.headers, body, controller.signal)
      await relay(reply, res, route)
    } finally {
      clearTimeout(deadline)
      res.off('close', cancel)
      reply?.destroy()
      pool.active--
    }
  }
  const server = http.createServer({
    maxHeaderSize: maxHeaders, headersTimeout: 10000, requestTimeout: 20000,
    connectionsCheckingInterval: 1000, keepAliveTimeout: 5000,
  }, (req, res) => {
    req.on('error', () => res.destroy())
    res.on('error', () => res.destroy())
    serve(req, res).catch(error => reject(res, error?.status ?? 502))
  })
  server.on('close', () => { store.close().catch(() => {}) })
  server.maxHeadersCount = 0 // Retain every duplicate within the byte cap.
  // Preserve the existing viewer, upload and refusal capacity.
  server.maxConnections = 700 + pins.credentials.filter(c => c.role === 'playback').length * 16
  server.setTimeout(25000, socket => socket.destroy())
  server.on('checkContinue', (req, res) => reject(res, 417))
  server.on('checkExpectation', (req, res) => reject(res, 417))
  server.on('clientError', (_, socket) => socket.destroy())
  server.on('upgrade', (_, socket) => socket.destroy())
  server.on('connect', (_, socket) => socket.destroy())
  return server.listen(listenPort, loopback)
}

if (import.meta.main ?? (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  try {
    if (process.argv.length !== 3) throw Error()
    const file = process.argv[2]
    const info = statSync(file)
    if (!info.isFile() || info.size > 16384) throw Error()
    const raw = readFileSync(file, 'utf8')
    const config = JSON.parse(raw)
    // No supported value has whitespace or an escape, so a round trip exposes duplicate keys.
    if (raw.replace(/\s/g, '') !== JSON.stringify(config)) throw Error()
    startProxy(config).on('error', () => {
      console.error('bee_proxy_listener_failed')
      process.exitCode = 1
    })
  } catch {
    console.error('bee_proxy_public_config_required')
    process.exitCode = 1
  }
}
