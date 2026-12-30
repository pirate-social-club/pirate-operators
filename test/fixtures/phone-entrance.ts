import { phonePractice } from "./phone-practice.ts";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { once } from "node:events";
import { chmod, link, mkdir, readFile, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { get, type IncomingHttpHeaders } from "node:http";
import { request } from "node:https";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { checkServerIdentity, type TLSSocket } from "node:tls";
import * as ingress from "../../deploy/linux/public-ingress.ts";
import { openSharedIngressFiles, verifySharedListeners, withoutCapabilities } from "../../deploy/linux/shared-ingress.ts";
import { inspectOptionalNames, isNameRecordPhase, type BootNameRecords } from "../../deploy/linux/web2-host-inspect-names.ts";
import type { Web2RuntimeBindingPolicy } from "../../deploy/linux/web2-runtime-binding.ts";
import { ingressFixture } from "./linux-web2-installation.ts";
import { sharedLeaf } from "./shared-ingress.ts";
import { FILES, policyFiles } from "../../deploy/linux/community-copy-files.ts";
import { placeCommunityReturn } from "../../deploy/linux/community-return-files.ts";
import { namedTransfer, phoneReads } from "./phone-reads.ts";
import { phoneLive, phoneOverload, upstreamTimings } from "./phone-live.ts";
import { poolRecovery, type MemberControls } from "./phone-pool.ts";
import { phoneParts } from "./phone-parts.ts";
import { phonePlaces } from "./phone-places.ts";
import { phoneActions } from "./phone-actions.ts";
import { phoneResume } from "./phone-resume.ts";
import { phoneIssuer } from "./phone-issuer.ts";
import { phoneCertificateLateAt } from "../../deploy/linux/phone-certificate.ts";
import { phoneSigner } from "../../deploy/linux/phone-entrance.ts";

const ip = "192.0.2.1", page = "https://page.example", name = "upstream.test";
const api = "/api/feed", post = "0x" + "ab".repeat(32);
const audio = "/api/public/posts/" + post + "/audio", live = "/api/public/live/" + post;
const video = "/api/media/01234567-89ab-cdef-0123-456789abcdef/playback";
const headers = { Origin: page, "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty" };
const interfaces = (await readFile("/proc/net/dev", "utf8")).trim().split("\n").slice(2);
assert.deepEqual(interfaces.map(line => line.split(":")[0].trim()), ["lo"]);
const f = await ingressFixture();
const slowEnd = process.argv[2] === "end", slowResume = process.argv[2] === "resume";
async function exercise() {
  // The fixture uses a self-signed application leaf as its own authority.
  await writeFile(join(f.root, "server.crt"), await readFile(f.ingress.upstreamCaFile), { mode: 0o600 });
  const entrance = await sharedLeaf(f.root, "DNS:" + name, name);
  const primary = { ...f.ingress, origin: "https://" + name, httpPort: 80, httpsPort: 443,
    tls: { kind: "hns-primary", entrance } };
  const vector = JSON.parse(await readFile(join(import.meta.dirname, "phone-address.json"), "utf8"));
  const phone = { ipv4: ip, origins: [page, "https://other.example"], revision: 7, publicKey: vector.publicKey };
  const key = "phone/address-ed25519.pkcs8.der", file = join(f.root, key);
  const bytes = Buffer.from("302e020100300506032b657004220420" + vector.testSeedHex, "hex");
  assert(FILES.state.some(pattern => pattern.test(key)));
  const opened = join(f.root, "opened"), keys = join(f.root, "keys"), setup = join(f.root, "setup");
  for (const dir of ["state/phone", "state/wizard", "setup/public", "keys"])
    await mkdir(join(opened, dir), { recursive: true, mode: 0o700 });
  for (const dir of [keys, join(setup, "public"), ...["maintenance", "plans", "wizard", "service"].map(name => join(f.root, name))]) await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(opened, "state", key), bytes, { mode: 0o600 });
  await writeFile(join(opened, "setup/public/identities.json"), "{}");
  await writeFile(join(opened, "state/wizard/web2-wizard-original.json"), JSON.stringify({
    schema: "pirate.web2-wizard-original/1", revision: 1, enrollment: { operations: [{ kind: "registration", state: "consumed" }] },
  }));
  await placeCommunityReturn({ state: f.root, keys, setup, opened, copySha256: "f".repeat(64) });
  assert.deepEqual(await readFile(file), bytes);
  const p = ingress.publicIngressFrom({ ...primary, phone });
  if (process.argv[2] === "replays" || process.argv[2] === "restart" || process.argv[2] === "server-restart") {
    process.stdout.write(JSON.stringify(await phoneParts(f, p, post, process.argv[2])));
    return;
  }
  if (process.argv[2] === "places") {
    process.stdout.write(JSON.stringify(await phonePlaces(f, p, post)));
    return;
  }
  assert(policyFiles({ origin: p.origin, ingress: p, graph: {} } as unknown as Web2RuntimeBindingPolicy).keys.includes(file));
  for (const invalid of [undefined, {}, { ...phone, ipv4: "127.0.0.1" }, { ...phone, ipv4: "::1" },
    { ...phone, ipv4: "10.0.0.1" }, { ...phone, origins: [] }, { ...phone, origins: ["*"] },
    { ...phone, origins: ["http://page.example"] }, { ...phone, origins: [page + "/"] },
    { ...phone, origins: [page, page] }, { ...phone, issuer: "https://other.example" }])
    assert.throws(() => ingress.publicIngressFrom({ ...primary, phone: invalid }));
  assert.throws(() => ingress.publicIngressFrom({ ...f.ingress, phone }));
  assert.throws(() => ingress.publicIngressFrom({ ...primary, phone, tls: { kind: "public-acme", directory: page } }));
  await assert.rejects(ingress.startPublicIngress(p, f.lease, async () => {}, post, { kind: "client" }),
    /hns_primary_trust_unavailable/);
  const config = ingress.renderPublicIngress(p);
  await writeFile(p.configurationFile, config, { mode: 0o600, flag: "wx" });
  const json = JSON.parse(execFileSync(p.executable, ["adapt", "--config", p.configurationFile, "--adapter", "caddyfile"],
    { encoding: "utf8", timeout: 5000, env: { HOME: f.root } }));
  const automation = json.apps.tls.automation;
  const policy = automation.policies.find((item: { subjects?: string[] }) => item.subjects?.includes(ip));
  assert.deepEqual(policy.subjects, [ip]);
  assert.equal(policy.renewal_window_ratio, 0.5);
  assert.equal(policy.issuers.length, 1);
  const [issuer] = policy.issuers;
  assert.equal(issuer.module, "acme");
  assert.equal(issuer.ca, "https://acme-v02.api.letsencrypt.org/directory");
  assert.equal(issuer.profile, "shortlived");
  assert.equal(issuer.challenges["tls-alpn"].disabled, true);
  assert(!issuer.challenges.http?.disabled && !issuer.challenges.dns && !issuer.test_ca);
  const ca = await phoneIssuer(f.root, ip);
  issuer.ca = ca.directory;
  automation.renew_interval = "2s";
  const namedCa = await readFile(entrance.tlsCertFile);
  function read(path = api, fields: Record<string, string | string[] | undefined> = headers, method = "GET", host = ip, sni = "", localAddress?: string, body?: string) {
    return new Promise<{ status: number; body: string; headers: IncomingHttpHeaders; serial: string }>((resolve, reject) => {
      request({ hostname: "127.0.0.1", servername: sni, port: 443, path, method, agent: false, localAddress,
        ca: sni ? namedCa : ca.ca, checkServerIdentity: (_, peer) => checkServerIdentity(sni || ip, peer),
        headers: { Host: host, ...fields }, signal: AbortSignal.timeout(body ? 42000 : 4000) }, res => {
        const socket = res.socket as TLSSocket;
        assert(socket.authorized);
        const serial = socket.getPeerX509Certificate()!.serialNumber;
        let body = "";
        res.on("data", chunk => { body += chunk; });
        res.once("error", reject);
        res.once("end", () => resolve({ status: res.statusCode!, body, headers: res.headers, serial }));
      }).once("error", reject).end(body);
    });
  }
  const named = () => read("/", {}, "GET", name, name);
  async function until(check: () => Promise<boolean>) {
    for (let i = 0; i < 240; i++) {
      if (await check()) return;
      await delay(75);
    }
    assert.fail("fixture condition timed out " + JSON.stringify(ca.state));
  }
  // The simulated issuer can finish just before the listener loads the leaf.
  const waitForPhone = () => until(async () => {
    if (!ca.state.issued) return false;
    try { return (await read()).status === 503; } catch { return false; }
  });
  let timings: ReturnType<typeof upstreamTimings> | undefined;
  async function start(check: (release: () => void, pid: number, members?: MemberControls) => Promise<void>, shortTimeout = false,
    site = p, text = config, adapted = json) {
    const { files } = await openSharedIngressFiles(site, text);
    const gate = ingress.primaryStartupGate(f.lease.directory);
    assert("openPhoneEntrance" in ingress && typeof ingress.openPhoneEntrance === "function");
    const reads = site.phone && await ingress.openPhoneEntrance(site, gate.fd, f.lease, post, timings?.observe,
      slowEnd || slowResume ? undefined : { idleMs: 900, idleBytes: 1, liveMs: 5000, totalMs: 5000, controlMs: 1200 });
    const [command, ...args] = withoutCapabilities("/proc/self/fd/7", ["run", "--config", "-"]);
    const child = spawn(command, args, {
      cwd: p.dataDirectory, env: { HOME: f.root, XDG_CONFIG_HOME: f.root, XDG_DATA_HOME: f.root },
      stdio: ["pipe", "ignore", "pipe", ...files.map(file => file.fd), gate.fd],
    });
    const exited = once(child, "exit");
    child.stderr!.pipe(process.stderr, { end: false });
    reads?.observe(child.stderr!);
    child.stdin!.end(JSON.stringify(adapted, (key, value) =>
      shortTimeout && key === "write_timeout" && value ? 150_000_000 : value));
    try {
      await until(async () => {
        assert.equal(child.exitCode, null);
        try { return (await named()).status === 503; }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ECONNREFUSED") throw error;
          return false;
        }
      });
      await verifySharedListeners(p, child.pid!);
      await check(gate.release, child.pid!, reads);
      assert.equal(child.exitCode, null);
    } finally {
      if (child.exitCode === null) child.kill("SIGTERM");
      await exited;
      await reads?.close();
      gate.dispose();
      await Promise.all(files.map(file => file.close()));
    }
  }
  async function status() {
    const names: BootNameRecords["names"] = [];
    for (const file of await readdir(f.lease.directory)) {
      if (!file.endsWith(".json")) continue;
      const row = JSON.parse(await readFile(join(f.lease.directory, file), "utf8"));
      if (isNameRecordPhase(row.phase)) names.push(row);
    }
    const view = inspectOptionalNames({ ingress: p } as unknown as Web2RuntimeBindingPolicy, undefined,
      [{ service: "running", ingress: [{ process: "present", redirectServed: false }], names, app: [] }], []);
    assert(!JSON.stringify(view).includes(ip));
    return view as typeof view & { phone?: { status: string; reason: string | null } };
  }
  f.setApplicationHandler((req, res) => {
    assert.equal(req.headers.host, name);
    if (req.url === "/") return void res.end("named page");
    for (const key of ["origin", "authorization", "cookie", "referer", "x-pirate-readback-key", "x-forwarded-host"])
      assert.equal(req.headers[key], undefined);
    res.setHeader("Set-Cookie", "fixture=1");
    res.setHeader("Link", "<https://" + ip + "/>");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Credentials", "true");
    if (req.url === "/api/media/feed?video=redirect") return void res.writeHead(302, { Location: "/" }).end();
    if (req.url === "/api/media/feed?video=page") return void res.writeHead(200, { "Content-Type": "text/html" }).end("page");
    if (req.url === "/api/media/feed?video=leak") return void res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(ip));
    if (req.url === audio || req.url === video) {
      assert.equal(req.headers.range, "bytes=1-2");
      return void res.writeHead(206, { "Content-Type": req.url === audio ? "audio/mpeg" : "video/mp4",
        "Content-Length": "2", "Accept-Ranges": "bytes", "Content-Range": "bytes 1-2/4" }).end("bc");
    }
    if (req.url?.endsWith(".m3u8")) return void res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" })
      .end('#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\nsegment-1.m4s\n#EXT-X-ENDLIST\n');
    if (req.url?.endsWith(".m4s")) return void res.writeHead(200, { "Content-Type": "video/mp4" }).end("abcd");
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ path: req.url }));
  });

  try {
    if (slowResume) {
      ca.state.failing = false;
      await start(async (release, _pid, members) => {
        await waitForPhone();
        release();
        process.stdout.write(JSON.stringify(await phoneResume(f, ca.ca, ip, page, members!)));
      });
      return;
    }
    if (slowEnd) {
      ca.state.failing = false;
      await start(async release => {
        await waitForPhone();
        const id = "11111111-1111-4111-8111-111111111111";
        const end = "/api/named/actions/live/broadcast/" + id + "/end";
        let ends = 0, last = "", sealed = false;
        f.setApplicationHandler(async (req, res) => {
          if (req.url === end) {
            ends++;
            assert.equal(req.method, "POST");
            assert.equal(req.headers["x-live-capture"], id);
            assert.equal(req.headers.origin, page);
            let body = "";
            for await (const chunk of req) body += chunk;
            assert.equal(body, "{}");
            await delay(18000);
            last = "last piece";
            await delay(12000);
            sealed = true;
            return void res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": page })
              .end(JSON.stringify({ broadcast: { id, state: "ended" } }));
          }
          assert(sealed && !req.headers.authorization);
          if (req.url === live + "/live.m3u8") {
            assert.equal(req.headers["x-pirate-live-playlist"], "relative");
            return void res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" })
              .end("#EXTM3U\n#EXTINF:2,\nsegment-1.m4s\n#EXT-X-ENDLIST\n");
          }
          assert.equal(req.url, live + "/segment-1.m4s");
          res.writeHead(200, { "Content-Type": "video/mp4" }).end(last);
        });
        release();
        const result = await read(end, { ...headers, Authorization: "Bearer " + "1".repeat(64),
          "Content-Type": "application/json", "X-Live-Capture": id }, "POST", ip, "", undefined, "{}");
        assert.equal(result.status, 200, "End lost its response");
        assert.equal(result.headers["access-control-allow-origin"], page);
        const { broadcast } = JSON.parse(result.body);
        assert.equal(broadcast.id, id);
        const playlist = await read(live + "/live.m3u8");
        assert.match(playlist.body, /segment-1\.m4s\n#EXT-X-ENDLIST/);
        const piece = await read(live + "/segment-1.m4s");
        assert.equal(piece.status, 200);
        process.stdout.write(JSON.stringify({ ends, state: broadcast.state, replay: piece.body }));
      });
      return;
    }
    await start(async release => {
      release();
      assert.equal((await named()).body, "named page");
      await until(async () => ca.state.failures > 0 && (await status()).phone?.reason === "phone_certificate_failed");
      assert.equal((await named()).body, "named page");
    });
    ca.state.failing = false;
    let renewed = "";
    await start(async release => {
      await waitForPhone();
      const first = (await read()).serial;
      release();
      assert.equal((await named()).body, "named page");
      assert.equal((await read(api, headers, "GET", ip, name)).status, 421);
      assert.equal((await read(api, headers, "GET", name)).status, 421);
      assert.equal((await read(api, headers, "GET", "foreign.example")).status, 421);
      assert.equal((await read(api, headers, "GET", ip + ":444")).status, 421);
      for (const path of ["/", api, "/.well-known/acme-challenge/missing"]) {
        const clear = await new Promise<import("node:http").IncomingMessage>((resolve, reject) =>
          get({ host: "127.0.0.1", headers: { Host: ip }, path }, resolve).once("error", reject));
        assert.equal(clear.statusCode, 421);
        assert.equal(clear.headers.location, undefined);
        clear.resume();
      }
      const proof = "/.well-known/pirate-address.json?nonce=";
      const before = f.requests();
      const result = await read(proof + vector.answer.nonce, { ...headers, "X-Forwarded-Host": "192.0.2.2" });
      assert.equal(result.status, 200);
      assert.equal(result.headers["content-type"], "application/json");
      assert.equal(result.headers["cache-control"], "no-store");
      assert.equal(result.headers["access-control-allow-origin"], page);
      const answer = JSON.parse(result.body);
      assert.deepEqual(answer, vector.answer);
      const publicKey = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: vector.publicKey }, format: "jwk" });
      const accepts = (origin: string, nonce: string) => verify(null,
        Buffer.from(["pirate.address/1", post, "7", origin, nonce].join("\n")), publicKey, Buffer.from(answer.signature, "base64url"));
      assert(accepts("https://" + ip, answer.nonce));
      assert(!accepts("https://192.0.2.2", answer.nonce));
      assert(!accepts("https://" + ip, "00".repeat(32)));
      assert.equal((await read(proof + answer.nonce, headers, "GET", "192.0.2.2")).status, 421);
      for (const bad of ["", "a", answer.nonce + "&origin=other", answer.nonce.toUpperCase()])
        assert.equal((await read(proof + bad)).status, 400);
      assert.equal((await read(proof + answer.nonce, { ...headers, Cookie: "fixture=1" })).status, 400);
      assert.equal((await read(proof + answer.nonce, { ...headers, Origin: "https://foreign.example" })).status, 403);
      await rename(file, file + ".held");
      assert.equal((await read(proof + answer.nonce)).status, 503);
      const otherKey = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "der" });
      await writeFile(file, otherKey, { mode: 0o600 });
      assert.equal((await read(proof + answer.nonce)).status, 503);
      await rename(file + ".held", file);
      assert.equal((await read(proof + answer.nonce)).status, 200);
      await link(file, file + ".link");
      try { assert.equal((await read(proof + answer.nonce)).status, 503); }
      finally { await unlink(file + ".link"); }
      assert.equal((await read(proof + answer.nonce)).status, 200);
      await chmod(file, 0o644);
      try { assert.equal((await read(proof + answer.nonce)).status, 503); }
      finally { await chmod(file, 0o600); }
      assert.equal((await read(proof + answer.nonce)).status, 200);
      await chmod(join(f.root, "phone"), 0o755);
      try { assert.equal((await read(proof + answer.nonce)).status, 503); }
      finally { await chmod(join(f.root, "phone"), 0o700); }
      assert.equal((await read(proof + answer.nonce)).status, 200);
      // A key change while loading refuses the current proof too and keeps nothing.
      let mutate = true;
      const raceSigner = phoneSigner(p.dataDirectory, phone, post, async () => {
        if (!mutate) return;
        mutate = false;
        await rename(file, file + ".held");
        await writeFile(file, otherKey, { mode: 0o600 });
      });
      try {
        await assert.rejects(() => raceSigner.answer(answer.nonce));
        await assert.rejects(() => raceSigner.answer(answer.nonce));
      } finally {
        await rename(file + ".held", file).catch(() => {});
        raceSigner.close();
      }
      assert.equal((await read(proof + answer.nonce)).status, 200);
      for (const extra of [{ Origin: "https://foreign.example" }, { Origin: [page, page] }, { Cookie: "a=b" },
        { Authorization: "Bearer fixture" }, { "Proxy-Authorization": "fixture" }, { "Sec-Fetch-Mode": "navigate" },
        { "Sec-Fetch-Dest": "document" }]) {
        const denied = await read(api, { ...headers, ...extra });
        assert.equal(denied.status, 403);
        assert.equal(denied.headers["access-control-allow-origin"], undefined);
      }
      assert.equal((await read("/", {})).status, 403);
      assert.equal((await read(api, {})).status, 403);
      for (const path of ["/", "/_operator", "/api/session", "/api/live/active", "/api/live/broadcast", api + "?extra",
        "/api/public/authors/" + post + "/activity?limit=20&other=1", "/api/public/authors/" + post + "/private",
        "/api/public/posts/" + post + "/edit", live + "/unknown.m4s", "/.well-known/pirate-community.json?nonce=a"])
        assert.equal((await read(path)).status, 403, path);
      for (const method of ["POST", "PUT", "DELETE"]) assert.equal((await read(api, headers, method)).status, 403);
      const preflight = await read(video, { ...headers, "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "range, if-range" }, "OPTIONS");
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers["access-control-max-age"], "600");
      assert.match(preflight.headers["access-control-allow-headers"]!, /Range/i);
      assert.equal((await read(video, { ...headers, "Access-Control-Request-Method": "POST" }, "OPTIONS")).status, 403);
      assert.equal(f.requests(), before);
      for (const path of [api, "/.well-known/pirate-community.json", "/.well-known/pirate-client.json",
        "/api/capabilities", "/api/capabilities/opening", "/api/public/community", "/api/media/feed",
        "/api/public/authors/" + post, "/api/public/authors/" + post + "/activity?limit=20&cursor=" + "a".repeat(64),
        "/api/public/authors?ids=" + post, "/api/public/songs?after=" + post, "/api/public/posts/" + post,
        "/api/public/posts/" + post + "/proof", "/api/media/feed?author=" + post + "&cursor=abc",
        "/api/media/feed?cursor=abc", "/api/media/feed?video=abc", live, "/api/public/live-post/show"]) {
        const response = await read(path, { ...headers, "X-Pirate-Readback-Key": "untrusted" }, "GET", ip + ":443");
        assert.equal(response.status, 200, path);
        assert.deepEqual(JSON.parse(response.body), { path });
        assert.equal(response.headers["access-control-allow-origin"], page);
        assert.match(response.headers.vary!, /Origin/);
        for (const key of ["location", "link", "set-cookie", "access-control-allow-credentials"])
          assert.equal(response.headers[key], undefined);
        assert(!JSON.stringify(response).includes(ip));
      }
      // Literal addresses are legitimate member content. The fixture below
      // compares whole posts from the primary and the phone entrance.
      for (const kind of ["redirect", "page"]) {
        const blocked = await read("/api/media/feed?video=" + kind);
        assert.equal(blocked.status, 502);
        assert(!JSON.stringify(blocked).includes(ip));
      }
      for (const path of [video, audio, live + "/segment-1.m4s", live + "/init.m4s"]) {
        const range = await read(path, { ...headers, Range: "bytes=1-2", "Sec-Fetch-Dest": path === audio ? "audio" : "video" });
        assert.equal(range.status, 206, path);
        assert.equal(range.body, "bc");
        assert.equal(range.headers["content-range"], "bytes 1-2/4");
        assert.equal(range.headers["cross-origin-resource-policy"], "cross-origin");
        assert.match(range.headers["access-control-expose-headers"]!, /Content-Range/i);
      }
      assert.equal((await read(live + "/live.m3u8")).body, '#EXTM3U\n#EXT-X-MAP:URI="init.m4s"\nsegment-1.m4s\n#EXT-X-ENDLIST\n');
      await until(async () => ca.state.issued === 2 && (renewed = (await read()).serial) !== first);
      assert.equal((await named()).body, "named page");
      await until(async () => (await status()).phone?.status === "enabled");
      // The notice reads the leaf where Caddy itself put it: 21 hours long, 20 of them left.
      assert.equal(await phoneCertificateLateAt(p.dataDirectory, ip), null);
      const later = Date.now() + 15 * 3600000;
      const lateAt = await phoneCertificateLateAt(p.dataDirectory, ip, later);
      assert(lateAt && lateAt < later);
    });
    let metrics: object | undefined, feeds: unknown;
    const failures: unknown[] = [];
    async function part(label: string, run: () => Promise<void>) {
      try {
        await run();
        console.error(label + " passed");
      } catch (error) {
        console.error(label, error);
        failures.push(error);
      }
    }
    // The paced viewers alone take 40 s. They follow the same renewal in their
    // own namespace, so the checks below do not share their time limit.
    if (process.argv[2] === "audience") {
      let refused = 0, audience: Awaited<ReturnType<typeof phoneLive>> | undefined;
      await part("overload", () => start(async release => {
        release();
        refused = await phoneOverload(f, read);
      }));
      timings = upstreamTimings();
      await part("Live audience", () => start(async (release, pid) => {
        release();
        audience = await phoneLive(f, read, ca.ca, pid, timings!);
      }));
      if (failures.length) throw new AggregateError(failures, "phone audience");
      assert.equal(ca.state.issued, 2);
      assert.equal(ca.state.challenges, 2);
      process.stdout.write(JSON.stringify({ ...audience, refused }));
      return;
    }
    await part("phone restart and pool closure", () => start(async release => {
      release();
      assert.equal((await named()).body, "named page");
      assert.equal((await read()).serial, renewed);
      assert.equal(ca.state.issued, 2);
      assert.equal(ca.state.challenges, 2);
      await part("phone reads", async () => { feeds = await phoneReads(f, read, ca.ca, namedCa); });

      // An interrupted media response must not become a complete cache hit.
      let broken: import("node:net").Socket | undefined, closed = false;
      f.setApplicationHandler(async (req, res) => {
        if (req.url === "/") return void res.end("named page");
        res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": 8,
          "Cache-Control": "private, max-age=60", ETag: '"part"' });
        if (!broken) {
          broken = req.socket;
          res.write("abcd");
          await delay(25);
          return void res.destroy();
        }
        assert.notEqual(req.socket, broken);
        req.socket.once("close", () => { closed = true; });
        res.end("abcdefgh");
      });
      const partial = await read(video).catch(() => undefined);
      assert(!partial || partial.status === 502);
      assert.equal((await read(video)).body, "abcdefgh");
      assert(!closed);
      const moved = p.upstreamCaFile + ".away";
      await rename(p.upstreamCaFile, moved);
      try {
        await until(async () => closed);
        assert.equal((await read(video)).status, 503);
        assert.equal((await named()).body, "named page");
      } finally { await rename(moved, p.upstreamCaFile); }
    }));
    await part("phone upload parts", async () => { metrics = await phoneParts(f, p, post); });
    await part("phone actions", () => start(async (release, _pid, members) => {
      release();
      assert(members);
      await phoneActions(f, ca.ca, members, read);
    }));
    await part("phone practice", () => start(async release => {
      release();
      await phonePractice(f, ca.ca, read);
    }, true));
    await part("phone pool recovery", () => start(async (release, _pid, members) => {
      release();
      assert(members);
      await poolRecovery(f, read, members, status);
    }));
    type Transfer = Awaited<ReturnType<typeof namedTransfer>>;
    let selected!: Transfer, ordinary!: Transfer;
    await part("selected name", () => start(async release => {
      release();
      const before = f.requests();
      assert.equal((await read("/api/named/actions/profile/owner", {}, "GET", name, name)).status, 404);
      assert.equal(f.requests(), before);
      selected = await namedTransfer(f, namedCa, read);
    }, true));
    const plain = ingress.publicIngressFrom(primary);
    const text = ingress.renderPublicIngress(plain);
    await writeFile(plain.configurationFile, text);
    const base = JSON.parse(execFileSync(plain.executable, ["adapt", "--config", plain.configurationFile, "--adapter", "caddyfile"],
      { encoding: "utf8", timeout: 5000, env: { HOME: f.root } }));
    await part("ordinary name", () => start(async release => {
      release();
      // Both named comparisons start with a cold upstream connection.
      ordinary = await namedTransfer(f, namedCa, read);
      f.setApplicationHandler((_req, res) => { res.end("ordinary site"); });
      assert.equal((await read("/api/named/actions/profile/owner", {}, "GET", name, name)).body, "ordinary site");
    }, true, plain, text, base));

    // Compare the whole named route, its certificate and the listener settings.
    // The shared socket adds IP automation, default SNI and explicit authority
    // checks. HTTP/3 is disabled there. Caddy numbers handler groups globally.
    function namedConfig(config: typeof json) {
      const server = Object.values<Record<string, any>>(config.apps.http.servers)
        .find(s => s.listen.includes(":443"))!;
      const { routes, automatic_https, strict_sni_host, protocols, tls_connection_policies, ...limits } = server;
      const route = routes.find((r: { match?: { host?: string[] }[] }) => r.match?.some(m => m.host?.includes(name)));
      assert(route);
      const groups = new Map<string, number>();
      const named = JSON.parse(JSON.stringify(route, (key, value) => {
        if (key !== "group") return value;
        if (!groups.has(value)) groups.set(value, groups.size);
        return groups.get(value);
      }));
      const tls = tls_connection_policies.filter((policy: { match?: { sni?: string[] } }) =>
        policy.match?.sni?.includes(name)).map(({ default_sni, ...policy }: Record<string, unknown>) => policy);
      return { named, limits, tls, certificate: config.apps.tls.certificates.load_files };
    }
    await part("named comparison", async () => {
      const ordinaryConfig = namedConfig(base);
      let changed = 0;
      const expected = JSON.parse(JSON.stringify(ordinaryConfig, (key, value) => {
        if (key !== "path" || !Array.isArray(value) || !value.includes("/_operator")) return value;
        assert.deepEqual(value, ["/_operator", "/_operator/*"]);
        changed++;
        return [...value, "/api/named/actions/*"];
      }));
      assert.equal(changed, 1);
      assert.deepEqual(namedConfig(json), expected);
      assert(selected && ordinary);
      console.error("named header probes", JSON.stringify({ selected: selected.large, ordinary: ordinary.large }));
      assert.deepEqual(selected, ordinary);
    });
    if (failures.length) throw new AggregateError(failures, "phone entrance");
    process.stdout.write(JSON.stringify({ issued: ca.state.issued, challenges: ca.state.challenges, persisted: true,
      metrics: { ...metrics, feeds }, large: selected.large }));
  } finally { ca.close(); }
}
try { await exercise(); } finally {
  await f.close();
  await rm(f.root, { recursive: true, force: true });
}
