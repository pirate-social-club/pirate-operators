// Offline behavioral tests for single-run custodian HNS DNSSEC proof gathering
// and in-process G3/G8 verification over loopback HTTP hsd JSON-RPC and
// loopback UDP/TCP authoritative DNS wire servers. Generic fixture labels only.
import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";
import dgram from "node:dgram";
import http from "node:http";
import net from "node:net";
import { test } from "node:test";
import {
  gatherAndVerifyHnsCustodyProof,
  HnsCustodyGatherError,
  parseTrustedHsdNodeUrl,
  readTrustedHsdAnchor,
  type HnsCustodyGatherInput,
} from "../deploy/linux/hns-custody-gather.ts";
import { verifyCustodyEvidenceForParentDs } from "../deploy/linux/hns-entrance-join.ts";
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
import { createPowerDnsCustodyChallengePublisher } from "../packages/community-names/hns-entrance-records.ts";
import { DNS_TYPE_CODES } from "../packages/community-names/hns-regtest-dns.ts";
import { PowerDnsClient } from "../packages/community-names/pirate-zone-publisher.ts";
import { encodeName } from "../packages/community-names/v4-codec.ts";
import { bindLoopbackDnsPair, listenLoopbackHttp } from "./fixtures/hns-loopback-dns.ts";

const GENERIC_ROOT = "exampletld";
const GENERIC_NS = ["ns1.example-dns.test."];
const FIXTURE_BLOCK_HASH = "a1".repeat(32);
const ALT_BLOCK_HASH = "b2".repeat(32);
const FIXTURE_BLOCK_TIME = 1_789_999_900;

function canonicalJsonTest(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJsonTest(item)).join(",")}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).filter((k) => rec[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonTest(rec[k])}`).join(",")}}`;
}

function sha256Test(value: unknown): string {
  return createHash("sha256").update(canonicalJsonTest(value), "utf8").digest("hex");
}

interface EphemeralKey {
  dnskey: DnskeyRecord;
  keyTag: number;
  signer: KeyObject;
}

