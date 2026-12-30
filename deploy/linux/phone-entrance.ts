import { karaokeUpgrades } from "./phone-karaoke.ts";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Agent, request } from "node:https";
import { watch, type BigIntStats } from "node:fs";
import { lstat } from "node:fs/promises";
import { createPrivateKey, createPublicKey, sign, X509Certificate, type KeyObject } from "node:crypto";
import { isIPv4 } from "node:net";
import { basename, dirname, join } from "node:path";
import { connect, checkServerIdentity, type PeerCertificate, type TLSSocket } from "node:tls";
import { once } from "node:events";
import { requireServerCertificate } from "./web2-host-keys.ts";
import { openRegularNoSymlinkFile } from "./hns-redirect-entrance.ts";
import { pipeline } from "node:stream/promises";
import { createInterface } from "node:readline";
import { phoneActions, type ActionTimes } from "./phone-actions.ts";
import { actionPrefix, chatCursor, liveEndPattern, liveResumePattern, memberAction, songEngagementPattern, uploadPaths } from "../../packages/community/member-actions.ts";
import { singleSong } from "../../packages/community/member-reads.ts";
import { liveMetadata, phoneRead } from "../../packages/community/phone-reads.ts";
import { hash, privateDirectory, privateFile, type OperationLease } from "./backend-state.ts";
import { phoneKeyFile, type PhoneAddress } from "./phone-address.ts";
import { addressBytes, addressSchema } from "../../packages/community/phone-address.ts";
import type { PublicIngress } from "./public-ingress.ts";

// The IP and the name share one socket. TLS clients omit SNI for an IP.
// Each HTTP route checks its own pair before any request can leave Caddy.
export function phoneSite({ ipv4 }: PhoneAddress) {
  const post = (pattern: string) => "method('POST') && {http.request.orig_uri}.matches('" + pattern + "')";
  const end = post(liveEndPattern), resume = post(liveResumePattern), engagement = post(songEngagementPattern);
  return `https://${ipv4} {
  tls {
    renewal_window_ratio 0.5
    issuer acme {
      dir https://acme-v02.api.letsencrypt.org/directory
      profile shortlived
      disable_tlsalpn_challenge
    }
  }
  @wrong expression \`{http.request.tls.server_name} != "" || !({http.request.hostport} in ["${ipv4}", "${ipv4}:443"])\`
  @waiting expression \`!file({'root': '/proc/self/fd/8', 'try_files': ['ready']})\`
  @upload {
    method PUT
    path ${uploadPaths().join(" ")}
  }
  @liveEnd expression \`${end}\`
  @liveResume expression \`${resume}\`
  @songEngagement expression \`${engagement}\`
  @ordinary expression \`!(${end}) && !(${resume}) && !(${engagement})\`
  @proxyAuth header Proxy-Authorization *
  @upgrade {
    header Upgrade *
    not path /attempt
  }
  @wrongTarget expression \`!{http.request.orig_uri}.startsWith("/") || {http.request.orig_uri} != {http.request.uri}\`
  route {
    respond @wrong 421
    respond @waiting 503
    respond @proxyAuth 403
    respond @upgrade 403
    respond @wrongTarget 403
    header @upload {
      match status 4xx 5xx
      Connection close
    }
    reverse_proxy @upload unix//proc/self/fd/8/upload.sock {
      header_up Host ${ipv4}
      header_up X-Phone-Peer {http.request.remote.host}
      transport http {
        compression off
      }
    }
    timeouts @liveEnd {
      read_timeout 5s
      write_timeout 80s
    }
    # The outer clock also covers admission and handoff before the 30s wait.
    timeouts @liveResume {
      read_timeout 5s
      write_timeout 40s
    }
    # Palm verification can wait 15s for the bridge and 15s for the verifier;
    # the outer clock covers admission and handoff before the 35s wait.
    timeouts @songEngagement {
      read_timeout 5s
      write_timeout 40s
    }
    timeouts @ordinary {
      read_timeout 5s
      write_timeout 25s
    }
    reverse_proxy unix//proc/self/fd/8/phone.sock {
      header_up Host ${ipv4}
      header_up X-Phone-Peer {http.request.remote.host}
      transport http {
        compression off
      }
    }
  }
}
https://:443 {
  respond 421
}
`;
}

