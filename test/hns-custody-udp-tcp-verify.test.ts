// Behavioral loopback tests for post-publish signed marker DNSKEY + TXT
// verification over BOTH UDP and TCP. Generic .test. fixture labels only.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from "node:crypto";
import dgram from "node:dgram";
import { once } from "node:events";
import http from "node:http";
import net from "node:net";
import { test, type TestContext } from "node:test";
import {
  gatherAndVerifyHnsCustodyProof,
  HnsCustodyGatherError,
} from "../deploy/linux/hns-custody-gather.ts";
import type {
  CustodyChallengeMarker,
  CustodyRrsigInput,
  HsdResource,
} from "../packages/community-names/hns-custody-verifier.ts";
import {
  buildRrsigSignedData,
  computeDnskeyTag,
  computeDsFromDnskey,
  dnskeyRdataBytes,
  type DnskeyRecord,
} from "../packages/community-names/hns-ds-lifecycle.ts";
import { DNS_TYPE_CODES } from "../packages/community-names/hns-regtest-dns.ts";
import { encodeName } from "../packages/community-names/v4-codec.ts";
import { bindLoopbackDnsPair, listenLoopbackHttp } from "./fixtures/hns-loopback-dns.ts";
import { observe } from "./fixtures/hns-advisory-observer.ts";
const observer = observe("transport");

const GENERIC_ROOT = "exampletld";
const GENERIC_NS = ["ns1.example-dns.test."];
const BLOCK_HASH = "a1".repeat(32);
const NOW_SECONDS = 1_790_300_000;

interface EphemeralKey {
  dnskey: DnskeyRecord;
  keyTag: number;
  signer: KeyObject;
}