function makeP256Key(flags: 256 | 257): EphemeralKey {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = pair.publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const raw = Buffer.concat([Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
  const dnskey: DnskeyRecord = {
    flags,
    protocol: 3,
    algorithm: 13,
    publicKeyBase64: raw.toString("base64"),
  };
  return { dnskey, keyTag: computeDnskeyTag(dnskey), signer: pair.privateKey };
}

function makeDistinctKsk(priorTag: number): EphemeralKey {
  for (let i = 0; i < 64; i += 1) {
    const candidate = makeP256Key(257);
    if (candidate.keyTag !== priorTag) return candidate;
  }
  throw new Error("failed_to_generate_distinct_ksk");
}

function encodeTxtRdata(chunks: readonly string[]): Uint8Array {
  const parts = chunks.map((s) => {
    const b = Buffer.from(s, "utf8");
    return Uint8Array.from([b.length, ...b]);
  });
  const out = new Uint8Array(parts.reduce((acc, p) => acc + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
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
  ownerName: string;
  rrtype: number;
  labels: number;
  rrsetRdatas: readonly Uint8Array[];
  signerZone: string;
  key: EphemeralKey;
  inception: number;
  expiration: number;
}): CustodyRrsigInput {
  const meta = {
    typeCovered: params.rrtype,
    algorithm: 13,
    labels: params.labels,
    originalTtl: 300,
    expiration: params.expiration,
    inception: params.inception,
    keyTag: params.key.keyTag,
    signerName: params.signerZone,
  };
  const data = buildRrsigSignedData({
    ownerName: params.ownerName,
    rrtype: params.rrtype,
    rrsetCanonicalRdatas: params.rrsetRdatas,
    rrsig: meta,
  });
  const sig = cryptoSign("sha256", data, { key: params.key.signer, dsaEncoding: "ieee-p1363" });
  return { ...meta, signature: new Uint8Array(sig) };
}

interface WireAnswer {
  name: string;
  type: number;
  ttl: number;
  rdata: Uint8Array;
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

function buildDnsWireResponse(params: {
  request: Uint8Array;
  aa: boolean;
  tc?: boolean;
  rcode?: number;
  answers: readonly WireAnswer[];
}): Uint8Array {
  const reqView = new DataView(params.request.buffer, params.request.byteOffset, params.request.byteLength);
  const id = reqView.getUint16(0);
  const q = readQname(params.request, 12);
  const qBytes = params.request.subarray(12, q.next + 4);
  const rrChunks: Uint8Array[] = [];
  for (const ans of params.answers) {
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
  const total = 12 + qBytes.length + rrChunks.reduce((a, b) => a + b.length, 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  const flags =
    0x8000 |
    (params.aa ? 0x0400 : 0) |
    (params.tc ? 0x0200 : 0) |
    ((params.rcode ?? 0) & 0x0f);
  view.setUint16(0, id);
  view.setUint16(2, flags);
  view.setUint16(4, 1);
  view.setUint16(6, params.answers.length);
  out.set(qBytes, 12);
  let off = 12 + qBytes.length;
  for (const chunk of rrChunks) {
    out.set(chunk, off);
    off += chunk.length;
  }
  return out;
}

interface ControlledZoneState {
  dnskeys: DnskeyRecord[];
  dnskeyRrsigs: CustodyRrsigInput[];
  txtOwner: string;
  txtRecords: string[][];
  txtRrsigs: CustodyRrsigInput[];
  aa: boolean;
  udpTruncated?: boolean;
  tcpTruncated?: boolean;
  txtNxdomain?: boolean;
}

async function startLoopbackDnsAuthority(getState: () => ControlledZoneState): Promise<{
  port: number;
  close: () => Promise<void>;
}> {
  const answerFor = (req: Uint8Array, isTcp: boolean): Uint8Array => {
    const state = getState();
    const q = readQname(req, 12);
    const qtype = new DataView(req.buffer, req.byteOffset, req.byteLength).getUint16(q.next);
    if (!isTcp && state.udpTruncated) {
      return buildDnsWireResponse({ request: req, aa: state.aa, tc: true, answers: [] });
    }
    if (isTcp && state.tcpTruncated) {
      return buildDnsWireResponse({ request: req, aa: state.aa, tc: true, answers: [] });
    }
    if (qtype === DNS_TYPE_CODES.TXT && state.txtNxdomain) {
      return buildDnsWireResponse({ request: req, aa: state.aa, rcode: 3, answers: [] });
    }
    const answers: WireAnswer[] = [];
    if (qtype === DNS_TYPE_CODES.DNSKEY) {
      for (const dk of state.dnskeys) {
        answers.push({ name: q.name, type: DNS_TYPE_CODES.DNSKEY, ttl: 300, rdata: dnskeyRdataBytes(dk) });
      }
      for (const sig of state.dnskeyRrsigs) {
        answers.push({ name: q.name, type: DNS_TYPE_CODES.RRSIG, ttl: 300, rdata: encodeRrsigRdata(sig) });
      }
    } else if (qtype === DNS_TYPE_CODES.TXT && q.name === state.txtOwner.toLowerCase()) {
      for (const txt of state.txtRecords) {
        answers.push({ name: q.name, type: DNS_TYPE_CODES.TXT, ttl: 300, rdata: encodeTxtRdata(txt) });
      }
      for (const sig of state.txtRrsigs) {
        answers.push({ name: q.name, type: DNS_TYPE_CODES.RRSIG, ttl: 300, rdata: encodeRrsigRdata(sig) });
      }
    }
    return buildDnsWireResponse({ request: req, aa: state.aa, answers });
  };

  const createUdp = (): dgram.Socket => {
    const udp = dgram.createSocket("udp4");
    udp.on("message", (msg, rinfo) => {
      const reply = answerFor(new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength), false);
      udp.send(reply, rinfo.port, rinfo.address);
    });
    return udp;
  };
  const createTcp = (): net.Server => net.createServer((socket) => {
    let buf: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < 2) return;
      const len = buf.readUInt16BE(0);
      if (buf.length < 2 + len) return;
      const req = new Uint8Array(buf.subarray(2, 2 + len));
      const reply = answerFor(req, true);
      const framed = Buffer.alloc(2 + reply.length);
      framed.writeUInt16BE(reply.length, 0);
      framed.set(reply, 2);
      socket.end(framed);
    });
  });

  return bindLoopbackDnsPair({ createUdp, createTcp });
}

async function startLoopbackHsdNode(
  handler: (method: string, params: unknown[], authHeader?: string) => { status?: number; body?: unknown; rawText?: string },
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        method: string;
        params: unknown[];
      };
      const out = handler(parsed.method, parsed.params, req.headers.authorization);
      res.statusCode = out.status ?? 200;
      res.setHeader("content-type", "application/json");
      res.end(out.rawText ?? JSON.stringify(out.body));
    });
  });
  const { port, close } = await listenLoopbackHttp(server);
  return { url: `http://127.0.0.1:${port}`, close };
}

function buildStandardHsdHandler(params: {
  chain: "main" | "regtest";
  blocks: number;
  resource: HsdResource;
  expectedAuth?: string;
  onAuthMatch?: () => void;
}) {
  return (method: string, _args: unknown[], authHeader?: string) => {
    if (params.expectedAuth && authHeader === params.expectedAuth) params.onAuthMatch?.();
    if (method === "getblockchaininfo") {
      return {
        body: {
          result: {
            chain: params.chain,
            blocks: params.blocks,
            bestblockhash: FIXTURE_BLOCK_HASH,
            verificationprogress: 1,
            initialblockdownload: false,
          },
        },
      };
    }
    if (method === "getblockheader") {
      return {
        body: {
          result: { hash: FIXTURE_BLOCK_HASH, height: params.blocks, time: FIXTURE_BLOCK_TIME },
        },
      };
    }
    if (method === "getnameinfo") {
      return { body: { result: { info: { state: "CLOSED" } } } };
    }
    if (method === "getnameresource") {
      return { body: { result: params.resource } };
    }
    return { status: 400, body: { error: { message: "unknown_method" } } };
  };
}