// Caddy logs issuance failures asynchronously, including after a good start.
// Keep only the transition and its fixed reason in the owner's boot records.
function certificateWatch(ip: string, lease: OperationLease) {
  let last = "", reads: string | undefined, saved = Promise.resolve();
  function save(phase: string, reason?: string) {
    saved = saved.then(async () => {
      await lease.record(phase, reason ? { reason } : {});
    }).catch(() => { console.error("phone_status_unavailable"); });
  }
  function record(state: "failed" | "ready") {
    if (state === last) return;
    last = state;
    save("phone-certificate-" + state, state === "failed" ? "phone_certificate_failed" : undefined);
  }
  return {
    observe(stream: NodeJS.ReadableStream) {
      const lines = createInterface({ input: stream });
      lines.on("line", line => {
        let event;
        try { event = JSON.parse(line); } catch { return; }
        if (event?.identifier !== ip || !["tls.obtain", "tls.renew"].includes(event.logger)) return;
        if (event.level === "error") record("failed");
        if (/certificate (obtained|renewed) successfully/.test(event.msg)) record("ready");
      });
    },
    // A cached leaf can serve requests after restart without another order.
    served() { if (!last) record("ready"); },
    reads(reason = "") {
      if (reads === reason) return;
      reads = reason;
      save(reason ? "phone-reads-closed" : "phone-reads-open", reason);
    },
    flush: () => saved,
  };
}

