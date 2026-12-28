// Offline only. Start it with run-offline.sh, which supplies the pinned Node, the
// empty network, a small /tmp/full filesystem and a read-only /tmp/ro one.
// Refuses to run unless loopback is the sole network interface.
// Every token, hash, owner, hostname, origin and batch ID here is synthetic.
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { networkInterfaces } from 'node:os'
import { chmodSync, closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync,
  rmSync, statSync, symlinkSync, writeFileSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

assert(Object.keys(networkInterfaces()).every(name => name === 'lo'), 'run inside bwrap --unshare-net')
const proxyFile = process.env.PROXY_UNDER_TEST ?? fileURLToPath(new URL('./bee-proxy.mjs', import.meta.url))
const { startProxy } = await import(proxyFile)

// Disk faults, by exact path, for the proxy running inside this process. The proxy has
// no hook of its own: its imported open and rename are replaced here. A rule may set
// readOnly (opens fail with EROFS), opens (a counter), opened (runs after an open),
// sync (wraps the handle's sync) and renamed (runs after the rename took effect, before the proxy hears of it).
const rules = new Map()
const real = { open: fsp.open, rename: fsp.rename }
fsp.open = async (path, ...rest) => {
  const rule = rules.get(path)
  if (rule?.readOnly) throw Object.assign(Error('injected'), { code: 'EROFS' })
  const handle = await real.open(path, ...rest)
  if (rule) {
    rule.opens = (rule.opens ?? 0) + 1
    const sync = handle.sync.bind(handle)
    handle.sync = () => rule.sync ? rule.sync(sync) : sync()
    await rule.opened?.()
  }
  return handle
}
fsp.rename = async (from, to) => {
  await real.rename(from, to)
  await rules.get(to)?.renamed?.()
}
syncBuiltinESMExports()
const ruleFor = path => { const rule = {}; rules.set(path, rule); return rule }
// A point where the disk stops until released. Always released when the case ends.
function gate(t) {
  const g = { reached: 0 }
  const open = new Promise(resolve => { g.release = resolve })
  g.wait = () => { g.reached++; return open }
  t.after(() => g.release())
  return g
}
const until = async (what, ready) => {
  for (let i = 0; i < 500 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert(ready(), what)
}
// The disk is still stopped while this waits, so finishing at all means not being queued.
const promptly = work => {
  let timer
  return Promise.race([work, new Promise((_, fail) => { timer = setTimeout(() => fail(Error('stalled')), 4000) })])
    .finally(() => clearTimeout(timer))
}

const host = '127.0.0.1'
const sha = text => createHash('sha256').update(text).digest('hex')
const retained = [sha('retained batch 1'), sha('retained batch 2')]
const hosts = { writerHost: 'writer.example.test', gatewayHost: 'gateway.example.test' }
const hex = (c, n = 64) => c.repeat(n)
const tokens = { a: 'synthetic-site-a-'.repeat(3), b: 'synthetic-site-b-'.repeat(3) }
const siteA = { id: 'site-a', serviceIP: host, serviceHash: sha(tokens.a), feedOwner: hex('a', 40),
  allowedOrigins: ['https://a.example.test', 'https://club.a.example.test'] }
const siteB = { id: 'site-b', serviceIP: host, serviceHash: sha(tokens.b), feedOwner: hex('b', 40),
  allowedOrigins: ['https://b.example.test'] }
const schema = 'pirate.bee-proxy-batch-bindings/1'
const empty = JSON.stringify({ schema, bindings: {} }) + '\n'
// Provision a store by hand, as an operator would. The proxy never creates one.
function provision(text = empty, dir = mkdtempSync('/tmp/bindings-')) {
  const file = dir + '/batch-bindings.json'
  writeFileSync(file, text, { mode: 0o600, flag: 'wx' })
  return file
}
const config = (change = {}) => structuredClone({ batchBindingsFile: '/tmp/unprovisioned/batch-bindings.json',
  ...hosts, deniedBatches: [], retainedBatches: retained, sites: [siteA, siteB], ...change })
// What an outside community writes: nothing retained and nothing denied.
const outside = (change = {}) => { const { retainedBatches, ...rest } = config(change); return rest }
const boundIn = file => JSON.parse(readFileSync(file, 'utf8')).bindings
const entryOf = (site, change) => ({ site: site.id, feedOwner: site.feedOwner, boundAtUtc: '2026-12-22T03:20:00.000Z', ...change })
const storeOf = bindings => JSON.stringify({ schema, bindings }) + '\n'
const batchA = hex('1'), batchB = hex('2'), ref = hex('c')
const longest = 's' + '-9'.repeat(26) + 'z' // 54 characters, the longest site id.
const bzz = '/bzz/' + ref + '/'
const segment = '/bzz?name=segment-1.m4s'
const feedOf = site => '/feeds/' + site.feedOwner + '/' + ref
const socOf = site => '/soc/' + site.feedOwner + '/' + ref + '?sig=' + hex('d', 130)
const writer = (token, extra) => ({ host: hosts.writerHost, 'x-real-ip': host,
  authorization: 'Bearer ' + token, ...extra })
const upload = (token, batch, extra) => writer(token, {
  'content-type': 'video/mp4', ...(batch === undefined ? {} : { 'swarm-postage-batch-id': batch }), ...extra })
const viewer = extra => ({ host: hosts.gatewayHost, 'x-real-ip': '192.0.2.19', ...extra })
const signed = { 'content-type': 'application/octet-stream' }
const parallel = { concurrency: true }

function send(port, path, headers, method = 'GET', body) {
  return new Promise((resolve, fail) => {
    const req = http.request({ host, port, method, path, headers, agent: false,
      signal: AbortSignal.timeout(15000) }, async res => {
      try {
        const parts = []
        for await (const part of res) parts.push(part)
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts).toString() })
      } catch (error) { fail(error) }
    })
    req.on('error', fail)
    req.end(body)
  })
}

const stampBody = (batch, change) => ({ batchID: batch, utilization: 0, usable: true, label: 'recovered',
  depth: 21, bucketDepth: 16, immutableFlag: true, exists: true, batchTTL: 259200, ...change })

// A loopback Bee on an ephemeral port that records every request it receives.
async function rig(t, change = {}) {
  const { make = config, ...rest } = change
  const settings = make({ batchBindingsFile: rest.batchBindingsFile ?? provision(), ...rest })
  const file = settings.batchBindingsFile
  const seen = []
  const stamps = new Map([
    [batchA, {}], [batchB, {}], ...retained.map(id => [id, {}]),
  ])
  const bee = http.createServer(async (req, res) => {
    const parts = []
    for await (const part of req) parts.push(part)
    const { url, method, headers } = req
    seen.push({ url, method, headers, body: Buffer.concat(parts) })
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    if (method === 'POST') {
      if (fixture.dropPosts > 0) { fixture.dropPosts--; return res.socket.destroy() }
      if (fixture.holdPost) await fixture.holdPost
      return res.writeHead(201).end(JSON.stringify({ reference: ref }))
    }
    if (url.startsWith('/stamps/')) {
      const id = url.slice(8), entry = stamps.get(id)
      if (!entry) return res.writeHead(404).end('{"code":404,"message":"issuer does not exist"}')
      if (typeof entry === 'function') return entry(res, id)
      return res.end(JSON.stringify(stampBody(id, entry)))
    }
    if (url.startsWith('/feeds/')) return res.writeHead(200, {
      'Swarm-Feed-Index': hex('0', 16), 'Swarm-Feed-Index-Next': hex('0', 15) + '1' }).end('payload')
    if (url === bzz) {
      res.setHeader('Content-Type', 'video/mp4')
      if (headers.range === 'bytes=0-1') return res.writeHead(206, { 'Content-Range': 'bytes 0-1/4' }).end('ab')
      return res.writeHead(200, { 'Content-Length': '4' }).end('abcd')
    }
    res.end('{"status":"ok"}')
  })
  bee.listen(0, host)
  await once(bee, 'listening')
  const beePort = bee.address().port
  let proxy
  const start = async (now = settings) => {
    proxy = startProxy(now, { beePort, listenPort: 0 })
    proxy.on('request', (req, res) => { fixture.arrived++; res.once('close', () => { fixture.ended++ }) })
    await once(proxy, 'listening')
  }
  const stop = async () => { proxy.closeAllConnections(); proxy.close(); await once(proxy, 'close') }
  t.after(() => { for (const s of [proxy, bee]) { s?.close(); s?.closeAllConnections() } })
  const fixture = { seen, stamps, holdPost: null, dropPosts: 0, arrived: 0, ended: 0, file, settings, beePort,
    port: () => proxy.address().port,
    async restart(now) { await stop(); await start(now) },
    up: (token, batch, path = segment) => fixture.call(path, upload(token, batch), 'POST', 'x').then(x => x.status),
    posts: () => seen.filter(r => r.method === 'POST').length,
    call: (...args) => send(proxy.address().port, ...args),
    async refused(status, ...args) {
      const before = fixture.posts()
      const result = await fixture.call(...args)
      assert.equal(result.status, status)
      assert.equal(result.body, '', 'a refusal never carries detail')
      assert.equal(fixture.posts(), before, 'Bee upload was not called')
    },
  }
  await start()
  return fixture
}