function makeP256Key(flags: 256 | 257): EphemeralKey {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = pair.publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const raw = Buffer.concat([Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
  const dnskey: DnskeyRecord = { flags, protocol: 3, algorithm: 13, publicKeyBase64: raw.toString("base64") };
  return { dnskey, keyTag: computeDnskeyTag(dnskey), signer: pair.privateKey };
}

function buildResource(ksk: EphemeralKey): HsdResource {
  const ds2 = computeDsFromDnskey(GENERIC_ROOT, ksk.dnskey, 2);
  const ds4 = computeDsFromDnskey(GENERIC_ROOT, ksk.dnskey, 4);
  return {
    records: [
      { type: "NS", ns: GENERIC_NS[0]! },
      { type: "DS", keyTag: ds2.keyTag, algorithm: ds2.algorithm, digestType: ds2.digestType, digest: ds2.digest },
      { type: "DS", keyTag: ds4.keyTag, algorithm: ds4.algorithm, digestType: ds4.digestType, digest: ds4.digest },
    ],
  };
}

function encodeTxtRdata(chunks: readonly string[]): Uint8Array {
  const parts = chunks.map((s) => {
    const b = Buffer.from(s, "utf8");
    return Uint8Array.from([b.length, ...b]);
  });
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

function encodeRrsigRdata(rrsig: CustodyRrsigInput): Uint8Array {
  const signerWire = encodeName(rrsig.signerName);
  const sigBytes = rrsig.signature ?? Buffer.from(rrsig.signatureBase64 ?? "", "base64");
  const out = new Uint8Array(18 + signerWire.length + sigBytes.length);
  const view = new DataView(out.buffer);
  view.setUint16(0, rrsig.typeCovered);
  out[2] = rrsig.algorithm;
  out[3] = rrsig.labels;
  view.setUint32(4, rrsig.originalTtl);
  view.setUint32(8, rrsig.expiration);
  view.setUint32(12, rrsig.inception);
  view.setUint16(16, rrsig.keyTag);
  out.set(signerWire, 18);
  out.set(sigBytes, 18 + signerWire.length);
  return out;
}

function signRrset(params: {
  ownerName: string; rrtype: number; labels: number; rrsetRdatas: readonly Uint8Array[];
  signerZone: string; key: EphemeralKey; inception: number; expiration: number;
}): CustodyRrsigInput {
  const meta = {
    typeCovered: params.rrtype, algorithm: 13, labels: params.labels, originalTtl: 300,
    expiration: params.expiration, inception: params.inception, keyTag: params.key.keyTag, signerName: params.signerZone,
  };
  const data = buildRrsigSignedData({ ownerName: params.ownerName, rrtype: params.rrtype, rrsetCanonicalRdatas: params.rrsetRdatas, rrsig: meta });
  const sig = cryptoSign("sha256", data, { key: params.key.signer, dsaEncoding: "ieee-p1363" });
  return { ...meta, signature: new Uint8Array(sig) };
}

function readQname(buf: Uint8Array, offset: number): { name: string; next: number } {
  const labels: string[] = [];
  let pos = offset;
  while (pos < buf.length) {
    const len = buf[pos]!;
    pos += 1;
    if (len === 0) break;
    labels.push(Buffer.from(buf.subarray(pos, pos + len)).toString("utf8"));
    pos += len;
  }
  return { name: `${labels.join(".")}.`.toLowerCase(), next: pos };
}

function buildWire(
  request: Uint8Array,
  answers: ReadonlyArray<{ name: string; type: number; ttl: number; rdata: Uint8Array }>,
  tc = false,
): Uint8Array {
  const id = new DataView(request.buffer, request.byteOffset, request.byteLength).getUint16(0);
  const q = readQname(request, 12);
  const qBytes = request.subarray(12, q.next + 4);
  const rrChunks: Uint8Array[] = [];
  for (const ans of answers) {
    const owner = encodeName(ans.name);
    const rr = new Uint8Array(owner.length + 10 + ans.rdata.length);
    rr.set(owner, 0);
    const v = new DataView(rr.buffer);
    v.setUint16(owner.length, ans.type);
    v.setUint16(owner.length + 2, 1);
    v.setUint32(owner.length + 4, ans.ttl);
    v.setUint16(owner.length + 8, ans.rdata.length);
    rr.set(ans.rdata, owner.length + 10);
    rrChunks.push(rr);
  }
  const out = new Uint8Array(12 + qBytes.length + rrChunks.reduce((a, b) => a + b.length, 0));
  const view = new DataView(out.buffer);
  view.setUint16(0, id);
  view.setUint16(2, tc ? 0x8600 : 0x8400);
  view.setUint16(4, 1);
  view.setUint16(6, answers.length);
  out.set(qBytes, 12);
  let off = 12 + qBytes.length;
  for (const c of rrChunks) { out.set(c, off); off += c.length; }
  return out;
}

interface ZoneSlice {
  dnskeys: DnskeyRecord[];
  dnskeyRrsigs: CustodyRrsigInput[];
  txtOwner: string;
  txtRecords: string[][];
  txtRrsigs: CustodyRrsigInput[];
  tcDnskey?: boolean;
}

async function startDualDns(
  getSlice: (transport: "udp" | "tcp") => ZoneSlice,
  opts: { disableTcp?: boolean } = {},
) {
  const counts = { udpDnskey: 0, udpTxt: 0, tcpDnskey: 0, tcpTxt: 0 };
  const render = (req: Uint8Array, transport: "udp" | "tcp"): Uint8Array => {
    const q = readQname(req, 12);
    const qtype = new DataView(req.buffer, req.byteOffset, req.byteLength).getUint16(q.next);
    const slice = getSlice(transport);
    if (qtype === DNS_TYPE_CODES.DNSKEY) {
      if (transport === "udp") counts.udpDnskey += 1; else counts.tcpDnskey += 1;
      if (transport === "udp" && slice.tcDnskey) return buildWire(req, [], true);
      const ans = [
        ...slice.dnskeys.map((dk) => ({ name: q.name, type: DNS_TYPE_CODES.DNSKEY, ttl: 300, rdata: dnskeyRdataBytes(dk) })),
        ...slice.dnskeyRrsigs.map((s) => ({ name: q.name, type: DNS_TYPE_CODES.RRSIG, ttl: 300, rdata: encodeRrsigRdata(s) })),
      ];
      return buildWire(req, ans);
    }
    if (qtype === DNS_TYPE_CODES.TXT && q.name === slice.txtOwner.toLowerCase()) {
      if (transport === "udp") counts.udpTxt += 1; else counts.tcpTxt += 1;
      const ans = [
        ...slice.txtRecords.map((tr) => ({ name: q.name, type: DNS_TYPE_CODES.TXT, ttl: 300, rdata: encodeTxtRdata(tr) })),
        ...slice.txtRrsigs.map((s) => ({ name: q.name, type: DNS_TYPE_CODES.RRSIG, ttl: 300, rdata: encodeRrsigRdata(s) })),
      ];
      return buildWire(req, ans);
    }
    return buildWire(req, []);
  };

  const createUdp = (): dgram.Socket => {
    const udp = dgram.createSocket("udp4");
    observer.watch("udp", udp);
    udp.on("message", (msg, rinfo) => {
      const req = new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength);
      udp.send(render(req, "udp"), rinfo.port, rinfo.address);
    });
    return udp;
  };
  const createTcp = (): net.Server => {
    const tcp = makeTcp();
    observer.watch("tcp", tcp);
    return tcp;
  };
  const makeTcp = (): net.Server =>
    net.createServer((sock) => {
      let buf = Buffer.alloc(0);
      sock.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const len = buf.readUInt16BE(0);
          if (buf.length < 2 + len) break;
          const req = new Uint8Array(buf.subarray(2, 2 + len));
          buf = buf.subarray(2 + len);
          const reply = render(req, "tcp");
          const frame = Buffer.alloc(2 + reply.length);
          frame.writeUInt16BE(reply.length, 0);
          Buffer.from(reply).copy(frame, 2);
          sock.write(frame);
        }
      });
    });

  const { port, close } = await bindLoopbackDnsPair({ createUdp, createTcp: opts.disableTcp ? undefined : createTcp });
  return { port, counts, close };
}