const refuse = (response: ServerResponse, status: number) => {
  response.removeHeader("ETag");
  response.writeHead(status, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
  response.end("Unavailable");
};

// Each kind of work has its own slots and queue. Select the oldest request
// whose peer still has room so that a busy address cannot stall other peers.
function allowance(perPeer: number, total: number, waitingPerPeer: number) {
  type Waiter = { peer: string; admit(): void };
  const queue = new Set<Waiter>();
  const peers = new Map<string, number>();
  const count = (peer: string) => peers.get(peer) ?? 0;
  let active = 0;

  function admit(peer: string, res: ServerResponse) {
    active++;
    peers.set(peer, count(peer) + 1);
    res.once("close", () => {
      active--;
      const left = count(peer) - 1;
      if (left) peers.set(peer, left);
      else peers.delete(peer);
      for (const next of queue) {
        if (active >= total) break;
        if (count(next.peer) < perPeer) next.admit();
      }
    });
  }

  return async (peer: string, res: ServerResponse) => {
    if (active < total && count(peer) < perPeer) {
      admit(peer, res);
      return true;
    }
    const busy = () => {
      res.setHeader("Retry-After", "1");
      refuse(res, 503);
      return false;
    };
    if (queue.size >= 2 * waitingPerPeer) return busy();
    let waiting = 0;
    for (const row of queue) if (row.peer === peer && ++waiting >= waitingPerPeer) return busy();
    return new Promise<boolean>(resolve => {
      const row = { peer, admit: () => finish(true) };
      const cancel = () => finish(false);
      const timer = setTimeout(cancel, 2000);
      function finish(available: boolean) {
        if (!queue.delete(row)) return;
        clearTimeout(timer);
        res.off("close", cancel);
        if (res.destroyed || res.closed) return resolve(false);
        if (!available) return resolve(busy());
        admit(peer, res);
        resolve(true);
      }
      queue.add(row);
      res.once("close", cancel);
    });
  };
}

function readLimits() {
  return {
    // Mobile networks and Wi-Fi put many phones behind one address. Twenty can open
    // the feed at once, and more than half of the places stay for everybody else.
    short: allowance(24, 50, 320),
    // Songs and videos hold a place while they load. Keep them apart from Live.
    playback: allowance(24, 64, 32),
    // Live pieces and playlists get their own 64 places (24 per address, 64 queued
    // per address) so long-held songs/videos and feed bursts cannot push out a Live.
    live: allowance(24, 64, 64),
    // Live host uploads and broadcast controls stay apart from viewers' reads.
    host: allowance(12, 24, 24),
    // Profile saves stay apart from viewer short reads, at most half per address.
    profile: allowance(3, 6, 12),
    // Confirmed owner actions (operator/, profile/operator/) stay apart from viewer
    // short reads and are granted only after the server has confirmed the owner.
    operator: allowance(4, 4, 8),
    // Every page asks for one before anything else, and it takes no chain.
    proof: allowance(4, 10, 40),
  };
}

// A single song has at most 32,768 lyric code units, even if each takes
// six JSON bytes. A feed or playlist has no such whole-response bound.
const SONG_BYTES = 256 * 1024;
async function* songBytes(reply: IncomingMessage) {
  let length = 0;
  for await (const chunk of reply) {
    length += chunk.length;
    assert(length <= SONG_BYTES);
    yield chunk;
  }
}

// The app serves complete Live objects. Forward only the selected portion,
// respecting downstream backpressure and closing the source at its last byte.
async function sendRange(res: ServerResponse, source: IncomingMessage, range: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  const start = match?.[1] ? Number(match[1]) : Math.max(0, size - Number(match?.[2]));
  const end = match?.[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  if (!match || !Number.isSafeInteger(start) || start > end) {
    res.setHeader("Content-Range", "bytes */" + size);
    return refuse(res, 416);
  }
  res.setHeader("Content-Range", "bytes " + start + "-" + end + "/" + size);
  res.writeHead(206, { "Content-Length": end - start + 1 });
  async function* slice() {
    let offset = 0;
    for await (const chunk of source) {
      if (offset + chunk.length > start)
        yield chunk.subarray(Math.max(0, start - offset), end + 1 - offset);
      offset += chunk.length;
      if (offset > end) return;
    }
    throw Error("phone_short_segment");
  }
  await pipeline(slice(), res);
}

export type PhoneTiming = {
  wait: number; pool: number; opening: number; application: number; sending: number; reused: boolean;
};
type Observe = (req: IncomingMessage, timing: PhoneTiming) => void;

async function trustFile(path: string) {
  const file = await openRegularNoSymlinkFile(path, 2 ** 20, "ingress_upstream_trust_changed");
  return file.readFile().finally(() => file.close());
}

type Pool = { agent: Agent; hostAgent: Agent; signal: AbortSignal; invalidate(): void; observe?: Observe };

// The launch pins the application identity. A pool and its watcher live only
// until the next doubt about that identity, or until admission closes.
export async function applicationPools(p: PublicIngress, report: (reason?: string) => void, observe?: Observe) {
  const directory = dirname(p.upstreamCaFile), leafPath = join(directory, "server.crt");
  const inputs = () => Promise.all([trustFile(p.upstreamCaFile), trustFile(leafPath)]);
  const [authority, original] = await inputs();
  assert.equal(hash(authority), p.upstreamCaSha256);
  requireServerCertificate(original, authority, p.upstreamServerName);
  const issuer = new X509Certificate(authority), leaf = new X509Certificate(original);
  const from = Math.max(Date.parse(issuer.validFrom), Date.parse(leaf.validFrom));
  const until = Math.min(Date.parse(issuer.validTo), Date.parse(leaf.validTo));
  const valid = () => from <= Date.now() && Date.now() < until;

  let members = true, stopped = false, retryAt = 0, generation = 0;
  let retry: NodeJS.Timeout | undefined, backoff = 1000;
  function schedule() {
    if (!members || stopped) return;
    retry = setTimeout(() => {
      if (performance.now() < retryAt) schedule();
      else void get();
    }, backoff).unref();
  }
  let expiry: NodeJS.Timeout | undefined;
  let current: AbortController | undefined, pending: Promise<Pool | undefined> | undefined;
  function discard(reason?: string) {
    const old = current;
    generation++;
    clearTimeout(retry);
    clearTimeout(expiry);
    expiry = undefined;
    current = undefined;
    pending = undefined;
    old?.abort();
    if (reason) {
      report(reason);
      schedule();
    }
  }
  async function build(signal: AbortSignal): Promise<Pool | undefined> {
    function expire() {
      if (signal.aborted) return;
      if (!valid()) return discard("phone_upstream_unverified");
      expiry = setTimeout(expire, Math.min(until - Date.now(), 2 ** 31 - 1)).unref();
    }
    function invalidate() {
      if (signal.aborted) return;
      retryAt = performance.now() + 1000;
      discard("phone_upstream_unverified");
      backoff = Math.min(60000, backoff * 2);
    }
    try {
      // Watch before opening either file. A notice during verification also
      // cancels this generation, even if another request has already retried.
      watch(directory, { signal }, (_, name) => {
        if (signal.aborted || (name && name !== basename(p.upstreamCaFile) && name !== "server.crt")) return;
        if (expiry) discard("phone_upstream_unverified");
        else invalidate();
      }).on("error", invalidate);
      const [ca, certificate] = await inputs();
      signal.throwIfAborted();
      assert(ca.equals(authority) && certificate.equals(original) && valid());
      // The files can be restored while the running peer still serves a
      // different leaf. Verify the peer before admitting even a local proof.
      const target = new URL(p.upstream);
      const probe = connect({ host: target.hostname, port: Number(target.port || 443),
        ca, servername: p.upstreamServerName });
      try {
        probe.setTimeout(5000, () => probe.destroy(Error("phone_peer_timeout")));
        await once(probe, "secureConnect", { signal });
        signal.throwIfAborted();
        assert(probe.authorized && probe.getPeerX509Certificate()?.fingerprint256 === leaf.fingerprint256 && valid());
      } finally { probe.destroy(); }
      // Shared agent covers all non-host groups full at once: 50 short + 64 playback
      // + 64 live + 6 profile incoming + 6 profile open PUTs + 6 ordinary open PUTs
      // + 50 Karaoke handshakes = 246 <= 256 (unchanged from base). The Live host
      // and confirmed owner actions share the 64-socket hostAgent: 24 limits.host
      // * 1 pre-check (live/broadcast/<id>/owner) + 6 open host PUTs between parts
      // + up to 6 Live PUTs in ordinary places + 4 confirmed operator actions
      // = 40 <= 64 (was 36 <= 64). Total upstream connections: 246 + 40 = 286 <= 320
      // (was 246 + 36 = 282 <= 320), with upload RSS unchanged under 2 GiB of 8 GiB.
      const agentOptions = {
        keepAlive: true, timeout: 4000, maxCachedSessions: 0, ca, servername: p.upstreamServerName,
        checkServerIdentity(host: string, cert: PeerCertificate) {
          const error = checkServerIdentity(host, cert);
          if (error || cert.fingerprint256 !== leaf.fingerprint256 || !valid()) {
            invalidate();
            return error ?? Error("phone_certificate_changed");
          }
        },
      };
      const agent = new Agent({ ...agentOptions, maxTotalSockets: 256, maxSockets: 256, maxFreeSockets: 96 });
      const hostAgent = new Agent({ ...agentOptions, maxTotalSockets: 64, maxSockets: 64, maxFreeSockets: 24 });
      signal.addEventListener("abort", () => { agent.destroy(); hostAgent.destroy(); }, { once: true });
      backoff = 1000;
      report();
      expire();
      return { agent, hostAgent, signal, invalidate, observe };
    } catch {
      invalidate();
      return undefined;
    }
  }
  function get() {
    if (!members || stopped || performance.now() < retryAt) return;
    if (expiry && !valid()) discard("phone_upstream_unverified");
    if (!pending) {
      clearTimeout(retry);
      current = new AbortController();
      const { signal } = current;
      pending = Promise.resolve().then(() => build(signal));
    }
    return pending;
  }
  await get();
  return {
    get, observe,
    get generation() { return generation; },
    closeMembers() {
      members = false;
      discard("phone_members_closed");
    },
    openMembers() {
      if (stopped || members) return;
      members = true;
      retryAt = 0;
      backoff = 1000;
      schedule();
      report("phone_upstream_unverified");
    },
    close() { stopped = true; discard(); },
  };
}

async function forward(p: PublicIngress, pool: Pool, req: IncomingMessage, res: ServerResponse,
  path: string, kind: string, queued: number) {
  const binary = kind === "image" || kind === "segment" || kind === "audio" || kind === "video";
  const range = binary && kind !== "image" && req.headers.range;
  const validator = binary && req.headers["if-none-match"];
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  const signal = AbortSignal.any([pool.signal, controller.signal, ...(binary ? [] : [AbortSignal.timeout(60000)])]);
  async function open() {
    pool.signal.throwIfAborted();
    const admitted = pool.observe ? performance.now() : 0;
    const upstream = request(p.upstream, {
      path, method: req.method, agent: pool.agent,
      signal, timeout: 20000,
      headers: {
        Host: new URL(p.origin).host, "X-Pirate-Setup-Peer": "external", "Accept-Encoding": "identity",
        ...(kind === "playlist" && { "X-Pirate-Live-Playlist": "relative" }),
        ...(req.headers["x-live-chat"] && { "X-Live-Chat": req.headers["x-live-chat"] }),
        ...(validator && { "If-None-Match": validator }),
        ...(range && { Range: range }),
        ...(range && req.headers["if-range"] && { "If-Range": req.headers["if-range"] }),
      },
    });
    let assigned = admitted, ready = admitted;
    if (pool.observe) upstream.once("socket", socket => {
      assigned = ready = performance.now();
      if (!upstream.reusedSocket) socket.once("secureConnect", () => { ready = performance.now(); });
    });
    upstream.once("timeout", () => upstream.destroy(Error("phone_read_timeout")));
    const pending = once(upstream, "response");
    upstream.on("error", () => {
      // CA verification can fail before checkServerIdentity is called.
      if (!signal.aborted && (upstream.socket as TLSSocket | null)?.authorizationError) pool.invalidate();
    });
    upstream.end();
    const [response] = await pending as [IncomingMessage];
    const observe = pool.observe;
    if (observe) {
      const headers = performance.now();
      res.once("finish", () => observe(req, {
        wait: admitted - queued, pool: assigned - admitted, opening: ready - assigned,
        application: headers - ready, sending: performance.now() - headers, reused: upstream.reusedSocket,
      }));
    }
    return response;
  }
  let reply = await open();
  try {
    const status = reply.statusCode!, h = reply.headers;
    const type = h["content-type"]?.split(";")[0].trim().toLowerCase();
    if (h.date) res.setHeader("Date", h.date);
    if (binary && (status === 200 || status === 206 || status === 304)) {
      if (h["cache-control"]) res.setHeader("Cache-Control", h["cache-control"]);
      if (h.etag) res.setHeader("ETag", h.etag);
    }
    if (status === 304) {
      assert(validator && !h.location);
      res.writeHead(304);
      return void res.end();
    }
    if (status >= 400 && type !== "application/json") {
      if (status === 416 && h["content-range"] && /^bytes \*\/\d+$/.test(h["content-range"]))
        res.setHeader("Content-Range", h["content-range"]);
      return refuse(res, status);
    }
    assert(!h.location && !h["content-encoding"] && (status === 200 || status >= 400 || status === 206 && range));
    assert(type && (kind === "json" || status >= 400 ? type === "application/json" :
      kind === "playlist" ? type === "application/vnd.apple.mpegurl" :
      kind === "image" ? (path.endsWith(".png") ? type === "image/png" : type === "image/jpeg" || path.endsWith("/artwork") && ["image/png", "image/webp"].includes(type)) :
      kind === "audio" ? /^audio\/[a-z0-9.+-]+$/.test(type) : type === "video/mp4"));
    if (req.method === "HEAD" && (!binary || status >= 400)) {
      if (Number(h["content-length"]) > 0) res.setHeader("Content-Length", h["content-length"]!);
      res.writeHead(status, { "Content-Type": type });
      return void res.end();
    }
    res.setHeader("Content-Type", type);
    if (!binary || status >= 400) {
      const song = status === 200 && singleSong(path);
      if (song) assert(Number(h["content-length"] ?? 0) <= SONG_BYTES);
      if (h["content-length"]) res.setHeader("Content-Length", h["content-length"]);
      res.writeHead(status);
      await pipeline(song ? songBytes(reply) : reply, res);
      return;
    }
    if (kind !== "image") res.setHeader("Accept-Ranges", "bytes");
    if (status === 206) {
      assert(h["content-range"] && /^bytes \d+-\d+\/\d+$/.test(h["content-range"]));
      res.setHeader("Content-Range", h["content-range"]);
    }
    if (status === 200 && range && kind === "segment" && req.method === "GET" &&
        (!req.headers["if-range"] || req.headers["if-range"] === h.etag)) {
      let size = Number(h["content-length"]);
      if (h["content-length"] === undefined) {
        // A chunked response gives no length for suffix ranges or Content-Range.
        // Count without retaining chunks, then reopen this same public object.
        size = 0;
        for await (const chunk of reply) size += chunk.length;
        reply = await open();
        assert(reply.statusCode === 200 && reply.headers.etag === h.etag && !reply.headers.location &&
          !reply.headers["content-encoding"] && reply.headers["content-type"] === h["content-type"]);
      }
      assert(Number.isSafeInteger(size) && size >= 0);
      await sendRange(res, reply, range, size);
      return;
    }
    if (h["content-length"]) res.setHeader("Content-Length", h["content-length"]);
    res.writeHead(status);
    await pipeline(reply, res);
  } finally { reply.destroy(); }
}

export function phoneSigner(dataDirectory: string, phone: PhoneAddress, communityId: string,
  afterRead?: () => Promise<void>) {
  const file = phoneKeyFile(dataDirectory), dir = dirname(file);
  const uid = BigInt(process.getuid!());
  let cached: { key: KeyObject; dirStamp: string; fileStamp: string } | undefined;
  const clear = () => { cached = undefined; };
  const validDir = (s: BigIntStats) => s.isDirectory() && !s.isSymbolicLink() && s.uid === uid && (s.mode & 0o077n) === 0n;
  const validFile = (s: BigIntStats) =>
    s.isFile() && !s.isSymbolicLink() && s.nlink === 1n && s.uid === uid && (s.mode & 0o077n) === 0n;
  const stamp = (s: BigIntStats, isFile: boolean) =>
    `${s.dev}:${s.ino}:${s.mode}:${s.uid}:${s.gid}:${s.nlink}` + (isFile ? `:${s.size}:${s.mtimeNs}:${s.ctimeNs}` : "");
  async function load(): Promise<KeyObject> {
    const [dirStat, fileStat] = await Promise.all([lstat(dir, { bigint: true }), lstat(file, { bigint: true })]);
    assert(validDir(dirStat) && validFile(fileStat));
    const dirStamp = stamp(dirStat, false), fileStamp = stamp(fileStat, true);
    if (cached && cached.dirStamp === dirStamp && cached.fileStamp === fileStamp) return cached.key;
    clear();
    await privateDirectory(dir);
    const fd = await privateFile(file, 128);
    let key: KeyObject, publicKey: string, openedStamp: string;
    try {
      const opened = await fd.stat({ bigint: true });
      assert(validFile(opened));
      openedStamp = stamp(opened, true);
      const bytes = await fd.readFile();
      try {
        key = createPrivateKey({ key: bytes, type: "pkcs8", format: "der" });
        assert(key.asymmetricKeyType === "ed25519");
        publicKey = createPublicKey(key).export({ format: "jwk" }).x!;
      } finally { bytes.fill(0); }
    } finally { await fd.close(); }
    assert(publicKey === phone.publicKey);
    await afterRead?.();
    const [afterDir, afterFile] = await Promise.all([lstat(dir, { bigint: true }), lstat(file, { bigint: true })]);
    assert(validDir(afterDir) && validFile(afterFile) &&
      stamp(afterDir, false) === dirStamp && stamp(afterFile, true) === openedStamp);
    cached = { key, dirStamp, fileStamp: openedStamp };
    return key;
  }
  return {
    async answer(nonce: string) {
      assert(/^0x[0-9a-f]{64}$/.test(communityId) && /^[0-9a-f]{64}$/.test(nonce));
      const { revision, ipv4 } = phone;
      assert(Number.isSafeInteger(revision) && revision > 0 && isIPv4(ipv4));
      let key: KeyObject;
      try { key = await load(); } catch (error) { clear(); throw error; }
      const schema = addressSchema, origin = "https://" + ipv4;
      const text = addressBytes(communityId, revision, origin, nonce);
      return { schema, communityId, revision, origin, nonce, signature: sign(null, text, key).toString("base64url") };
    },
    close() {
      clear();
    },
  };
}

async function serve(p: PublicIngress, pools: Awaited<ReturnType<typeof applicationPools>>,
  signer: ReturnType<typeof phoneSigner>, limits: ReturnType<typeof readLimits>,
  req: IncomingMessage, res: ServerResponse) {
  const phone = p.phone!, path = req.url!, kind = phoneRead(path), h = req.headers;
  const proof = kind === "proof";
  const origin = h.origin;
  if (!kind || !origin || !phone.origins.includes(origin) ||
      (h["sec-fetch-mode"] !== undefined && h["sec-fetch-mode"] !== "cors") ||
      (h["sec-fetch-dest"] !== undefined && !["empty", "audio", "video"].includes(String(h["sec-fetch-dest"])) &&
        !(kind === "image" && h["sec-fetch-dest"] === "image")))
    return refuse(res, 403);
  if (h.cookie !== undefined || h.authorization !== undefined || h["proxy-authorization"] !== undefined ||
      h["transfer-encoding"] || Number(h["content-length"] ?? 0) !== 0)
    return refuse(res, proof ? 400 : 403);
  const method = req.method === "OPTIONS" ? h["access-control-request-method"] : req.method;
  if (method !== "GET" && !(method === "HEAD" && kind !== "json" && !proof)) return refuse(res, proof ? 400 : 403);
  const chat = method === "GET" && liveMetadata(path);
  const cursor = h["x-live-chat"];
  if (cursor !== undefined && (!chat || req.method !== "GET" || typeof cursor !== "string" || !chatCursor.test(cursor)))
    return refuse(res, 403);
  if (req.method === "OPTIONS" && h["access-control-request-headers"]?.split(",").some(
    field => !(chat && field.trim().toLowerCase() === "x-live-chat") &&
      !/^(accept|range|if-range|if-none-match)$/i.test(field.trim()))) return refuse(res, 403);
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Access-Control-Expose-Headers", "Accept-Ranges, Content-Length, Content-Range, Date, ETag, Retry-After");
  const peer = h["x-phone-peer"];
  if (typeof peer !== "string" || !peer) return refuse(res, 403);
  const acquire = proof ? limits.proof :
    kind === "audio" || kind === "video" ? limits.playback :
    kind === "segment" || kind === "playlist" ? limits.live : limits.short;
  const queued = pools.observe ? performance.now() : 0, generation = pools.generation;
  if (!await acquire(peer, res) || res.destroyed) return;
  if (generation !== pools.generation) return refuse(res, 503);
  const pool = await pools.get();
  if (res.destroyed) return;
  if (!pool || pool.signal.aborted) return refuse(res, 503);
  if (proof) {
    const nonce = /^\?nonce=([0-9a-f]{64})$/.exec(path.slice(path.indexOf("?")))?.[1];
    if (!nonce || req.method !== "GET") return refuse(res, 400);
    const answer = await signer.answer(nonce).catch(() => null);
    if (!answer || pool.signal.aborted) return refuse(res, 503);
    res.writeHead(200, { "Content-Type": "application/json" });
    return void res.end(JSON.stringify(answer));
  }
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Max-Age": "600",
      "Access-Control-Allow-Methods": method,
      "Access-Control-Allow-Headers": "Accept, Range, If-Range, If-None-Match" + (chat ? ", X-Live-Chat" : ""),
    });
    return void res.end();
  }
  await forward(p, pool, req, res, path, kind, queued);
}

