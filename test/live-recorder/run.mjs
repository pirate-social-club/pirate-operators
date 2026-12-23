// Side branch only. The start options of our own Live test. Own local page only. VISIBLE=1 opens a window.
import fs from 'node:fs'
import http from 'node:http'
import {join} from 'node:path'
import {chromium} from '../../apps/web/node_modules/playwright-core/index.mjs'
const X = process.env.OUT, visible = process.env.VISIBLE === '1'
const FLAGS = ['--mute-audio', '--autoplay-policy=no-user-gesture-required', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding', '--disable-background-networking', '--disable-component-update', '--disable-sync']
const CAMERA = ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']
const server = http.createServer((q, r) => q.url === '/page.js' ? r.writeHead(200, {'content-type': 'text/javascript'}).end(fs.readFileSync(join(X, 'page.js')))
  : r.writeHead(200, {'content-type': 'text/html'}).end('<!doctype html><title>x</title><script type=module src=/page.js></script>'))
await new Promise(r => server.listen(0, '127.0.0.1', r))
const site = `http://127.0.0.1:${server.address().port}/`, profile = fs.mkdtempSync(join(X, 'profile-')), outside = []
const context = await chromium.launchPersistentContext(profile, {executablePath: process.env.LIVE_CHROME, headless: !visible, chromiumSandbox: true, serviceWorkers: 'block', acceptDownloads: false,
  viewport: {width: 1280, height: 860}, args: [...FLAGS, ...CAMERA, '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']})
let code = 1
try {
  context.on('request', r => { if (!r.url().startsWith(site) && !/^(blob|data):/.test(r.url())) outside.push(r.url()) })
  const open = async before => { const p = await context.newPage(); if (before) await p.addInitScript(before); await p.goto(site); await p.waitForFunction(() => document.title === 'ready', null, {timeout: 15_000}); return p }
  const page = await open(), {out, files, order} = await page.evaluate(() => globalThis.all(14))
  // The check must be able to say no: once without H.264, once without Opus.
  out.noVideoEncoder = await (await open(() => { VideoEncoder.isConfigSupported = async config => ({supported: false, config}) })).evaluate(() => globalThis.checkOnly())
  out.noAudioEncoder = await (await open(() => { AudioEncoder.isConfigSupported = async config => ({supported: false, config}) })).evaluate(() => globalThis.checkOnly())
  fs.mkdirSync(join(X, 'files')); for (const [p, b] of Object.entries(files)) fs.writeFileSync(join(X, 'files', p.replaceAll('/', '_')), Buffer.from(b, 'base64'))
  out.files = Object.fromEntries(Object.entries(files).map(([p, b]) => [p, Buffer.byteLength(b, 'base64')])); out.order = order; out.outside = outside; out.browser = context.browser()?.version() ?? null
  console.log(JSON.stringify(out, null, 1))
  const no = 'live_capture_capability_unavailable', tracks = 'live_capture_requires_camera_and_microphone'
  const good = out.secure && out.check === 'accepted' && out.recording === 'accepted' && out.noSound === tracks && out.endedTracks === tracks && out.noVideoEncoder === no && out.noAudioEncoder === no && outside.length === 0
  console.log(good ? 'YES: N\'s check accepts our picture and sound, and N\'s recorder records them' : 'NOT PROVEN'); code = good ? 0 : 2
} finally { await context.close().catch(() => {}); server.close(); fs.rmSync(profile, {recursive: true, force: true}) }
process.exitCode = code