async function startMockHsd(resource: HsdResource) {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      observer.step("rpc");
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { method: string; params: unknown[] };
      let result: unknown = null;
      if (parsed.method === "getblockchaininfo") {
        result = { chain: "main", blocks: 360400, bestblockhash: BLOCK_HASH, verificationprogress: 1, initialblockdownload: false };
      } else if (parsed.method === "getblockheader") {
        result = { hash: BLOCK_HASH, height: 360400, time: NOW_SECONDS - 120 };
      } else if (parsed.method === "getnameinfo") {
        result = parsed.params[1] === true ? { info: { state: "CLOSED" } } : null;
      } else if (parsed.method === "getnameresource") {
        result = parsed.params[1] === true ? resource : null;
      }
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ result }));
    });
  });
  observer.watch("http", server);
  const { port, close } = await listenLoopbackHttp(server);
  return { url: `http://127.0.0.1:${port}`, close };
}

function makeSignedSlice(ksk: EphemeralKey, zsk: EphemeralKey, challenge: CustodyChallengeMarker, opts: {
  omitMarkerDnskey?: boolean;
  omitTxtRrsig?: boolean;
  tcDnskey?: boolean;
} = {}): ZoneSlice {
  const rootFqdn = `${GENERIC_ROOT}.`;
  const dnskeys = opts.omitMarkerDnskey ? [ksk.dnskey, zsk.dnskey] : [ksk.dnskey, zsk.dnskey, challenge.dnskey];
  return {
    dnskeys,
    dnskeyRrsigs: [
      signRrset({
        ownerName: rootFqdn, rrtype: DNS_TYPE_CODES.DNSKEY, labels: 1,
        rrsetRdatas: dnskeys.map((d) => dnskeyRdataBytes(d)), signerZone: rootFqdn,
        key: ksk, inception: NOW_SECONDS - 60, expiration: NOW_SECONDS + 86_400,
      }),
    ],
    txtOwner: challenge.txtOwner,
    txtRecords: [[challenge.txtValue]],
    txtRrsigs: opts.omitTxtRrsig
      ? []
      : [
          signRrset({
            ownerName: challenge.txtOwner, rrtype: DNS_TYPE_CODES.TXT, labels: 2,
            rrsetRdatas: [[challenge.txtValue]].map((tr) => encodeTxtRdata(tr)), signerZone: rootFqdn,
            key: zsk, inception: NOW_SECONDS - 60, expiration: NOW_SECONDS + 86_400,
          }),
        ],
    tcDnskey: opts.tcDnskey,
  };
}