function buildResourceForKsk(ksk: EphemeralKey): HsdResource {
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

function populateSignedZone(params: {
  ksk: EphemeralKey;
  zsk: EphemeralKey;
  challenge: CustodyChallengeMarker;
  now: number;
  aa?: boolean;
  udpTruncated?: boolean;
  tcpTruncated?: boolean;
  tamperTxt?: string;
}): ControlledZoneState {
  const rootFqdn = `${GENERIC_ROOT}.`;
  const dnskeys = [params.ksk.dnskey, params.zsk.dnskey, params.challenge.dnskey];
  const dnskeyRrsigs = [
    signRrset({
      ownerName: rootFqdn,
      rrtype: DNS_TYPE_CODES.DNSKEY,
      labels: 1,
      rrsetRdatas: dnskeys.map((d) => dnskeyRdataBytes(d)),
      signerZone: rootFqdn,
      key: params.ksk,
      inception: params.now - 60,
      expiration: params.now + 7 * 24 * 60 * 60,
    }),
  ];
  const txtRecords = [[params.tamperTxt ?? params.challenge.txtValue]];
  const txtRrsigs = [
    signRrset({
      ownerName: params.challenge.txtOwner,
      rrtype: DNS_TYPE_CODES.TXT,
      labels: 2,
      rrsetRdatas: txtRecords.map((t) => encodeTxtRdata(t)),
      signerZone: rootFqdn,
      key: params.zsk,
      inception: params.now - 60,
      expiration: params.now + 7 * 24 * 60 * 60,
    }),
  ];
  return {
    dnskeys,
    dnskeyRrsigs,
    txtOwner: params.challenge.txtOwner,
    txtRecords,
    txtRrsigs,
    aa: params.aa ?? true,
    udpTruncated: params.udpTruncated,
    tcpTruncated: params.tcpTruncated,
  };
}

test("single-run retain proof anchors hsd+header, detaches callback copies, verifies DNSSEC wire records, and passes G8 verifier", async (t) => {
  const ksk = makeP256Key(257);
  const zsk = makeP256Key(256);
  const resource = buildResourceForKsk(ksk);
  const expectedAuth = `Basic ${Buffer.from("x:fixture-loopback-auth").toString("base64")}`;
  let sawAuth = false;

  const hsd = await startLoopbackHsdNode(
    buildStandardHsdHandler({
      chain: "main",
      blocks: 360290,
      resource,
      expectedAuth,
      onAuthMatch: () => {
        sawAuth = true;
      },
    }),
  );
  t.after(() => hsd.close());

  let zoneState: ControlledZoneState = {
    dnskeys: [],
    dnskeyRrsigs: [],
    txtOwner: `_custody.${GENERIC_ROOT}.`,
    txtRecords: [],
    txtRrsigs: [],
    aa: true,
  };
  const dns = await startLoopbackDnsAuthority(() => zoneState);
  t.after(() => dns.close());

  const ticks = [1_790_000_000, 1_790_000_018];
  let tickIndex = 0;
  let originalNonce = "";

  const result = await gatherAndVerifyHnsCustodyProof({
    mode: "retain",
    root: GENERIC_ROOT,
    expectedNsTargets: GENERIC_NS,
    hsdNode: { nodeUrl: hsd.url, expectedNetwork: "main", authCredential: "fixture-loopback-auth" },
    dnsAuthority: { host: "127.0.0.1", port: dns.port },
    clock: () => ticks[Math.min(tickIndex++, ticks.length - 1)]!,
    publishChallenge: async (challenge, anchor) => {
      assert.equal(anchor.chainHeight, 360290);
      assert.equal(anchor.blockTimeSeconds, FIXTURE_BLOCK_TIME);
      assert.equal(anchor.nameState, "CLOSED");
      originalNonce = challenge.nonceHex;
      zoneState = populateSignedZone({ ksk, zsk, challenge, now: challenge.issuedAtSeconds });
      // Mutate callback arguments in-place to prove detached copy isolation.
      anchor.chainHeight = 999_999;
      anchor.bestBlockHash = ALT_BLOCK_HASH;
      challenge.nonceHex = "00".repeat(24);
      challenge.txtOwner = "_tampered.exampletld.";
    },
  });

  assert.equal(sawAuth, true);
  assert.equal(result.mode, "hsd_anchored_proof");
  assert.equal(result.branch, "retain");
  assert.equal(result.updateRequired, false);
  assert.equal(result.hsdAnchor.chainHeight, 360290);
  assert.equal(result.hsdAnchor.bestBlockHash, FIXTURE_BLOCK_HASH);
  assert.equal(result.hsdAnchor.blockTimeSeconds, FIXTURE_BLOCK_TIME);
  assert.equal(result.hsdAnchor.nameState, "CLOSED");
  assert.equal(result.issuedAtSeconds, 1_790_000_000);
  assert.equal(result.observedAtSeconds, 1_790_000_018);
  assert.equal(result.challengeWindowSeconds, 18);
  assert.equal(result.verifiedKskKeyTag, ksk.keyTag);
  assert.equal(result.verifiedTxtSignerKeyTag, zsk.keyTag);
  assert.equal(result.nonceHex, originalNonce);

  const g8Checked = verifyCustodyEvidenceForParentDs(result.proofInput, `${GENERIC_ROOT}.`);
  assert.equal(g8Checked.source.mode, "operator_supplied_proof");
  assert.equal(g8Checked.parentDs.length, 2);
  assert.deepEqual(
    g8Checked.parentDs.map((d) => d.digestType).sort((a, b) => a - b),
    [2, 4],
  );
  assert.equal(
    g8Checked.parentDs.every((d) => d.keyTag === ksk.keyTag),
    true,
  );

  // Independent digest recomputation, G8 custodyEvidenceSha256 equality, and tamper control.
  const recomputedProofInputSha = sha256Test(result.proofInput);
  assert.equal(result.proofInputSha256, recomputedProofInputSha);
  assert.equal(result.proofInputSha256, g8Checked.source.custodyEvidenceSha256);
  const { proofInput: rawProofInput, proofSha256: _ignoredProofSha, ...summaryWithoutRaw } = result;
  assert.equal(result.proofSha256, sha256Test({ summary: summaryWithoutRaw, proofInput: rawProofInput }));
  const tamperedInput = structuredClone(rawProofInput);
  tamperedInput.nonceHex = "ff".repeat(24);
  assert.notEqual(sha256Test(tamperedInput), result.proofInputSha256);
  assert.notEqual(sha256Test({ summary: summaryWithoutRaw, proofInput: tamperedInput }), result.proofSha256);
});

test("single-run replace branch signs with replacementKsk, emits both [2,4] DS pairs, and falls back to TCP on UDP TC=1", async (t) => {
  const oldKsk = makeP256Key(257);
  const replacementKsk = makeDistinctKsk(oldKsk.keyTag);
  const zsk = makeP256Key(256);
  const resource = buildResourceForKsk(oldKsk);

  const hsd = await startLoopbackHsdNode(
    buildStandardHsdHandler({ chain: "regtest", blocks: 500, resource }),
  );
  t.after(() => hsd.close());

  let zoneState: ControlledZoneState = {
    dnskeys: [],
    dnskeyRrsigs: [],
    txtOwner: `_custody.${GENERIC_ROOT}.`,
    txtRecords: [],
    txtRrsigs: [],
    aa: true,
    udpTruncated: true,
  };
  const dns = await startLoopbackDnsAuthority(() => zoneState);
  t.after(() => dns.close());

  const ticks = [1_790_001_000, 1_790_001_045];
  let idx = 0;

  const result = await gatherAndVerifyHnsCustodyProof({
    mode: "replace",
    root: GENERIC_ROOT,
    expectedNsTargets: GENERIC_NS,
    replacementDnskey: replacementKsk.dnskey,
    hsdNode: { nodeUrl: hsd.url, expectedNetwork: "regtest" },
    dnsAuthority: { host: "127.0.0.1", port: dns.port },
    clock: () => ticks[Math.min(idx++, ticks.length - 1)]!,
    publishChallenge: async (challenge) => {
      zoneState = populateSignedZone({
        ksk: replacementKsk,
        zsk,
        challenge,
        now: challenge.issuedAtSeconds,
        udpTruncated: true,
      });
    },
  });

  assert.equal(result.branch, "replace");
  assert.equal(result.updateRequired, true);
  assert.equal(result.verifiedKskKeyTag, replacementKsk.keyTag);
  assert.equal(result.anchoredDs.length, 2);
  assert.deepEqual(
    result.anchoredDs.map((d) => d.digestType).sort((a, b) => a - b),
    [2, 4],
  );
  assert.equal(result.anchoredDs.every((d) => d.keyTag === oldKsk.keyTag), true);
  assert.equal(result.replacementDs?.length, 2);
  assert.deepEqual(
    result.replacementDs?.map((d) => d.digestType).sort((a, b) => a - b),
    [2, 4],
  );
  assert.equal(result.replacementDs?.every((d) => d.keyTag === replacementKsk.keyTag), true);
  assert.match(result.candidateResourceSha256 ?? "", /^[0-9a-f]{64}$/);
});

test("poll retries TXT NXDOMAIN and stale read within 300s window, caps wait, and rejects mid-poll clock regression", async (t) => {
  const ksk = makeP256Key(257);
  const zsk = makeP256Key(256);
  const resource = buildResourceForKsk(ksk);

  const hsd = await startLoopbackHsdNode(
    buildStandardHsdHandler({ chain: "main", blocks: 360291, resource }),
  );
  t.after(() => hsd.close());

  let readyChallenge: CustodyChallengeMarker | null = null;
  let dnsReads = 0;
  const dns = await startLoopbackDnsAuthority(() => {
    dnsReads += 1;
    if (dnsReads <= 4 || !readyChallenge) {
      return {
        dnskeys: [ksk.dnskey, zsk.dnskey],
        dnskeyRrsigs: [],
        txtOwner: `_custody.${GENERIC_ROOT}.`,
        txtRecords: [],
        txtRrsigs: [],
        aa: true,
        txtNxdomain: true,
      };
    }
    return populateSignedZone({ ksk, zsk, challenge: readyChallenge, now: readyChallenge.issuedAtSeconds });
  });
  t.after(() => dns.close());

  const ticks = [1_790_002_000, 1_790_002_295, 1_790_002_298];
  let idx = 0;
  const sleepCalls: number[] = [];

  const result = await gatherAndVerifyHnsCustodyProof({
    mode: "retain",
    root: GENERIC_ROOT,
    expectedNsTargets: GENERIC_NS,
    hsdNode: { nodeUrl: hsd.url, expectedNetwork: "main" },
    dnsAuthority: { host: "127.0.0.1", port: dns.port },
    clock: () => ticks[Math.min(idx++, ticks.length - 1)]!,
    poll: {
      maxAttempts: 3,
      intervalMs: 30_000,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
    },
    publishChallenge: async (challenge) => {
      readyChallenge = challenge;
    },
  });

  // At +295s of 300s window, 30_000ms wait must be capped to remaining 5_000ms.
  assert.deepEqual(sleepCalls, [5_000]);
  assert.equal(result.challengeWindowSeconds, 298);

  // Mid-poll clock regression: attempt 0 at +280s (NXDOMAIN) -> attempt 1 regresses to +10s.
  dnsReads = 0;
  const regressedPollTicks = [1_790_002_500, 1_790_002_780, 1_790_002_510];
  let regPollIdx = 0;
  await assert.rejects(
    () =>
      gatherAndVerifyHnsCustodyProof({
        mode: "retain",
        root: GENERIC_ROOT,
        expectedNsTargets: GENERIC_NS,
        hsdNode: { nodeUrl: hsd.url, expectedNetwork: "main" },
        dnsAuthority: { host: "127.0.0.1", port: dns.port },
        clock: () => regressedPollTicks[Math.min(regPollIdx++, regressedPollTicks.length - 1)]!,
        poll: { maxAttempts: 2, intervalMs: 1, sleep: async () => {} },
        publishChallenge: async (challenge) => {
          readyChallenge = challenge;
        },
      }),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_clock_regression",
  );
});

test("fails closed on >300s window, clock regression, invalid window cap, and invalid poll.intervalMs", async (t) => {
  const ksk = makeP256Key(257);
  const zsk = makeP256Key(256);
  const resource = buildResourceForKsk(ksk);

  const hsd = await startLoopbackHsdNode(
    buildStandardHsdHandler({ chain: "main", blocks: 360292, resource }),
  );
  t.after(() => hsd.close());

  let zoneState: ControlledZoneState = {
    dnskeys: [],
    dnskeyRrsigs: [],
    txtOwner: `_custody.${GENERIC_ROOT}.`,
    txtRecords: [],
    txtRrsigs: [],
    aa: true,
  };
  const dns = await startLoopbackDnsAuthority(() => zoneState);
  t.after(() => dns.close());

  await assert.rejects(
    () =>
      gatherAndVerifyHnsCustodyProof({
        mode: "retain",
        root: GENERIC_ROOT,
        expectedNsTargets: GENERIC_NS,
        hsdNode: { nodeUrl: hsd.url, expectedNetwork: "main" },
        dnsAuthority: { host: "127.0.0.1", port: dns.port },
        maxChallengeWindowSeconds: 301,
        publishChallenge: async () => {},
      }),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_window_invalid",
  );

  for (const badInterval of [-1, 60_001]) {
    await assert.rejects(
      () =>
        gatherAndVerifyHnsCustodyProof({
          mode: "retain",
          root: GENERIC_ROOT,
          expectedNsTargets: GENERIC_NS,
          hsdNode: { nodeUrl: hsd.url, expectedNetwork: "main" },
          dnsAuthority: { host: "127.0.0.1", port: dns.port },
          poll: { maxAttempts: 2, intervalMs: badInterval },
          publishChallenge: async () => {},
        }),
      (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_poll_invalid",
    );
  }

  const expiredTicks = [1_790_003_000, 1_790_003_301];
  let expiredIdx = 0;
  await assert.rejects(
    () =>
      gatherAndVerifyHnsCustodyProof({
        mode: "retain",
        root: GENERIC_ROOT,
        expectedNsTargets: GENERIC_NS,
        hsdNode: { nodeUrl: hsd.url, expectedNetwork: "main" },
        dnsAuthority: { host: "127.0.0.1", port: dns.port },
        clock: () => expiredTicks[Math.min(expiredIdx++, 1)]!,
        publishChallenge: async (challenge) => {
          zoneState = populateSignedZone({ ksk, zsk, challenge, now: challenge.issuedAtSeconds });
        },
      }),
    (err: unknown) =>
      err instanceof HnsCustodyGatherError && err.code === "hns_custody_challenge_window_exceeded",
  );

  const regressedTicks = [1_790_003_500, 1_790_003_499];
  let regIdx = 0;
  await assert.rejects(
    () =>
      gatherAndVerifyHnsCustodyProof({
        mode: "retain",
        root: GENERIC_ROOT,
        expectedNsTargets: GENERIC_NS,
        hsdNode: { nodeUrl: hsd.url, expectedNetwork: "main" },
        dnsAuthority: { host: "127.0.0.1", port: dns.port },
        clock: () => regressedTicks[Math.min(regIdx++, 1)]!,
        publishChallenge: async (challenge) => {
          zoneState = populateSignedZone({ ksk, zsk, challenge, now: challenge.issuedAtSeconds });
        },
      }),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_clock_regression",
  );
});

test("fails closed on untrusted URLs, missing/low main progress, header mismatch, oversized body, and never echoes remote fields or credentials", async (t) => {
  for (const bad of [
    "http://198.51.100.10:12037",
    "https://user:pass@127.0.0.1:12037",
    "http://127.0.0.1:12037?",
    "http://127.0.0.1:12037#",
    "http://127.0.0.1:12037/?q=1",
  ]) {
    assert.throws(
      () => parseTrustedHsdNodeUrl(bad),
      (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_hsd_url_invalid",
    );
  }

  let mode:
    | "network"
    | "missing_sync"
    | "low_progress"
    | "ibd"
    | "header_mismatch"
    | "weird_state"
    | "tip_drift"
    | "oversized"
    | "http_500"
    | "healthy" = "network";
  let driftedTips = 0;
  const heightByTipHash = new Map<string, number>();

  const hsd = await startLoopbackHsdNode((method, params) => {
    if (mode === "http_500") return { status: 500, body: { error: "internal" } };
    if (mode === "oversized") return { rawText: `{"result":"${"x".repeat(1_048_600)}"}` };
    if (method === "getblockchaininfo") {
      // Under tip_drift every read sees a new tip, and getblockheader answers for the exact
      // tip requested, so only the before/after comparison can refuse.
      if (mode === "tip_drift") driftedTips += 1;
      const blocks = mode === "tip_drift" ? 360290 + driftedTips : 360290;
      const bestblockhash =
        mode === "tip_drift" ? driftedTips.toString(16).padStart(64, "0") : FIXTURE_BLOCK_HASH;
      heightByTipHash.set(bestblockhash, blocks);
      const base: Record<string, unknown> = {
        chain: mode === "network" ? "arbitrary-remote-chain-echo" : "main",
        blocks,
        bestblockhash,
      };
      if (mode === "missing_sync") return { body: { result: base } };
      if (mode === "low_progress") {
        base.verificationprogress = 0.999;
        base.initialblockdownload = false;
        return { body: { result: base } };
      }
      base.verificationprogress = 1;
      base.initialblockdownload = mode === "ibd";
      return { body: { result: base } };
    }
    if (method === "getblockheader") {
      const requestedHash = String(params[0]);
      return {
        body: {
          result: {
            hash: mode === "header_mismatch" ? ALT_BLOCK_HASH : requestedHash,
            height: heightByTipHash.get(requestedHash),
            time: FIXTURE_BLOCK_TIME,
          },
        },
      };
    }
    if (method === "getnameinfo") {
      return {
        body: {
          result: {
            info: { state: mode === "weird_state" ? "REMOTE_UNTRUSTED_STATE_TEXT" : "CLOSED" },
          },
        },
      };
    }
    return { body: { result: { records: [] } } };
  });
  t.after(() => hsd.close());

  await assert.rejects(
    () => readTrustedHsdAnchor({ nodeUrl: hsd.url, expectedNetwork: "main" }, GENERIC_ROOT),
    (err: unknown) =>
      err instanceof HnsCustodyGatherError &&
      err.code === "hns_custody_hsd_network_mismatch" &&
      !err.message.includes("arbitrary-remote-chain-echo"),
  );
  // Positive control: without an injected fault this node is accepted.
  mode = "healthy";
  const healthy = await readTrustedHsdAnchor({ nodeUrl: hsd.url, expectedNetwork: "main" }, GENERIC_ROOT);
  assert.equal(healthy.anchor.chainHeight, 360290);
  assert.equal(healthy.anchor.bestBlockHash, FIXTURE_BLOCK_HASH);
  mode = "missing_sync";
  await assert.rejects(
    () => readTrustedHsdAnchor({ nodeUrl: hsd.url, expectedNetwork: "main" }, GENERIC_ROOT),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_hsd_not_synced",
  );
  mode = "low_progress";
  await assert.rejects(
    () => readTrustedHsdAnchor({ nodeUrl: hsd.url, expectedNetwork: "main" }, GENERIC_ROOT),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_hsd_not_synced",
  );
  mode = "ibd";
  await assert.rejects(
    () => readTrustedHsdAnchor({ nodeUrl: hsd.url, expectedNetwork: "main" }, GENERIC_ROOT),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_hsd_not_synced",
  );
  mode = "header_mismatch";
  await assert.rejects(
    () => readTrustedHsdAnchor({ nodeUrl: hsd.url, expectedNetwork: "main" }, GENERIC_ROOT),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_hsd_tip_changed",
  );
  mode = "weird_state";
  await assert.rejects(
    () => readTrustedHsdAnchor({ nodeUrl: hsd.url, expectedNetwork: "main" }, GENERIC_ROOT),
    (err: unknown) =>
      err instanceof HnsCustodyGatherError &&
      err.code === "hns_custody_name_not_closed" &&
      !err.message.includes("REMOTE_UNTRUSTED_STATE_TEXT"),
  );
  mode = "tip_drift";
  await assert.rejects(
    () => readTrustedHsdAnchor({ nodeUrl: hsd.url, expectedNetwork: "main" }, GENERIC_ROOT),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_hsd_tip_changed",
  );
  mode = "oversized";
  await assert.rejects(
    () => readTrustedHsdAnchor({ nodeUrl: hsd.url, expectedNetwork: "main" }, GENERIC_ROOT),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_hsd_response_too_large",
  );
  mode = "http_500";
  const sentinelAuth = "sentinel-loopback-auth-value";
  await assert.rejects(
    () =>
      readTrustedHsdAnchor(
        { nodeUrl: hsd.url, expectedNetwork: "main", authCredential: sentinelAuth },
        GENERIC_ROOT,
      ),
    (err: unknown) =>
      err instanceof HnsCustodyGatherError &&
      err.code === "hns_custody_hsd_http_error" &&
      !err.message.includes(sentinelAuth),
  );
});

test("fails closed on final TC=true (TCP and injected), non-authoritative DNS, tampered TXT, and malformed nonce", async (t) => {
  const ksk = makeP256Key(257);
  const zsk = makeP256Key(256);
  const resource = buildResourceForKsk(ksk);

  const hsd = await startLoopbackHsdNode(
    buildStandardHsdHandler({ chain: "main", blocks: 360295, resource }),
  );
  t.after(() => hsd.close());

  let zoneState: ControlledZoneState = {
    dnskeys: [],
    dnskeyRrsigs: [],
    txtOwner: `_custody.${GENERIC_ROOT}.`,
    txtRecords: [],
    txtRrsigs: [],
    aa: false,
  };
  const dns = await startLoopbackDnsAuthority(() => zoneState);
  t.after(() => dns.close());

  await assert.rejects(
    () =>
      gatherAndVerifyHnsCustodyProof({
        mode: "retain",
        root: GENERIC_ROOT,
        expectedNsTargets: GENERIC_NS,
        hsdNode: { nodeUrl: hsd.url, expectedNetwork: "main" },
        dnsAuthority: { host: "127.0.0.1", port: dns.port },
        generateNonceHex: () => "not-a-valid-48-hex-nonce",
        publishChallenge: async () => {},
      }),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_nonce_invalid",
  );

  // TCP response still marked TC=true must fail closed with hns_custody_dns_truncated.
  await assert.rejects(
    () =>
      gatherAndVerifyHnsCustodyProof({
        mode: "retain",
        root: GENERIC_ROOT,
        expectedNsTargets: GENERIC_NS,
        hsdNode: { nodeUrl: hsd.url, expectedNetwork: "main" },
        dnsAuthority: { host: "127.0.0.1", port: dns.port },
        clock: () => 1_790_004_000,
        publishChallenge: async (challenge) => {
          zoneState = populateSignedZone({
            ksk,
            zsk,
            challenge,
            now: challenge.issuedAtSeconds,
            aa: true,
            udpTruncated: true,
            tcpTruncated: true,
          });
        },
      }),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_dns_truncated",
  );

  // Injected queryDns returning TC=true must also fail closed with hns_custody_dns_truncated.
  await assert.rejects(
    () =>
      gatherAndVerifyHnsCustodyProof({
        mode: "retain",
        root: GENERIC_ROOT,
        expectedNsTargets: GENERIC_NS,
        hsdNode: { nodeUrl: hsd.url, expectedNetwork: "main" },
        dnsAuthority: {
          host: "127.0.0.1",
          port: dns.port,
          queryDns: async () => ({
            rcode: "NOERROR",
            rcodeNum: 0,
            aa: true,
            tc: true,
            rd: false,
            ra: false,
            ad: false,
            cd: false,
            answers: [],
            authorities: [],
            additionals: [],
          }),
        },
        clock: () => 1_790_004_000,
        publishChallenge: async () => {},
      }),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_dns_truncated",
  );

  await assert.rejects(
    () =>
      gatherAndVerifyHnsCustodyProof({
        mode: "retain",
        root: GENERIC_ROOT,
        expectedNsTargets: GENERIC_NS,
        hsdNode: { nodeUrl: hsd.url, expectedNetwork: "main" },
        dnsAuthority: { host: "127.0.0.1", port: dns.port },
        clock: () => 1_790_004_000,
        publishChallenge: async (challenge) => {
          zoneState = populateSignedZone({ ksk, zsk, challenge, now: challenge.issuedAtSeconds, aa: false });
        },
      }),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_dns_not_authoritative",
  );

  await assert.rejects(
    () =>
      gatherAndVerifyHnsCustodyProof({
        mode: "retain",
        root: GENERIC_ROOT,
        expectedNsTargets: GENERIC_NS,
        hsdNode: { nodeUrl: hsd.url, expectedNetwork: "main" },
        dnsAuthority: { host: "127.0.0.1", port: dns.port },
        clock: () => 1_790_004_000,
        publishChallenge: async (challenge) => {
          zoneState = populateSignedZone({
            ksk,
            zsk,
            challenge,
            now: challenge.issuedAtSeconds,
            aa: true,
            tamperTxt: "v=pirate-hns-custody-1;root=exampletld;ts=1790004000;nonce=" + "00".repeat(24),
          });
        },
      }),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_verification_failed",
  );

  // Rejected DNS transport wraps host/port/parser details into a fixed category with zero echo.
  await assert.rejects(
    () =>
      gatherAndVerifyHnsCustodyProof({
        mode: "retain",
        root: GENERIC_ROOT,
        expectedNsTargets: GENERIC_NS,
        hsdNode: { nodeUrl: hsd.url, expectedNetwork: "main" },
        dnsAuthority: {
          host: "127.0.0.1",
          port: dns.port,
          queryDns: async () => {
            throw new Error("DNS UDP timeout querying exampletld. DNSKEY at 198.51.100.77:5353 (parser-detail)");
          },
        },
        clock: () => 1_790_004_000,
        publishChallenge: async () => {},
      }),
    (err: unknown) =>
      err instanceof HnsCustodyGatherError &&
      err.code === "hns_custody_dns_transport_failed" &&
      !err.message.includes("198.51.100.77") &&
      !err.message.includes("parser-detail"),
  );

  // Lowercase synthetic remote HSD record type maps to closed category without echoing remote type string.
  const synthResource: HsdResource = {
    records: [
      ...resource.records,
      { type: "synth_remote_tag" },
    ],
  };
  const synthHsd = await startLoopbackHsdNode(
    buildStandardHsdHandler({ chain: "main", blocks: 360296, resource: synthResource }),
  );
  t.after(() => synthHsd.close());
  await assert.rejects(
    () =>
      gatherAndVerifyHnsCustodyProof({
        mode: "retain",
        root: GENERIC_ROOT,
        expectedNsTargets: GENERIC_NS,
        hsdNode: { nodeUrl: synthHsd.url, expectedNetwork: "main" },
        dnsAuthority: { host: "127.0.0.1", port: dns.port },
        clock: () => 1_790_004_000,
        publishChallenge: async (challenge) => {
          zoneState = populateSignedZone({ ksk, zsk, challenge, now: challenge.issuedAtSeconds, aa: true });
        },
      }),
    (err: unknown) =>
      err instanceof HnsCustodyGatherError &&
      err.code === "hns_custody_verification_failed" &&
      err.reasons.includes("unexpected_hsd_record_type") &&
      !err.message.includes("synth_remote_tag"),
  );
});

test("surfaces the exact PowerDNS timeout code from a real stalled publish, hides remote detail, and refuses suffixed lookalikes", { timeout: 60_000 }, async (t) => {
  const sentinel = "stalled-pdns-credential-sentinel-412";
  const hsd = await startLoopbackHsdNode(
    buildStandardHsdHandler({ chain: "regtest", blocks: 510, resource: buildResourceForKsk(makeP256Key(257)) }),
  );
  t.after(() => hsd.close());

  const pdnsRequests: string[] = [];
  const stalledPdns = http.createServer((req, res) => {
    pdnsRequests.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.write(`[{"type":"ConfigSetting","name":"${sentinel}"`);
  });
  const stalledPdnsListener = await listenLoopbackHttp(stalledPdns);
  t.after(() => stalledPdnsListener.close());

  let dnsQueries = 0;
  const gather = (publishChallenge: HnsCustodyGatherInput["publishChallenge"]) =>
    gatherAndVerifyHnsCustodyProof({
      mode: "retain",
      root: GENERIC_ROOT,
      expectedNsTargets: GENERIC_NS,
      hsdNode: { nodeUrl: hsd.url, expectedNetwork: "regtest" },
      dnsAuthority: {
        host: "127.0.0.1",
        port: 53,
        queryDns: async () => {
          dnsQueries += 1;
          throw new Error("unexpected_dns_query");
        },
      },
      clock: () => 1_790_005_000,
      publishChallenge,
    });

  const startedAt = performance.now();
  await assert.rejects(
    () =>
      gather(
        createPowerDnsCustodyChallengePublisher({
          pdns: new PowerDnsClient({
            apiBaseUrl: `http://127.0.0.1:${stalledPdnsListener.port}`,
            apiKey: "pdns-fixture",
          }),
          expectedZone: `${GENERIC_ROOT}.`,
        }),
      ),
    (err: unknown) =>
      err instanceof HnsCustodyGatherError &&
      err.code === "hns_custody_pdns_timeout" &&
      err.message === "hns_custody_pdns_timeout" &&
      err.reasons.length === 0 &&
      err.cause === undefined,
  );
  const elapsedMs = performance.now() - startedAt;
  assert.ok(elapsedMs >= 4_900 && elapsedMs < 8_000, `took ${elapsedMs}ms`);
  assert.deepEqual(pdnsRequests, ["GET /api/v1/servers/localhost/config"]);

  for (const lookalike of [
    `hns_custody_pdns_timeout: ${sentinel}`,
    `hns_custody_pdns_timeout_${sentinel}`,
    `${sentinel} hns_custody_pdns_timeout`,
    `hns_custody_pdns_zone_serial_zero: ${sentinel}`,
  ]) {
    await assert.rejects(
      () =>
        gather(async () => {
          throw new Error(lookalike);
        }),
      (err: unknown) =>
        err instanceof HnsCustodyGatherError &&
        err.code === "hns_custody_challenge_publish_failed" &&
        err.message === "hns_custody_challenge_publish_failed",
    );
  }
  assert.equal(dnsQueries, 0);
});

test("names a zero PowerDNS zone serial exactly, writes nothing, and keeps other invalid serials generic", async (t) => {
  const hsd = await startLoopbackHsdNode(
    buildStandardHsdHandler({ chain: "regtest", blocks: 510, resource: buildResourceForKsk(makeP256Key(257)) }),
  );
  t.after(() => hsd.close());

  const zonePath = `/api/v1/servers/localhost/zones/${GENERIC_ROOT}.`;
  let serial: unknown = 0;
  let pdnsRequests: string[] = [];
  const pdnsServer = http.createServer((req, res) => {
    pdnsRequests.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify(
        req.url === zonePath
          ? { name: `${GENERIC_ROOT}.`, serial, dnssec: true, rrsets: [] }
          : [{ type: "ConfigSetting", name: "direct-dnskey", value: "yes" }],
      ),
    );
  });
  const pdnsListener = await listenLoopbackHttp(pdnsServer);
  t.after(() => pdnsListener.close());

  for (const [value, code] of [
    [0, "hns_custody_pdns_zone_serial_zero"],
    [-1, "hns_custody_challenge_publish_failed"],
    ["0", "hns_custody_challenge_publish_failed"],
    [null, "hns_custody_challenge_publish_failed"],
  ] as const) {
    serial = value;
    pdnsRequests = [];
    await assert.rejects(
      () =>
        gatherAndVerifyHnsCustodyProof({
          mode: "retain",
          root: GENERIC_ROOT,
          expectedNsTargets: GENERIC_NS,
          hsdNode: { nodeUrl: hsd.url, expectedNetwork: "regtest" },
          dnsAuthority: {
            host: "127.0.0.1",
            port: 53,
            queryDns: async () => {
              throw new Error("unexpected_dns_query");
            },
          },
          clock: () => 1_790_005_000,
          publishChallenge: createPowerDnsCustodyChallengePublisher({
            pdns: new PowerDnsClient({ apiBaseUrl: `http://127.0.0.1:${pdnsListener.port}`, apiKey: "pdns-fixture" }),
            expectedZone: `${GENERIC_ROOT}.`,
          }),
        }),
      (err: unknown) => err instanceof HnsCustodyGatherError && err.code === code && err.message === code,
      String(value),
    );
    assert.deepEqual(pdnsRequests, ["GET /api/v1/servers/localhost/config", `GET ${zonePath}`]);
  }
});