/** The supervisor already holds this launch's private directory. Only the
 * child inherits it as fd 8. No additional network port or persistent socket. */
export async function openPhoneEntrance(p: PublicIngress, fd: number, lease: OperationLease, communityId: string,
  observe?: Observe, times?: ActionTimes) {
  assert(p.tls.kind === "hns-primary" && p.phone);
  const status = certificateWatch(p.phone.ipv4, lease);
  const limits = readLimits();
  const signer = phoneSigner(p.dataDirectory, p.phone, communityId);
  const pools = await applicationPools(p, status.reads, observe);
  const actions = phoneActions(p, pools, communityId, times);
  const isOperatorPath = (url: string | undefined) =>
    !!url && (url.startsWith(actionPrefix + "operator/") || url.startsWith(actionPrefix + "profile/operator/"));
  async function handle(req: IncomingMessage, res: ServerResponse, upload: boolean) {
    status.served();
    if (!upload && !req.url?.startsWith("/api/named/")) {
      res.setTimeout(25000, () => res.destroy());
      return serve(p, pools, signer, limits, req, res);
    }
    const peer = req.headers["x-phone-peer"], generation = pools.generation;
    if (typeof peer !== "string" || !peer) return refuse(res, 403);
    // Validate the path, method and headers before giving any place. An invalid
    // request never takes a slot and revokes any owner confirmation on its token.
    const reqHeaders = new Headers();
    for (let i = 0; i < req.rawHeaders.length; i += 2) reqHeaders.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
    const route = memberAction(req.url!, req.method!, reqHeaders, true);
    if (!route) {
      actions.forgetConfirmedOwner(req.headers.origin, req.headers.authorization);
      return refuse(res, 403);
    }
    const confirmedOperator = !upload && req.method !== "OPTIONS" && isOperatorPath(req.url) &&
      actions.isConfirmedOwner(req.headers.origin, req.headers.authorization);
    const acquire = req.url?.startsWith(actionPrefix + "live/broadcast/") ? limits.host :
      req.url === actionPrefix + "profile/owner" && (upload || req.method === "OPTIONS") ? limits.profile :
      confirmedOperator ? limits.operator : limits.short;
    if (!await acquire(peer, res) || res.destroyed) return;
    if (generation !== pools.generation) return refuse(res, 503);
    await actions.serve(req, res, upload);
  }
  const servers = [false, true].map(upload => createServer({
    maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: upload ? 0 : 10000,
  }, (req, res) => {
    void handle(req, res, upload).catch(() => {
      if (!res.headersSent) refuse(res, 502);
      else res.destroy();
    });
  }));
  karaokeUpgrades(servers[0], p, pools);
  async function close() {
    signer.close();
    pools.close();
    actions.close();
    await Promise.all(servers.map(async server => {
      if (!server.listening) return;
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    }));
    await status.flush();
  }
  try {
    for (const [i, server] of servers.entries())
      await once(server.listen("/proc/self/fd/" + fd + (i ? "/upload.sock" : "/phone.sock")), "listening");
  } catch (error) { await close(); throw error; }
  return { observe: status.observe, closeMembers: pools.closeMembers, openMembers: pools.openMembers, close };
}