// Real sockets whose first `collisions` TCP listens hit a port already held by another listener.
function makeCollidingPair(t: TestContext, collisions: number) {
  const unreleased = new Set<dgram.Socket | net.Server>();
  const seen = { attempts: 0 };
  const occupyTcpPort = async (port: number): Promise<void> => {
    const blocker = net.createServer();
    observer.watch("tcp", blocker);
    t.after(() => new Promise<void>((r) => blocker.close(() => r())));
    await new Promise<void>((resolve, reject) => {
      // An outside holder may vanish. Hand a collision to the retry loop immediately.
      blocker.once("error", reject);
      blocker.listen(port, "127.0.0.1", () => resolve());
    });
  };
  const createUdp = (): dgram.Socket => {
    assert.equal(unreleased.size, 0, "a failed attempt must be fully closed before the next one starts");
    seen.attempts += 1;
    const udp = dgram.createSocket("udp4");
    observer.watch("udp", udp);
    unreleased.add(udp);
    udp.once("close", () => unreleased.delete(udp));
    udp.on("message", (msg, rinfo) => udp.send(`udp:${msg.toString()}`, rinfo.port, rinfo.address));
    return udp;
  };
  const createTcp = async (port: number): Promise<net.Server> => {
    if (seen.attempts <= collisions) await occupyTcpPort(port);
    const tcp = net.createServer((sock) => {
      sock.on("data", (chunk: Buffer) => sock.write(`tcp:${chunk.toString()}`));
    });
    observer.watch("tcp", tcp);
    unreleased.add(tcp);
    tcp.once("close", () => unreleased.delete(tcp));
    return tcp;
  };
  return { unreleased, seen, createUdp, createTcp };
}

test("loopback DNS pair retries a real TCP port collision, serves both transports, and closes an active TCP client", { timeout: 10_000 }, async (t) => {
  const { unreleased, seen, createUdp, createTcp } = makeCollidingPair(t, 1);
  const pair = await bindLoopbackDnsPair({ createUdp, createTcp });
  t.after(() => pair.close());
  // At least one forced collision. An unrelated process may add another, which the helper also absorbs.
  assert.ok(seen.attempts >= 2);
  assert.equal(unreleased.size, 2);

  const udpClient = dgram.createSocket("udp4");
  observer.watch("udp", udpClient);
  t.after(() => new Promise<void>((r) => udpClient.close(() => r())));
  const udpReply = once(udpClient, "message");
  udpClient.send("ping", pair.port, "127.0.0.1");
  assert.equal(String((await udpReply)[0]), "udp:ping");

  const tcpClient = net.connect(pair.port, "127.0.0.1");
  t.after(() => { tcpClient.destroy(); });
  const tcpReply = once(tcpClient, "data");
  tcpClient.write("ping");
  assert.equal(String((await tcpReply)[0]), "tcp:ping");

  // The client never hangs up, so close can only finish by ending the accepted connection itself.
  const tcpClientClosed = new Promise<void>((r) => tcpClient.once("close", () => r()));
  tcpClient.on("error", () => {});
  tcpClient.resume();
  await pair.close();
  await tcpClientClosed;
  assert.equal(unreleased.size, 0);
});