test('bee proxy, offline', parallel, async t => {
  const cases = []
  const it = (name, run) => cases.push(t.test(name, run))

  it('a fresh usable batch uploads media, playlist and feed with no manual step', async t => {
    const r = await rig(t)
    for (const [path, extra] of [[segment, {}], ['/bzz?name=init.m4s', {}], ['/bzz?name=init-r2.m4s', {}],
      ['/bzz?name=playlist-7.m3u8', { 'content-type': 'application/vnd.apple.mpegurl' }], [socOf(siteA), signed]]) {
      const result = await r.call(path, upload(tokens.a, batchA, extra), 'POST', 'fixture bytes')
      assert.equal(result.status, 201)
      assert.equal(JSON.parse(result.body).reference, ref)
      assert.deepEqual(Object.keys(boundIn(r.file)), [batchA])
      const [lookup, post] = r.seen.slice(-2)
      assert.equal(lookup.url, '/stamps/' + batchA)
      assert.equal(post.url, path)
      assert.equal(post.headers['swarm-postage-batch-id'], batchA)
      assert.equal(post.body.toString(), 'fixture bytes')
      for (const { headers } of [lookup, post]) for (const key of ['authorization', 'x-real-ip', 'origin'])
        assert.equal(headers[key], undefined)
    }
  })

  it('a new batch works without a restart and is looked up every time', async t => {
    const r = await rig(t), fresh = hex('5')
    await r.refused(403, segment, upload(tokens.a, fresh), 'POST', 'x')
    assert.deepEqual(boundIn(r.file), {}, 'a batch Bee does not know is not bound')
    r.stamps.set(fresh, {})
    assert.equal((await r.call(segment, upload(tokens.a, fresh), 'POST', 'x')).status, 201)
    r.stamps.set(fresh, { usable: false })
    await r.refused(403, segment, upload(tokens.a, fresh), 'POST', 'x')
  })

  it('both retained batches are refused for both sites, never bound, and Bee is never asked', async t => {
    const r = await rig(t)
    for (const [token, site] of [[tokens.a, siteA], [tokens.b, siteB]]) for (const id of retained)
      for (const [path, extra] of [[segment, {}], [socOf(site), signed]])
        await r.refused(403, path, upload(token, id, extra), 'POST', 'x')
    assert.equal(r.seen.length, 0)
    assert.equal(readFileSync(r.file, 'utf8'), empty)
  })

  it('an extra denied batch in the config is refused too', async t => {
    const r = await rig(t, { deniedBatches: [batchA] })
    await r.refused(403, segment, upload(tokens.a, batchA), 'POST', 'x')
    assert.equal(r.seen.length, 0)
    assert.deepEqual(boundIn(r.file), {})
  })

  it('hostnames come from the config alone: custom ones work and every other one is refused', async t => {
    const names = { writerHost: 'swarm-in.club.example.test', gatewayHost: 'swarm-out.club.example.test' }
    const r = await rig(t, names)
    for (const suffix of ['', ':443']) {
      const put = host => upload(tokens.a, batchA, { host: host + suffix })
      assert.equal((await r.call(segment, put(names.writerHost), 'POST', 'x')).status, 201)
      assert.equal((await r.call(bzz, viewer({ host: names.gatewayHost + suffix }))).status, 200)
      for (const host of [hosts.writerHost, hosts.gatewayHost,
        'club.example.test', 'x.' + names.writerHost, names.writerHost.toUpperCase()]) {
        await r.refused(421, segment, put(host), 'POST', 'x')
        await r.refused(421, bzz, viewer({ host: host + suffix }))
      }
      // Each name keeps its own role.
      await r.refused(403, segment, put(names.gatewayHost), 'POST', 'x')
      await r.refused(403, bzz, viewer({ host: names.writerHost + suffix }))
    }
  })

  it('no batch is retained unless the config says so', async t => {
    // Omitted and empty mean the same.
    for (const change of [{ make: outside }, { retainedBatches: [] }]) {
      const r = await rig(t, change)
      for (const id of retained) {
        r.stamps.set(id, {})
        assert.equal(await r.up(tokens.a, id), 201)
        assert.equal(boundIn(r.file)[id].site, siteA.id)
      }
      await r.restart()
      assert.equal(await r.up(tokens.a, retained[0]), 201, 'its store still loads')
    }
  })

  it('a listed retained batch is refused, and a store that already names it is refused whole', async t => {
    const id = hex('6'), file = provision(storeOf({ [id]: entryOf(siteA) }))
    const r = await rig(t, { batchBindingsFile: file, make: outside })
    r.stamps.set(id, {})
    assert.equal(await r.up(tokens.a, id), 201)
    await r.restart({ ...r.settings, retainedBatches: [id] })
    await r.refused(403, segment, upload(tokens.a, id), 'POST', 'x')
    await r.refused(503, segment, upload(tokens.a, batchA), 'POST', 'x')
  })

  it('an outside config with no store file gets 503, and the proxy never creates one', async t => {
    const dir = mkdtempSync('/tmp/bindings-'), file = dir + '/batch-bindings.json'
    const r = await rig(t, { batchBindingsFile: file, make: outside })
    for (let round = 0; round < 2; round++) {
      await r.refused(503, segment, upload(tokens.a, batchA), 'POST', 'x')
      await r.refused(503, segment, upload(tokens.b, batchB), 'POST', 'x')
      assert(!existsSync(file) && !existsSync(file + '.next'))
      await r.restart()
    }
    provision(empty, dir)
    assert.equal(await r.up(tokens.a, batchA), 201)
  })

  it('eight sites start and the eighth works; nine are refused', async t => {
    const many = count => Array.from({ length: count }, (_, i) => ({ id: 's' + i, serviceIP: host,
      serviceHash: sha('synthetic-many-'.repeat(3) + i), feedOwner: sha('f' + i).slice(0, 40),
      allowedOrigins: ['https://s' + i + '.example.test'] }))
    const r = await rig(t, { make: outside, sites: many(8) })
    assert.equal(await r.up('synthetic-many-'.repeat(3) + 7, batchA), 201)
    assert.equal(boundIn(r.file)[batchA].site, 's7')
    assert.throws(() => startProxy(outside({ sites: many(9) }), { listenPort: 0 }).close(), { message: 'invalid_public_pins' })
  })

  it('one site cannot spend the other site\'s bound batch, in either direction', async t => {
    const r = await rig(t)
    assert.deepEqual([await r.up(tokens.a, batchA), await r.up(tokens.b, batchB)], [201, 201])
    for (const [token, own, foreign, site] of [[tokens.a, batchA, batchB, siteA], [tokens.b, batchB, batchA, siteB]]) {
      await r.refused(403, segment, upload(token, foreign), 'POST', 'x')
      await r.refused(403, socOf(site), upload(token, foreign, signed), 'POST', 'x')
      assert.equal((await r.call(segment, upload(token, own), 'POST', 'x')).status, 201)
    }
  })

  it('a Bee label neither grants nor blocks a batch', async t => {
    const r = await rig(t)
    r.stamps.set(batchA, { label: 'pirate-live:' + siteB.feedOwner })
    r.stamps.set(batchB, { label: undefined })
    assert.deepEqual([await r.up(tokens.a, batchA), await r.up(tokens.a, batchB)], [201, 201])
    assert.equal(await r.up(tokens.b, batchA), 403)
  })

  it('no request through the proxy can label, buy, top up or list batches', async t => {
    const r = await rig(t)
    for (const [method, path] of [['PATCH', '/stamps/' + batchB], ['POST', '/stamps/' + batchB],
      ['POST', '/stamps/1000/21'], ['PATCH', '/stamps/topup/' + batchB + '/1'], ['PUT', '/stamps/' + batchB],
      ['DELETE', '/stamps/' + batchB], ['GET', '/stamps']])
      await r.refused(403, path, upload(tokens.a, batchA, { 'content-length': '0' }), method)
    assert.equal(r.seen.length, 0)
  })

  it('unusable, missing and malformed batches are refused', async t => {
    const r = await rig(t), id = hex('7')
    r.stamps.set(id, { usable: false })
    await r.refused(403, segment, upload(tokens.a, id), 'POST', 'x')
    r.stamps.set(id, { exists: false })
    await r.refused(403, segment, upload(tokens.a, id), 'POST', 'x')
    await r.refused(403, segment, upload(tokens.a, hex('8')), 'POST', 'x')
    const before = r.seen.length
    for (const bad of [undefined, '', 'zz', hex('1', 63), hex('1', 65), hex('A'), hex('g'), '0x' + hex('1'),
      retained[0].toUpperCase(), batchA + '/../' + batchB, batchA + '?x'])
      await r.refused(403, segment, upload(tokens.a, bad), 'POST', 'x')
    await r.refused(400, segment, upload(tokens.a, [batchA, batchB]), 'POST', 'x')
    assert.equal(r.seen.length, before, 'a malformed ID never reaches Bee')
    assert.deepEqual(boundIn(r.file), {}, 'a refused batch is never bound')
  })

  it('every unclear Bee answer is refused without leaking it', async t => {
    const r = await rig(t), id = hex('9')
    const good = JSON.stringify(stampBody(id))
    const answer = (status, body, headers = {}) => res => res.writeHead(status, headers).end(body)
    for (const [status, reply] of [
      [503, answer(500, 'private bee detail')], [503, answer(503, good)], [503, answer(201, good)],
      [503, answer(302, '', { location: '/stamps/' + batchA })], [403, answer(400, 'batch not usable')],
      [503, answer(200, '')], [503, answer(200, 'not json')], [503, answer(200, good.slice(0, -5))],
      [503, answer(200, 'null')], [503, answer(200, '[]')], [503, answer(200, '{}')],
      [503, answer(200, good, { 'content-type': 'text/plain' })], [503, answer(200, good, { 'content-encoding': 'gzip' })],
      [503, answer(200, JSON.stringify(stampBody(batchA)))],
      [503, answer(200, JSON.stringify(stampBody(id, { usable: 'true' })))],
      [503, answer(200, JSON.stringify(stampBody(id, { usable: undefined })))],
      [503, answer(200, JSON.stringify(stampBody(id, { exists: undefined })))],
      [503, answer(200, JSON.stringify(stampBody(id, { pad: 'x'.repeat(20000) })))],
      [503, res => res.socket.destroy()],
    ]) {
      r.stamps.set(id, reply)
      await r.refused(status, segment, upload(tokens.a, id), 'POST', 'x')
    }
    assert.deepEqual(boundIn(r.file), {}, 'no unclear answer binds a batch')
    r.stamps.set(id, answer(200, good))
    assert.equal((await r.call(segment, upload(tokens.a, id), 'POST', 'x')).status, 201)
  })

  it('a silent or stalled Bee lookup ends in a 503 near five seconds', async t => {
    const r = await rig(t), silent = hex('e'), stalled = hex('f')
    r.stamps.set(silent, () => {})
    r.stamps.set(stalled, res => { res.writeHead(200).write('{"batchID":') })
    await Promise.all([silent, stalled].map(async id => {
      const start = Date.now()
      await r.refused(503, segment, upload(tokens.a, id), 'POST', 'x')
      const took = Date.now() - start
      assert(took >= 4900 && took < 9000, 'took ' + took)
    }))
    assert.equal((await r.call(segment, upload(tokens.a, batchA), 'POST', 'x')).status, 201)
  })

  it('an unreachable Bee is refused', async t => {
    // Port 1 is never handed out as an ephemeral port, so no parallel case can own it.
    const proxy = startProxy(config({ batchBindingsFile: provision() }), { beePort: 1, listenPort: 0 })
    await once(proxy, 'listening')
    t.after(() => { proxy.close(); proxy.closeAllConnections() })
    const result = await send(proxy.address().port, segment, upload(tokens.a, batchA), 'POST', 'x')
    assert.deepEqual([result.status, result.body], [503, ''])
  })

  it('two sites on one address work at once with their own token, feed and origins', async t => {
    const r = await rig(t)
    await Promise.all([[tokens.a, batchA, siteA], [tokens.b, batchB, siteB]].flatMap(([token, batch, site]) => [
      r.call(segment, upload(token, batch), 'POST', 'x').then(x => assert.equal(x.status, 201)),
      r.call(socOf(site), upload(token, batch, signed), 'POST', 'x').then(x => assert.equal(x.status, 201)),
      r.call(feedOf(site), writer(token)).then(x => assert.equal(x.body, 'payload')),
      r.call('/stamps/' + batch, writer(token)).then(x => assert.equal(JSON.parse(x.body).batchID, batch)),
      ...site.allowedOrigins.map(async origin => {
        const x = await r.call(bzz, viewer({ origin }))
        assert.deepEqual([x.status, x.body, x.headers['access-control-allow-origin']], [200, 'abcd', origin])
        const pre = await r.call(bzz, viewer({ origin, 'access-control-request-method': 'GET',
          'access-control-request-headers': 'range' }), 'OPTIONS')
        assert.deepEqual([pre.status, pre.headers['access-control-allow-origin']], [204, origin])
      }),
    ]))
  })

  it('a token never reaches the other site\'s feed', async t => {
    const r = await rig(t)
    for (const [token, batch, other] of [[tokens.a, batchA, siteB], [tokens.b, batchB, siteA]]) {
      await r.refused(403, socOf(other), upload(token, batch, signed), 'POST', 'x')
      await r.refused(403, feedOf(other), writer(token))
    }
    assert.equal(r.seen.length, 0)
  })

  it('a token works only from its own site\'s address', async t => {
    const r = await rig(t, { sites: [siteA, { ...siteB, serviceIP: '192.0.2.20' }] })
    await r.refused(403, '/health', writer(tokens.a, { 'x-real-ip': '192.0.2.20' }))
    await r.refused(403, '/health', writer(tokens.b))
    assert.equal(r.seen.length, 0)
    assert.equal((await r.call('/health', writer(tokens.b, { 'x-real-ip': '192.0.2.20' }))).status, 200)
  })

  it('unknown tokens, wrong addresses and unapproved origins are refused', async t => {
    const r = await rig(t)
    for (const headers of [upload('unknown-synthetic-'.repeat(3), batchA), upload(tokens.a + 'x', batchA),
      upload('short', batchA), upload(tokens.a, batchA, { 'x-real-ip': '192.0.2.99' }),
      upload(tokens.a, batchA, { 'x-real-ip': '192.0.2.99', 'x-forwarded-for': host }),
      upload(tokens.a, batchA, { origin: siteA.allowedOrigins[0] })])
      await r.refused(403, segment, headers, 'POST', 'x')
    for (const origin of ['https://other.example.test', 'null', 'http://a.example.test', 'https://a.example.test/',
      'https://a.example.test:444', 'https://a.example.test.invalid', 'https://x.a.example.test']) {
      await r.refused(403, bzz, viewer({ origin }))
      await r.refused(403, bzz, viewer({ origin, 'access-control-request-method': 'GET' }), 'OPTIONS')
    }
    assert.equal(r.seen.length, 0)
  })

  it('a site at its upload limit does not block the other site', async t => {
    const r = await rig(t)
    let release
    r.holdPost = new Promise(resolve => { release = resolve })
    t.after(() => release())
    const reach = async count => {
      for (let i = 0; i < 300 && r.posts() < count; i++) await new Promise(resolve => setTimeout(resolve, 10))
      assert.equal(r.posts(), count)
    }
    const held = Array.from({ length: 16 }, () => r.call(segment, upload(tokens.a, batchA), 'POST', 'x'))
    await reach(16)
    await r.refused(429, segment, upload(tokens.a, batchA), 'POST', 'x')
    const other = r.call(segment, upload(tokens.b, batchB), 'POST', 'x')
    await reach(17)
    release()
    for (const result of await Promise.all([...held, other])) assert.equal(result.status, 201)
    assert.equal((await r.call(segment, upload(tokens.a, batchA), 'POST', 'x')).status, 201)
  })

  it('earlier limits, reads and playback rules still hold', async t => {
    const r = await rig(t)
    for (const path of ['/health', '/readiness', '/addresses', '/chainstate', '/peers', '/chunks/' + ref])
      assert.equal((await r.call(path, writer(tokens.a))).status, 200)
    for (const path of ['/stamps/' + batchA + '?x', '/node', '/wallet', '/bytes', '/health/'])
      await r.refused(403, path, writer(tokens.a))
    await r.refused(413, socOf(siteA), upload(tokens.a, batchA, signed), 'POST', Buffer.alloc(4105))
    await r.refused(413, socOf(siteA), upload(tokens.a, batchA, { ...signed, 'transfer-encoding': 'chunked' }), 'POST', Buffer.alloc(4105))
    await r.refused(400, segment, upload(tokens.a, batchA), 'POST')
    await r.refused(403, segment + '&tag=1', upload(tokens.a, batchA), 'POST', 'x')
    await r.refused(403, segment, upload(tokens.a, batchA, signed), 'POST', 'x')
    await r.refused(403, segment, upload(tokens.a, batchA, { 'swarm-pin': 'true' }), 'POST', 'x')
    await r.refused(421, '/health', writer(tokens.a, { host: 'other.invalid' }))
    await r.refused(403, '/health', viewer())
    await r.refused(403, bzz, viewer({ authorization: 'Bearer ' + tokens.a }))
    await r.refused(400, bzz, viewer({ cookie: 'x=1' }))
    await r.refused(416, bzz, viewer({ range: 'bytes=0-1,3-4' }))
    const part = await r.call(bzz, viewer({ range: 'bytes=0-1' }))
    assert.deepEqual([part.status, part.body, part.headers['content-range']], [206, 'ab', 'bytes 0-1/4'])
    const big = Buffer.alloc(2 * 1024 * 1024, 7)
    assert.equal((await r.call(segment, upload(tokens.a, batchA), 'POST', big)).status, 201)
    assert(r.seen.at(-1).body.equals(big))
  })

  it('only the playback right gets the test piece, and it never reaches the node', async t => {
    const right = 'synthetic-playback-'.repeat(3), piece = 'pirate private playback test piece\n'
    const r = await rig(t, { sites: [{ ...siteA, playbackHash: sha(right) }, siteB] })
    const path = '/bzz/' + sha(piece) + '/', before = r.seen.length
    const reply = await r.call(path, writer(right))
    assert.deepEqual([reply.status, reply.body, r.seen.length], [200, piece, before])
    await r.refused(403, path, writer(right), 'POST', 'x')
    await r.refused(403, path + '?x', writer(right))
    for (const headers of [writer(tokens.a), viewer()]) {
      const seen = r.seen.length
      assert.notEqual((await r.call(path, headers)).body, piece)
      assert(r.seen.length > seen, 'anybody else is answered by the node')
    }
  })

  it('startup refuses every invalid config', () => {
    const site = change => config({ sites: [{ ...siteA, ...change }, siteB] })
    const without = key => { const c = config(); delete c.sites[0][key]; return c }
    const bad = {
      'no bindings file': (({ batchBindingsFile, ...rest }) => rest)(config()),
      'null config': null, 'array config': [], 'no sites': (({ sites, ...rest }) => rest)(config()),
      'no denied list': (({ deniedBatches, ...rest }) => rest)(config()), 'sites not a list': config({ sites: { a: siteA } }),
      'empty sites': config({ sites: [] }), 'null site': config({ sites: [null] }),
      'too many sites': config({ sites: Array.from({ length: 9 }, (_, i) => ({ id: 's' + i, serviceIP: host,
        serviceHash: sha('s' + i), feedOwner: sha('f' + i).slice(0, 40), allowedOrigins: ['https://s' + i + '.example.test'] })) }),
      'old single-site shape': { serviceIP: host, serviceHash: siteA.serviceHash, feedOwner: siteA.feedOwner },
      'leftover batch pin': config({ batch: batchA }), 'unknown site key': site({ batch: batchA }),
      'no writer host': (({ writerHost, ...rest }) => rest)(config()),
      'no gateway host': (({ gatewayHost, ...rest }) => rest)(config()),
      'one name for both': config({ gatewayHost: hosts.writerHost }),
      'config from before hostnames': { batchBindingsFile: '/tmp/x/y', deniedBatches: retained, sites: [siteA] },
      'duplicate id': site({ id: siteB.id }), 'duplicate serviceHash': site({ serviceHash: siteB.serviceHash }),
      'duplicate feedOwner': site({ feedOwner: siteB.feedOwner }),
      'origin shared by two sites': site({ allowedOrigins: siteB.allowedOrigins }),
      'origin repeated in a site': site({ allowedOrigins: ['https://a.example.test', 'https://a.example.test'] }),
      'hash is a denied batch': site({ serviceHash: retained[0] }),
      'bad id': site({ id: 'Site A' }), 'empty id': site({ id: '' }), 'id of 55': site({ id: longest + 'z' }),
      'IPv6 address': site({ serviceIP: '::1' }), 'bad address': site({ serviceIP: '192.0.2.300' }),
      'no origins': site({ allowedOrigins: [] }), 'origins not a list': site({ allowedOrigins: 'https://a.example.test' }),
    }
    for (const key of ['deniedBatches', 'retainedBatches']) for (const [name, v] of Object.entries({ null: null, text: batchA,
      object: {}, prefix: [hex('1', 8)], uppercase: [hex('A')], zero: [hex('0')], duplicate: [batchA, batchA], nested: [[batchA]] }))
      bad[key + ' ' + name] = config({ [key]: v })
    const long = (hex('a', 62) + '.').repeat(4) + 'b' // 253 characters, the longest hostname.
    for (const key of ['writerHost', 'gatewayHost']) {
      for (const v of ['', 'localhost', 'Writer.example.test', '*.example.test', 'w.example.test.', '.example.test', 'w..test',
        'https://w.example.test', 'w.example.test:443', 'w.example.test/', 'u@w.example.test', 'w .example.test', 'w_x.example.test',
        'w.7', 'w.0x1', '-w.example.test', 'w-.example.test', '192.0.2.1', '::1', hex('a') + '.test', long + 'b', 'w.example.test\n',
        null, 7, ['w.example.test']]) bad[key + ' ' + v] = config({ [key]: v })
      startProxy(config({ [key]: long }), { listenPort: 0 }).close()
    }
    // A Handshake ending may hold digits.
    startProxy(config({ writerHost: 'writer.77c', gatewayHost: 'gateway.77c',
      sites: [{ ...siteA, allowedOrigins: ['https://club.77c'] }, siteB] }), { listenPort: 0 }).close()
    for (const v of ['', hex('0'), hex('A'), hex('g'), hex('1', 63), null, 1]) bad['serviceHash ' + v] = site({ serviceHash: v })
    for (const v of ['', hex('0', 40), hex('A', 40), hex('1', 64), null]) bad['feedOwner ' + v] = site({ feedOwner: v })
    for (const v of ['*', 'null', 'http://a.example.test', 'https://a.example.test/', 'https://a.example.test:443',
      'https://*.example.test', 'https://A.example.test', 'https://user@a.example.test', 'https://192.0.2.1',
      'https://localhost', 'https://club.7', 'https://club.0x1', 'https://a..test', 'a.example.test', '', null]) bad['origin ' + v] = site({ allowedOrigins: [v] })
    for (const v of ['', 'batch-bindings.json', './x/y', '/top.json', '/a/../b/c', '/a/./b', '/a//b', '/a/b/', '/a b/c',
      '/a/%2e', '/' + 'a'.repeat(300) + '/b', null, 7, ['/a/b']]) bad['bindings file ' + v] = config({ batchBindingsFile: v })
    for (const key of Object.keys(siteA)) bad['missing ' + key] = without(key)
    for (const [name, value] of Object.entries(bad)) assert.throws(() => {
      startProxy(value, { listenPort: 0 }).close()
    }, name)
    t.diagnostic('invalid configs refused: ' + Object.keys(bad).length)
  })

  it('a site id of 54 characters works in the config and in the store, across a restart', async t => {
    assert.equal(longest.length, 54)
    const r = await rig(t, { sites: [{ ...siteA, id: longest }, siteB] })
    assert.equal(await r.up(tokens.a, batchA), 201)
    assert.equal(boundIn(r.file)[batchA].site, longest)
    await r.restart()
    assert.equal(await r.up(tokens.a, batchA), 201)
    await r.refused(403, segment, upload(tokens.b, batchA), 'POST', 'x')
  })

  it('the command line loads the example config on the real ports and refuses bad files', async t => {
    const dir = mkdtempSync('/tmp/bee-proxy-')
    const example = readFileSync(new URL('./public.json.example', import.meta.url), 'utf8')
    const run = (name, text) => {
      writeFileSync(dir + '/' + name, text)
      const child = spawn(process.execPath, [proxyFile, dir + '/' + name], { stdio: ['ignore', 'pipe', 'pipe'] })
      child.output = ''
      for (const s of [child.stdout, child.stderr]) s.on('data', d => { child.output += d })
      t.after(() => child.kill())
      return child
    }
    const dup = example.replace('"id": "example-a",', '"id": "example-x", "id": "example-a",')
    assert.notEqual(dup, example)
    await Promise.all(Object.entries({
      dup, 'not-json': '{', 'too-big': example + ' '.repeat(16384), old: '{"batch":"' + batchA + '"}',
      unnamed: example.replace(/.*"writerHost".*\n/, ''),
    }).map(async ([name, text]) => {
      const child = run(name, text)
      const [code] = await once(child, 'close')
      assert.deepEqual([code, child.output], [1, 'bee_proxy_public_config_required\n'], name)
    }))
    const live = JSON.parse(example)
    live.batchBindingsFile = provision()
    Object.assign(live, hosts, { retainedBatches: retained })
    live.sites[0].serviceIP = host
    live.sites[0].serviceHash = sha(tokens.a)
    const bee = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json')
      req.resume().on('end', () => req.method === 'POST' ? res.writeHead(201).end('{}') :
        res.end(JSON.stringify(stampBody(req.url.slice(8), {}))))
    }).listen(1633, host)
    await once(bee, 'listening')
    t.after(() => { bee.close(); bee.closeAllConnections() })
    const child = run('good', JSON.stringify(live, null, 2))
    let result
    for (let i = 0; i < 100 && !result; i++) {
      result = await send(17633, segment, upload(tokens.a, batchA), 'POST', 'x').catch(() => null)
      if (!result) await new Promise(resolve => setTimeout(resolve, 50))
    }
    assert.equal(result?.status, 201)
    assert.equal((await send(17633, segment, upload(tokens.a, retained[0]), 'POST', 'x')).status, 403)
    assert.equal(child.output, '', 'nothing is logged')
  })

  // The store: every case below counts Bee uploads as well as checking the status.
  it('two sites racing for one fresh batch: exactly one wins, and the file names it', async t => {
    const r = await rig(t)
    const winners = new Set()
    for (let round = 0; round < 24; round++) {
      const id = sha('race ' + round), before = r.posts()
      r.stamps.set(id, {})
      const order = round % 2 ? [[tokens.a, siteA], [tokens.b, siteB]] : [[tokens.b, siteB], [tokens.a, siteA]]
      const results = await Promise.all(order.map(([token]) => r.up(token, id)))
      assert.deepEqual([...results].sort(), [201, 403])
      assert.equal(r.posts(), before + 1, 'Bee saw only the winner')
      const [token, site] = order[results.indexOf(201)]
      const { boundAtUtc, ...owner } = boundIn(r.file)[id]
      assert.deepEqual(owner, { site: site.id, feedOwner: site.feedOwner })
      assert(Math.abs(Date.now() - Date.parse(boundAtUtc)) < 60000)
      assert.equal(await r.up(token, id), 201)
      winners.add(site.id)
    }
    assert.equal(Object.keys(boundIn(r.file)).length, 24)
    assert.equal(statSync(r.file).mode & 0o7777, 0o600)
    assert(!existsSync(r.file + '.next'))
    t.diagnostic('race winners seen: ' + [...winners].sort())
  })

  it('a crowd of uploads for one fresh batch all go to a single site', async t => {
    const r = await rig(t)
    const results = await Promise.all(Array.from({ length: 24 }, (_, i) => r.up(i % 2 ? tokens.a : tokens.b, batchA)))
    const [odd, even] = [1, 0].map(k => new Set(results.filter((_, i) => i % 2 === k)))
    assert.deepEqual([[...odd], [...even]].sort(), [[201], [403]])
    assert.equal(r.posts(), 12)
  })

  it('the binding is on disk before Bee receives the first byte', async t => {
    const r = await rig(t)
    let release
    r.holdPost = new Promise(resolve => { release = resolve })
    t.after(() => release())
    const first = r.up(tokens.a, batchA)
    for (let i = 0; i < 300 && !r.posts(); i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(r.posts(), 1)
    assert.equal(boundIn(r.file)[batchA].site, siteA.id)
    assert.equal(await r.up(tokens.b, batchA), 403)
    release()
    assert.equal(await first, 201)
  })

  it('an upload refused for its own faults binds nothing', async t => {
    const r = await rig(t)
    await r.refused(400, segment, upload(tokens.a, batchA), 'POST')
    await r.refused(413, socOf(siteA), upload(tokens.a, batchA, signed), 'POST', Buffer.alloc(4105))
    await r.refused(403, segment, upload(tokens.a, batchA, signed), 'POST', 'x')
    assert.deepEqual(boundIn(r.file), {})
    assert.equal(await r.up(tokens.b, batchA), 201)
  })

  it('Bee dropping the first upload leaves the batch with the winner, across a restart', async t => {
    const r = await rig(t)
    r.dropPosts = 1
    assert.equal(await r.up(tokens.a, batchA), 502)
    assert.equal(boundIn(r.file)[batchA].site, siteA.id)
    await r.refused(403, segment, upload(tokens.b, batchA), 'POST', 'x')
    await r.restart()
    await r.refused(403, segment, upload(tokens.b, batchA), 'POST', 'x')
    assert.equal(await r.up(tokens.a, batchA), 201)
  })

  // A second real process on the same store, using the same proxy file.
  async function child(t, settings, beePort) {
    const code = `const { startProxy } = await import(${JSON.stringify(proxyFile)})
      const s = startProxy(${JSON.stringify(settings)}, { beePort: ${beePort}, listenPort: 0 })
      s.on('listening', () => console.log(s.address().port))`
    const process_ = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] })
    t.after(() => process_.kill('SIGKILL'))
    const [line] = await once(process_.stdout, 'data')
    return { port: Number(line), async kill() { process_.kill('SIGKILL'); await once(process_, 'close') } }
  }

  it('a killed process: the binding survives, its lock does not, and overlap is refused', async t => {
    const r = await rig(t, { batchBindingsFile: '/tmp/absent/batch-bindings.json' })
    const settings = config({ batchBindingsFile: provision() })
    const old = await child(t, settings, r.beePort)
    let release
    r.holdPost = new Promise(resolve => { release = resolve })
    t.after(() => release())
    const cut = send(old.port, segment, upload(tokens.a, batchA), 'POST', 'x').then(() => 'finished', () => 'cut off')
    for (let i = 0; i < 1000 && !r.posts(); i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(r.posts(), 1)
    const bytes = readFileSync(settings.batchBindingsFile, 'utf8')
    assert.equal(JSON.parse(bytes).bindings[batchA].site, siteA.id)
    // The new process starts while the old one still holds the store.
    await r.restart(settings)
    for (const [token, id] of [[tokens.a, batchA], [tokens.b, batchA], [tokens.b, batchB]])
      await r.refused(503, segment, upload(token, id), 'POST', 'x')
    assert.equal(readFileSync(settings.batchBindingsFile, 'utf8'), bytes)
    await old.kill()
    assert.equal(await cut, 'cut off')
    release()
    // No restart and no lock cleanup is needed once the old process is gone.
    await r.refused(403, segment, upload(tokens.b, batchA), 'POST', 'x')
    assert.equal(await r.up(tokens.a, batchA), 201)
    assert.equal(await r.up(tokens.b, batchB), 201)
  })

  it('a leftover partial write from a crash is discarded, never read', async t => {
    const file = provision(storeOf({ [batchA]: entryOf(siteA) }))
    writeFileSync(file + '.next', '{"schema":"pirate.bee', { mode: 0o600 })
    const r = await rig(t, { batchBindingsFile: file })
    await r.refused(403, segment, upload(tokens.b, batchA), 'POST', 'x')
    assert.deepEqual([await r.up(tokens.a, batchA), await r.up(tokens.b, batchB)], [201, 201])
    assert(!existsSync(file + '.next'))
  })

  it('rotating a site\'s token keeps its batches and gives nothing to the other site', async t => {
    const r = await rig(t), next = 'synthetic-rotated-a-'.repeat(3)
    assert.equal(await r.up(tokens.a, batchA), 201)
    const bytes = readFileSync(r.file, 'utf8')
    for (const secret of [tokens.a, siteA.serviceHash]) assert(!bytes.includes(secret))
    await r.restart({ ...r.settings, sites: [{ ...siteA, serviceHash: sha(next) }, siteB] })
    await r.refused(403, segment, upload(tokens.a, batchA), 'POST', 'x')
    await r.refused(403, segment, upload(tokens.b, batchA), 'POST', 'x')
    assert.equal(await r.up(next, batchA), 201)
    assert.equal(readFileSync(r.file, 'utf8'), bytes)
  })

  it('a batch of a retired or partly matching site stays closed to everyone', async t => {
    const retired = { id: 'site-old', feedOwner: hex('e', 40) }
    const [c, d, e] = ['c', 'd', 'e'].map(v => hex(v))
    const r = await rig(t, { batchBindingsFile: provision(storeOf({ [c]: entryOf(retired),
      [d]: entryOf(siteA, { feedOwner: siteB.feedOwner }), [e]: entryOf(siteA, { site: siteB.id }) })) })
    for (const id of [c, d, e]) {
      r.stamps.set(id, {})
      for (const token of [tokens.a, tokens.b]) await r.refused(403, segment, upload(token, id), 'POST', 'x')
    }
    assert.equal(await r.up(tokens.a, batchA), 201)
  })

  // Neither site may upload anything: not a bound batch, not a fresh one.
  const shut = async r => {
    const before = r.seen.length
    for (const [token, id] of [[tokens.a, batchA], [tokens.b, batchA], [tokens.b, batchB]])
      await r.refused(503, segment, upload(token, id), 'POST', 'x')
    for (const id of retained) await r.refused(403, segment, upload(tokens.a, id), 'POST', 'x')
    assert.equal(r.seen.length, before, 'Bee was not contacted')
    assert.equal((await r.call(bzz, viewer())).status, 200, 'playback continues')
  }
  const bound = storeOf({ [batchA]: entryOf(siteA) })

  it('a missing store at startup is a lost store: 503, and nothing creates it', async t => {
    const dir = mkdtempSync('/tmp/bindings-'), file = dir + '/batch-bindings.json'
    const r = await rig(t, { batchBindingsFile: file })
    await shut(r)
    assert(!existsSync(file) && !existsSync(file + '.next'))
    await shut(await rig(t, { batchBindingsFile: '/tmp/no-such-dir/batch-bindings.json' }))
    assert(!existsSync('/tmp/no-such-dir'))
    provision(empty, dir)
    assert.equal(await r.up(tokens.a, batchA), 201)
  })

  it('every corrupt store is refused at startup and left as it was', async t => {
    const one = change => storeOf({ [batchA]: entryOf(siteA, change) })
    const bad = {
      empty: '', 'not json': 'x', truncated: bound.slice(0, -4), null: 'null', array: '[]', object: '{}',
      'wrong schema': empty.replace('/1"', '/2"'), 'no bindings': JSON.stringify({ schema }),
      'bindings list': JSON.stringify({ schema, bindings: [] }), 'bindings null': JSON.stringify({ schema, bindings: null }),
      'extra top key': JSON.stringify({ schema, bindings: {}, more: 1 }),
      'duplicate batch': bound.replace('"bindings":{', '"bindings":{"' + batchA + '":' + JSON.stringify(entryOf(siteB)) + ','),
      'retained 1': storeOf({ [retained[0]]: entryOf(siteA) }), 'retained 2': storeOf({ [retained[1]]: entryOf(siteA) }),
      'short batch': storeOf({ [hex('1', 63)]: entryOf(siteA) }), 'uppercase batch': storeOf({ [hex('A')]: entryOf(siteA) }),
      'null entry': storeOf({ [batchA]: null }), 'extra entry key': one({ serviceHash: siteA.serviceHash }),
      'bad site': one({ site: 'Site A' }), 'site of 55': one({ site: longest + 'z' }), 'missing site': one({ site: undefined }), 'bad owner': one({ feedOwner: hex('a', 39) }),
      'missing owner': one({ feedOwner: undefined }), 'missing time': one({ boundAtUtc: undefined }),
      'time not ISO': one({ boundAtUtc: 'yesterday' }), 'time without zone': one({ boundAtUtc: '2026-12-22T03:20:00' }),
      'impossible time': one({ boundAtUtc: '2026-02-30T03:20:00.000Z' }), 'numeric time': one({ boundAtUtc: 1 }),
      'too big': empty + ' '.repeat(1024 * 1024),
    }
    await Promise.all(Object.entries(bad).map(async ([name, text]) => {
      const file = provision(text)
      await shut(await rig(t, { batchBindingsFile: file })).catch(error => { throw Error(name, { cause: error }) })
      assert.equal(readFileSync(file, 'utf8'), text, name)
    }))
    t.diagnostic('corrupt stores refused: ' + Object.keys(bad).length)
  })

  it('a store with the wrong type, mode or path is refused at startup', async t => {
    const cases = {
      'file 0644': f => chmodSync(f, 0o644), 'file 0640': f => chmodSync(f, 0o640), 'file 0400': f => chmodSync(f, 0o400),
      'file unreadable': f => chmodSync(f, 0), 'directory 0755': f => chmodSync(dirname(f), 0o755),
      'directory 0750': f => chmodSync(dirname(f), 0o750),
      symlink: f => { renameSync(f, f + '.real'); symlinkSync(f + '.real', f) },
      'dangling symlink': f => { rmSync(f); symlinkSync(f + '.gone', f) },
      'hard link': f => linkSync(f, f + '.other'), 'a directory': f => { rmSync(f); mkdirSync(f, { mode: 0o600 }) },
    }
    await Promise.all(Object.entries(cases).map(async ([name, harm]) => {
      const file = provision(bound)
      harm(file)
      await shut(await rig(t, { batchBindingsFile: file })).catch(error => { throw Error(name, { cause: error }) })
    }))
    for (const parent of ['', '/deep']) { // The store directory itself, then an ancestor of it.
      const base = mkdtempSync('/tmp/bindings-')
      mkdirSync(base + '/real/deep', { recursive: true, mode: 0o700 })
      provision(bound, base + '/real' + parent)
      symlinkSync(base + '/real', base + '/link')
      await shut(await rig(t, { batchBindingsFile: base + '/link' + parent + '/batch-bindings.json' }))
    }
    t.diagnostic('unsafe stores refused: ' + (Object.keys(cases).length + 2))
  })

  it('a store lost, damaged or rolled back while running is refused until restored', async t => {
    const r = await rig(t)
    assert.equal(await r.up(tokens.a, batchA), 201)
    const good = readFileSync(r.file, 'utf8')
    const put = text => writeFileSync(r.file, text, { mode: 0o600 })
    for (const [harm, mend] of [
      [() => rmSync(r.file), () => put(good)], [() => put('{'), () => put(good)],
      [() => put(empty), () => put(good)], [() => put(good.replaceAll('site-a', 'site-b')), () => put(good)],
      [() => chmodSync(r.file, 0o644), () => chmodSync(r.file, 0o600)], [() => chmodSync(r.file, 0), () => chmodSync(r.file, 0o600)],
      [() => chmodSync(dirname(r.file), 0o500), () => chmodSync(dirname(r.file), 0o700)],
      [() => renameSync(dirname(r.file), dirname(r.file) + '.moved'), () => renameSync(dirname(r.file) + '.moved', dirname(r.file))],
    ]) {
      harm()
      await shut(r)
      mend()
      assert.equal(await r.up(tokens.a, batchA), 201)
      await r.refused(403, segment, upload(tokens.b, batchA), 'POST', 'x')
    }
  })

  let fullDisk = Promise.resolve()
  const onFullDisk = work => {
    const run = fullDisk.then(work, work)
    fullDisk = run.catch(() => {})
    return run
  }

  it('a full disk refuses new bindings while keeping already-bound streams alive, and retries without restart', t => onFullDisk(async () => {
    const dir = mkdtempSync('/tmp/full/bindings-')
    const r = await rig(t, { batchBindingsFile: provision(bound, dir) })
    assert.equal(await r.up(tokens.a, batchA), 201)
    const filler = openSync('/tmp/full/filler', 'w')
    try {
      assert.throws(() => { for (;;) writeSync(filler, Buffer.alloc(4096)) }, { code: 'ENOSPC' })
      // New binding fails closed with 503 and sends nothing to Bee.
      await r.refused(503, segment, upload(tokens.b, batchB), 'POST', 'x')
      // Already-bound active broadcast keeps uploading; another site is still refused 403.
      assert.equal(await r.up(tokens.a, batchA), 201)
      await r.refused(403, segment, upload(tokens.b, batchA), 'POST', 'x')
      assert.deepEqual(boundIn(r.file), JSON.parse(bound).bindings)
    } finally {
      // Free space returns: next attempt retries the write automatically without a restart.
      closeSync(filler)
      rmSync('/tmp/full/filler', { force: true })
    }
    assert.equal(await r.up(tokens.a, batchB), 201)
    assert.equal(boundIn(r.file)[batchB].site, siteA.id)
    await r.refused(403, segment, upload(tokens.b, batchB), 'POST', 'x')
  }))

  // The sync that must not be taken as proof that the store can be written.
  const bareSync = async dir => {
    const handle = await fsp.open(dir, 'r')
    try { await handle.sync() } finally { await handle.close() }
  }

  it('starting on a really read-only store refuses even a bound batch, though a bare directory sync succeeds', async t => {
    assert.equal(boundIn('/tmp/ro/batch-bindings.json')[batchA].site, siteA.id)
    assert.throws(() => writeFileSync('/tmp/ro/probe', 'x'), { code: 'EROFS' })
    await bareSync('/tmp/ro')
    const r = await rig(t, { batchBindingsFile: '/tmp/ro/batch-bindings.json' })
    for (let round = 0; round < 3; round++) {
      await r.refused(503, segment, upload(tokens.a, batchA), 'POST', 'x')
      await r.refused(503, segment, upload(tokens.b, batchB), 'POST', 'x')
      await r.refused(403, segment, upload(tokens.b, batchA), 'POST', 'x')
    }
    assert.equal((await r.call(bzz, viewer())).status, 200, 'playback continues')
  })

  it('a store turning read-only keeps live streams until a restart, which holds them until it is writable', async t => {
    const file = provision(bound), next = ruleFor(file + '.next')
    const r = await rig(t, { batchBindingsFile: file })
    assert.equal(await r.up(tokens.a, batchA), 201)
    next.readOnly = true
    await r.refused(503, segment, upload(tokens.b, batchB), 'POST', 'x')
    assert.equal(await r.up(tokens.a, batchA), 201, 'no restart: the live stream continues')
    await r.restart()
    await bareSync(dirname(file))
    for (let round = 0; round < 3; round++) {
      await r.refused(503, segment, upload(tokens.a, batchA), 'POST', 'x')
      await r.refused(403, segment, upload(tokens.b, batchA), 'POST', 'x')
    }
    assert.equal(readFileSync(file, 'utf8'), bound)
    next.readOnly = false
    assert.equal(await r.up(tokens.a, batchA), 201, 'it recovers with no further restart')
    assert.equal(await r.up(tokens.b, batchB), 201)
    await r.refused(403, segment, upload(tokens.b, batchA), 'POST', 'x')
  })

  it('a store at its size limit refuses the next binding', async t => {
    const room = 1024 * 1024 - bound.length
    const r = await rig(t, { batchBindingsFile: provision(bound.trimEnd() + ' '.repeat(room) + '\n') })
    assert.equal(await r.up(tokens.a, batchA), 201)
    const each = bound.length - empty.length + 1
    const fit = Math.floor((1024 * 1024 - empty.length + 1) / each)
    const text = storeOf(Object.fromEntries(Array.from({ length: fit }, (_, i) => [sha('n' + i), entryOf(siteA)])))
    assert(text.length <= 1024 * 1024 && text.length + each > 1024 * 1024)
    t.diagnostic('bindings that fit: ' + fit)
    const full = await rig(t, { batchBindingsFile: provision(text) })
    await full.refused(503, segment, upload(tokens.a, batchA), 'POST', 'x')
    assert.equal(readFileSync(full.file, 'utf8'), text)
  })

  // The proxy learns of a failed directory sync only after the new file is in place.
  it('a directory sync failing after the rename holds back only the new batch, with no restart', async t => {
    const file = provision(bound)
    let failing = false, failures = 0
    ruleFor(dirname(file)).sync = async sync => {
      if (failing) { failures++; throw Object.assign(Error('injected'), { code: 'EIO' }) }
      return sync()
    }
    const r = await rig(t, { batchBindingsFile: file })
    assert.equal(await r.up(tokens.a, batchA), 201)
    failing = true
    await r.refused(503, segment, upload(tokens.a, batchB), 'POST', 'x')
    assert.equal(failures, 1)
    assert.equal(boundIn(file)[batchB].site, siteA.id, 'the rename itself took effect')
    const fresh = hex('5')
    r.stamps.set(fresh, {})
    for (let round = 0; round < 3; round++) {
      assert.equal(await r.up(tokens.a, batchA), 201, 'the live stream continues')
      await r.refused(403, segment, upload(tokens.b, batchA), 'POST', 'x')
      await r.refused(403, segment, upload(tokens.b, batchB), 'POST', 'x')
      await r.refused(503, segment, upload(tokens.a, batchB), 'POST', 'x')
      await r.refused(503, segment, upload(tokens.b, fresh), 'POST', 'x')
    }
    assert(failures > 1, 'each attempt retried the disk')
    assert.deepEqual(Object.keys(boundIn(file)).sort(), [batchA, batchB])
    failing = false
    assert.equal(await r.up(tokens.a, batchB), 201)
    await r.refused(403, segment, upload(tokens.b, batchB), 'POST', 'x')
    assert.deepEqual([await r.up(tokens.b, fresh), await r.up(tokens.a, batchA)], [201, 201])
  })

  it('a restart does not turn an unsynced binding into a durable one', async t => {
    const file = provision(bound)
    let failing = false
    ruleFor(dirname(file)).sync = async sync => { if (failing) throw Error('injected'); return sync() }
    const r = await rig(t, { batchBindingsFile: file })
    assert.equal(await r.up(tokens.a, batchA), 201)
    failing = true
    await r.refused(503, segment, upload(tokens.a, batchB), 'POST', 'x')
    await r.restart(r.settings)
    await r.refused(503, segment, upload(tokens.a, batchB), 'POST', 'x')
    await r.refused(403, segment, upload(tokens.b, batchB), 'POST', 'x')
    failing = false
    assert.deepEqual([await r.up(tokens.a, batchB), await r.up(tokens.a, batchA)], [201, 201])
  })

  it('50 abandoned uploads behind a slow disk write neither stall a live stream nor touch the disk', async t => {
    const file = provision(bound)
    const store = ruleFor(file), next = ruleFor(file + '.next')
    const r = await rig(t, { batchBindingsFile: file })
    assert.equal(await r.up(tokens.a, batchA), 201)
    const disk = gate(t)
    next.sync = async sync => { await disk.wait(); return sync() }
    const slow = r.up(tokens.b, batchB)
    await until('the slow write started', () => disk.reached === 1)
    const before = { writes: next.opens, posts: r.posts() }
    // From the live stream's own site, in waves, because a site has 16 upload slots.
    let sent = 0
    for (const wave of [15, 15, 15, 5]) {
      const [arrived, ended] = [r.arrived, r.ended]
      const requests = Array.from({ length: wave }, () => {
        const id = sha('abandoned ' + sent++)
        r.stamps.set(id, {})
        const req = http.request({ host, port: r.port(), method: 'POST', path: segment,
          headers: upload(tokens.a, id), agent: false })
        req.on('error', () => {})
        req.on('response', res => { req.answered = res.statusCode; res.resume() })
        req.end('x')
        return req
      })
      await until('the wave arrived', () => r.arrived === arrived + wave)
      assert.equal(await promptly(r.up(tokens.a, batchA)), 201, 'the live stream passes the waiting wave')
      for (const req of requests) { assert.equal(req.answered, undefined); req.destroy() }
      await until('the wave was abandoned', () => r.ended >= ended + wave + 1)
    }
    assert.equal(sent, 50)
    // All of this happens with the disk still stopped.
    const start = Date.now()
    for (let i = 0; i < 5; i++) assert.equal(await promptly(r.up(tokens.a, batchA)), 201)
    t.diagnostic('five live uploads behind a stopped disk took ' + (Date.now() - start) + ' ms')
    await promptly(r.refused(403, segment, upload(tokens.b, batchA), 'POST', 'x'))
    for (const [harm, mend] of [[() => renameSync(file, file + '.away'), () => renameSync(file + '.away', file)],
      [() => chmodSync(file, 0o644), () => chmodSync(file, 0o600)],
      [() => writeFileSync(file, empty), () => writeFileSync(file, bound)]]) {
      harm()
      await promptly(r.refused(503, segment, upload(tokens.a, batchA), 'POST', 'x'))
      mend()
      assert.equal(await promptly(r.up(tokens.a, batchA)), 201)
    }
    assert.equal(r.posts(), before.posts + 4 + 5 + 3)
    assert.equal(next.opens, before.writes, 'nothing else was written')
    const reads = store.opens
    disk.release()
    assert.equal(await slow, 201)
    // This one queues behind all 50, so by its answer every one of them has had its turn.
    const fresh = hex('5')
    r.stamps.set(fresh, {})
    assert.equal(await r.up(tokens.b, fresh), 201)
    assert.equal(store.opens, reads + 2, 'the abandoned uploads did not even read the store')
    assert.equal(next.opens, before.writes + 1)
    assert.deepEqual(Object.keys(boundIn(file)).sort(), [batchA, batchB, fresh].sort())
  })

  it('a live stream survives a rename landing at any point of its own check', async t => {
    const file = provision(bound)
    const store = ruleFor(file)
    const r = await rig(t, { batchBindingsFile: file })
    assert.equal(await r.up(tokens.a, batchA), 201)
    // The new file is in place, but the proxy has not heard back yet.
    const renamed = gate(t)
    store.renamed = renamed.wait
    const first = r.up(tokens.b, batchB)
    await until('the rename landed', () => renamed.reached === 1)
    assert.equal(boundIn(file)[batchB].site, siteB.id)
    assert.equal(await promptly(r.up(tokens.a, batchA)), 201)
    renamed.release()
    assert.equal(await first, 201)
    store.renamed = undefined
    // The stream has the old file open while a rename replaces it, so its link count is 0.
    const opened = gate(t), fresh = hex('5')
    r.stamps.set(fresh, {})
    store.opened = () => { store.opened = undefined; return opened.wait() }
    const live = r.up(tokens.a, batchA)
    await until('the old file is open', () => opened.reached === 1)
    assert.equal(await r.up(tokens.b, fresh), 201)
    opened.release()
    assert.equal(await live, 201)
    // And without staging: a stream running through 40 real renames.
    let binding = true, uploads = 0
    const stream = (async () => {
      for (; binding; uploads++) assert.equal(await r.up(tokens.a, batchA), 201)
    })()
    for (let i = 0; i < 40; i++) {
      const id = sha('rename ' + i)
      r.stamps.set(id, {})
      assert.equal(await r.up(tokens.b, id), 201)
    }
    binding = false
    await stream
    t.diagnostic('live uploads during 40 renames: ' + uploads)
  })

  it('the bindings check proves a real durable rewrite, room for the next entry and auth, and refuses read-only, full and corrupt stores', async t => {
    const checkPath = '/pirate-writer/bindings-check'
    const checkCall = (r, token, extra) => r.call(checkPath, writer(token, { 'content-length': '0', ...extra }), 'POST')
    const r = await rig(t, { batchBindingsFile: provision(bound) })
    assert.equal(await r.up(tokens.a, batchA), 201)
    const before = statSync(r.file).ino
    const ok = await checkCall(r, tokens.a)
    assert.equal(ok.status, 200)
    assert.deepEqual(JSON.parse(ok.body), { schema: 'pirate.bee-proxy-bindings-check/1', writable: true })
    assert.equal(readFileSync(r.file, 'utf8'), bound)
    assert.notEqual(statSync(r.file).ino, before, 'check rewrote the file durably')
    assert.equal(r.seen.filter(entry => entry.url === checkPath).length, 0)
    await r.refused(403, checkPath, writer(tokens.a), 'GET')
    await r.refused(403, checkPath, upload(tokens.a, batchA, { 'content-length': '0' }), 'POST')
    await r.refused(400, checkPath, writer(tokens.a, { 'content-length': '1' }), 'POST', 'x')
    await r.refused(403, checkPath, viewer({ 'content-length': '0' }), 'POST')

    // Read-only mount fails with 503.
    const ro = await rig(t, { batchBindingsFile: '/tmp/ro/batch-bindings.json' })
    await ro.refused(503, checkPath, writer(tokens.a, { 'content-length': '0' }), 'POST')

    // Full disk fails with 503, keeps bound uploads alive, and recovers once space returns.
    await onFullDisk(async () => {
      const fullDir = mkdtempSync('/tmp/full/check-')
      const fullRig = await rig(t, { batchBindingsFile: provision(bound, fullDir) })
      assert.equal((await checkCall(fullRig, tokens.a)).status, 200)
      const filler = openSync('/tmp/full/check-filler', 'w')
      try {
        assert.throws(() => { for (;;) writeSync(filler, Buffer.alloc(4096)) }, { code: 'ENOSPC' })
        await fullRig.refused(503, checkPath, writer(tokens.a, { 'content-length': '0' }), 'POST')
        assert.equal(await fullRig.up(tokens.a, batchA), 201)
      } finally {
        closeSync(filler)
        rmSync('/tmp/full/check-filler', { force: true })
      }
      assert.equal((await checkCall(fullRig, tokens.a)).status, 200)
    })

    // Store at its 1 MiB limit refuses the check even though the existing file is valid.
    const each = bound.length - empty.length + 1
    const fit = Math.floor((1024 * 1024 - empty.length + 1) / each)
    const atLimit = storeOf(Object.fromEntries(Array.from({ length: fit }, (_, i) => [sha('lim' + i), entryOf(siteA)])))
    const limitRig = await rig(t, { batchBindingsFile: provision(atLimit) })
    await limitRig.refused(503, checkPath, writer(tokens.a, { 'content-length': '0' }), 'POST')
    assert.equal(readFileSync(limitRig.file, 'utf8'), atLimit)

    // Failed directory sync fails the check and recovers once sync succeeds.
    const syncFile = provision(bound)
    let failSync = false
    ruleFor(dirname(syncFile)).sync = async sync => { if (failSync) throw Object.assign(Error('injected'), { code: 'EIO' }); return sync() }
    const syncRig = await rig(t, { batchBindingsFile: syncFile })
    assert.equal((await checkCall(syncRig, tokens.a)).status, 200)
    failSync = true
    await syncRig.refused(503, checkPath, writer(tokens.a, { 'content-length': '0' }), 'POST')
    failSync = false
    assert.equal((await checkCall(syncRig, tokens.a)).status, 200)
  })

  await Promise.all(cases)
})