// If a refusal unexpectedly succeeds, use the same idempotent teardown as a normal pair.
async function bindExpectingFailure(t: TestContext, options: Parameters<typeof bindLoopbackDnsPair>[0]) {
  const pair = await bindLoopbackDnsPair(options);
  t.after(() => pair.close());
}

test("loopback DNS pair stops after its attempt limit and releases every socket", { timeout: 10_000 }, async (t) => {
  const { unreleased, seen, createUdp, createTcp } = makeCollidingPair(t, Number.POSITIVE_INFINITY);
  await assert.rejects(
    () => bindExpectingFailure(t, { createUdp, createTcp, maxAttempts: 3 }),
    (err: unknown) =>
      err instanceof Error &&
      err.message === "loopback_dns_pair_unavailable_after_3_attempts" &&
      (err.cause as NodeJS.ErrnoException).code === "EADDRINUSE",
  );
  assert.equal(seen.attempts, 3);
  assert.equal(unreleased.size, 0);
});

test("loopback DNS pair rejects a non-collision listen failure without retrying and releases every socket", { timeout: 10_000 }, async (t) => {
  const { unreleased, seen, createUdp, createTcp } = makeCollidingPair(t, 0);
  await assert.rejects(
    () =>
      bindExpectingFailure(t, {
        createUdp,
        createTcp: async (port) => {
          const tcp = await createTcp(port);
          // Already listening elsewhere, so the pair's own listen fails for a reason a new port cannot fix.
          await new Promise<void>((resolve, reject) => {
            tcp.once("error", reject);
            tcp.listen(0, "127.0.0.1", () => resolve());
          });
          return tcp;
        },
      }),
    (err: unknown) => (err as NodeJS.ErrnoException).code === "ERR_SERVER_ALREADY_LISTEN",
  );
  assert.equal(seen.attempts, 1);
  assert.equal(unreleased.size, 0);
});

test("post-publish gather verifies signed marker DNSKEY + TXT over both UDP and TCP", async (t) => {
  const ksk = makeP256Key(257);
  const zsk = makeP256Key(256);
  const hsd = await startMockHsd(buildResource(ksk));
  t.after(() => hsd.close());

  let udpSlice: ZoneSlice = { dnskeys: [], dnskeyRrsigs: [], txtOwner: `_custody.${GENERIC_ROOT}.`, txtRecords: [], txtRrsigs: [] };
  let tcpSlice: ZoneSlice = udpSlice;
  const dns = await startDualDns((tr) => (tr === "udp" ? udpSlice : tcpSlice));
  t.after(() => dns.close());

  const res = await gatherAndVerifyHnsCustodyProof({
    mode: "retain",
    root: GENERIC_ROOT,
    expectedNsTargets: GENERIC_NS,
    hsdNode: { nodeUrl: hsd.url, expectedNetwork: "main" },
    dnsAuthority: { host: "127.0.0.1", port: dns.port },
    clock: () => NOW_SECONDS,
    publishChallenge: async (ch) => {
      const signed = makeSignedSlice(ksk, zsk, ch);
      udpSlice = signed;
      tcpSlice = signed;
    },
  });

  assert.deepEqual(res.transportsVerified, ["udp", "tcp"]);
  assert.equal(dns.counts.udpDnskey, 1);
  assert.equal(dns.counts.tcpDnskey, 1);
  assert.equal(dns.counts.udpTxt, 1);
  assert.equal(dns.counts.tcpTxt, 1);
});

test("post-publish gather fails closed if UDP or TCP drops marker DNSKEY, TXT RRSIG, or TCP transport", async (t) => {
  const ksk = makeP256Key(257);
  const zsk = makeP256Key(256);
  const hsd = await startMockHsd(buildResource(ksk));
  t.after(() => hsd.close());

  let udpSlice: ZoneSlice = { dnskeys: [], dnskeyRrsigs: [], txtOwner: `_custody.${GENERIC_ROOT}.`, txtRecords: [], txtRrsigs: [] };
  let tcpSlice: ZoneSlice = udpSlice;
  const dns = await startDualDns((tr) => (tr === "udp" ? udpSlice : tcpSlice));
  t.after(() => dns.close());

  await assert.rejects(
    () =>
      gatherAndVerifyHnsCustodyProof({
        mode: "retain", root: GENERIC_ROOT, expectedNsTargets: GENERIC_NS,
        hsdNode: { nodeUrl: hsd.url, expectedNetwork: "main" },
        dnsAuthority: { host: "127.0.0.1", port: dns.port },
        clock: () => NOW_SECONDS,
        publishChallenge: async (ch) => {
          udpSlice = makeSignedSlice(ksk, zsk, ch, { omitMarkerDnskey: true });
          tcpSlice = makeSignedSlice(ksk, zsk, ch);
        },
      }),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_verification_failed",
  );

  await assert.rejects(
    () =>
      gatherAndVerifyHnsCustodyProof({
        mode: "retain", root: GENERIC_ROOT, expectedNsTargets: GENERIC_NS,
        hsdNode: { nodeUrl: hsd.url, expectedNetwork: "main" },
        dnsAuthority: { host: "127.0.0.1", port: dns.port },
        clock: () => NOW_SECONDS,
        publishChallenge: async (ch) => {
          udpSlice = makeSignedSlice(ksk, zsk, ch);
          tcpSlice = makeSignedSlice(ksk, zsk, ch, { omitMarkerDnskey: true });
        },
      }),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_verification_failed",
  );

  await assert.rejects(
    () =>
      gatherAndVerifyHnsCustodyProof({
        mode: "retain", root: GENERIC_ROOT, expectedNsTargets: GENERIC_NS,
        hsdNode: { nodeUrl: hsd.url, expectedNetwork: "main" },
        dnsAuthority: { host: "127.0.0.1", port: dns.port },
        clock: () => NOW_SECONDS,
        publishChallenge: async (ch) => {
          udpSlice = makeSignedSlice(ksk, zsk, ch, { omitTxtRrsig: true });
          tcpSlice = makeSignedSlice(ksk, zsk, ch);
        },
      }),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_verification_failed",
  );

  const tcRes = await gatherAndVerifyHnsCustodyProof({
    mode: "retain", root: GENERIC_ROOT, expectedNsTargets: GENERIC_NS,
    hsdNode: { nodeUrl: hsd.url, expectedNetwork: "main" },
    dnsAuthority: { host: "127.0.0.1", port: dns.port },
    clock: () => NOW_SECONDS,
    publishChallenge: async (ch) => {
      udpSlice = makeSignedSlice(ksk, zsk, ch, { tcDnskey: true });
      tcpSlice = makeSignedSlice(ksk, zsk, ch);
    },
  });
  assert.deepEqual(tcRes.transportsVerified, ["tcp"]);

  let udpOnlySlice: ZoneSlice = udpSlice;
  const udpOnly = await startDualDns(() => udpOnlySlice, { disableTcp: true });
  t.after(() => udpOnly.close());
  await assert.rejects(
    () =>
      gatherAndVerifyHnsCustodyProof({
        mode: "retain", root: GENERIC_ROOT, expectedNsTargets: GENERIC_NS,
        hsdNode: { nodeUrl: hsd.url, expectedNetwork: "main" },
        dnsAuthority: { host: "127.0.0.1", port: udpOnly.port, timeoutMs: 1_000 },
        clock: () => NOW_SECONDS,
        publishChallenge: async (ch) => {
          udpOnlySlice = makeSignedSlice(ksk, zsk, ch);
        },
      }),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_dns_transport_failed",
  );
});
