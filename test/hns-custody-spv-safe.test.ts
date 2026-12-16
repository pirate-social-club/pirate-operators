// Offline behavioral tests for hsd 8.0.0 SPV safe=true reads on mainnet
// (lib/node/rpc.js:3117-3135), header binding, stale/missing refusal, and
// retain-only anchored custody proof. Generic fixture labels only.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from "node:crypto";
import dgram from "node:dgram";
import http from "node:http";
import net from "node:net";
import { test } from "node:test";
import {
  gatherAndVerifyHnsCustodyProof,
  HnsCustodyGatherError,
  readTrustedHsdAnchor,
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
const observer = observe("spv");

const GENERIC_ROOT = "exampletld";
const GENERIC_NS = ["rehearsal-v1.hnsnode.dev."];
const BLOCK_HASH = "e5".repeat(32);
const ALT_HASH = "f6".repeat(32);
const NOW_SECONDS = 1_790_200_000;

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

function buildDnsWireResponse(
  request: Uint8Array,
  answers: ReadonlyArray<{ name: string; type: number; ttl: number; rdata: Uint8Array }>,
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
  view.setUint16(2, 0x8400);
  view.setUint16(4, 1);
  view.setUint16(6, answers.length);
  out.set(qBytes, 12);
  let off = 12 + qBytes.length;
  for (const chunk of rrChunks) {
    out.set(chunk, off);
    off += chunk.length;
  }
  return out;
}

async function startMockSpvHsd(
  onRpc: (method: string, params: unknown[]) => unknown,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      observer.step("rpc");
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { method: string; params: unknown[] };
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ result: onRpc(parsed.method, parsed.params) }));
    });
  });
  observer.watch("http", server);
  const { port, close } = await listenLoopbackHttp(server);
  return { url: `http://127.0.0.1:${port}`, close };
}

test("mainnet SPV gather sends safe=true for both getnameinfo and getnameresource, binds header, and completes retain proof", async (t) => {
  const ksk = makeP256Key(257);
  const zsk = makeP256Key(256);
  const resource = buildResource(ksk);
  const observedRpcs: Array<{ method: string; params: unknown[] }> = [];

  const hsd = await startMockSpvHsd((method, params) => {
    observedRpcs.push({ method, params });
    if (method === "getblockchaininfo") {
      return {
        chain: "main",
        blocks: 360348,
        bestblockhash: BLOCK_HASH,
        verificationprogress: 1,
        initialblockdownload: false,
      };
    }
    if (method === "getblockheader") {
      return { hash: BLOCK_HASH, height: 360348, time: NOW_SECONDS - 600 };
    }
    // Mirror hsd 8.0.0 lib/node/rpc.js:3117-3135: SPV returns null unless safe === true.
    if (method === "getnameinfo") {
      return params[1] === true ? { info: { state: "CLOSED" } } : null;
    }
    if (method === "getnameresource") {
      return params[1] === true ? resource : null;
    }
    return null;
  });
  t.after(() => hsd.close());

  let zoneAnswers: {
    dnskeys: DnskeyRecord[];
    dnskeyRrsigs: CustodyRrsigInput[];
    txtOwner: string;
    txtRecords: string[][];
    txtRrsigs: CustodyRrsigInput[];
  } = { dnskeys: [], dnskeyRrsigs: [], txtOwner: `_custody.${GENERIC_ROOT}.`, txtRecords: [], txtRrsigs: [] };

  const answerWire = (req: Uint8Array): Uint8Array => {
    const q = readQname(req, 12);
    const qtype = new DataView(req.buffer, req.byteOffset, req.byteLength).getUint16(q.next);
    const answers: Array<{ name: string; type: number; ttl: number; rdata: Uint8Array }> = [];
    if (qtype === DNS_TYPE_CODES.DNSKEY) {
      for (const dk of zoneAnswers.dnskeys) answers.push({ name: q.name, type: DNS_TYPE_CODES.DNSKEY, ttl: 300, rdata: dnskeyRdataBytes(dk) });
      for (const s of zoneAnswers.dnskeyRrsigs) answers.push({ name: q.name, type: DNS_TYPE_CODES.RRSIG, ttl: 300, rdata: encodeRrsigRdata(s) });
    } else if (qtype === DNS_TYPE_CODES.TXT && q.name === zoneAnswers.txtOwner.toLowerCase()) {
      for (const tr of zoneAnswers.txtRecords) answers.push({ name: q.name, type: DNS_TYPE_CODES.TXT, ttl: 300, rdata: encodeTxtRdata(tr) });
      for (const s of zoneAnswers.txtRrsigs) answers.push({ name: q.name, type: DNS_TYPE_CODES.RRSIG, ttl: 300, rdata: encodeRrsigRdata(s) });
    }
    return buildDnsWireResponse(req, answers);
  };
  const createUdp = (): dgram.Socket => {
    const udp = dgram.createSocket("udp4");
    observer.watch("udp", udp);
    udp.on("message", (msg, rinfo) => {
      const req = new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength);
      udp.send(answerWire(req), rinfo.port, rinfo.address);
    });
    return udp;
  };
  const createTcp = (): net.Server => {
    const tcp = makeTcp();
    observer.watch("tcp", tcp);
    return tcp;
  };
  const makeTcp = (): net.Server => net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    sock.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const len = buf.readUInt16BE(0);
        if (buf.length < 2 + len) break;
        const req = new Uint8Array(buf.subarray(2, 2 + len));
        buf = buf.subarray(2 + len);
        const reply = answerWire(req);
        const frame = Buffer.alloc(2 + reply.length);
        frame.writeUInt16BE(reply.length, 0);
        Buffer.from(reply).copy(frame, 2);
        sock.write(frame);
      }
    });
  });
  const dns = await bindLoopbackDnsPair({ createUdp, createTcp });
  t.after(() => dns.close());

  const res = await gatherAndVerifyHnsCustodyProof({
    mode: "retain",
    root: GENERIC_ROOT,
    expectedNsTargets: GENERIC_NS,
    hsdNode: {
      nodeUrl: hsd.url,
      expectedNetwork: "main",
      maxBlockHeaderAgeSeconds: 3_600,
      clock: () => NOW_SECONDS,
    },
    dnsAuthority: { host: "127.0.0.1", port: dns.port },
    clock: () => NOW_SECONDS,
    publishChallenge: async (challenge: CustodyChallengeMarker) => {
      const rootFqdn = `${GENERIC_ROOT}.`;
      const dnskeys = [ksk.dnskey, zsk.dnskey, challenge.dnskey];
      zoneAnswers = {
        dnskeys,
        dnskeyRrsigs: [
          signRrset({
            ownerName: rootFqdn,
            rrtype: DNS_TYPE_CODES.DNSKEY,
            labels: 1,
            rrsetRdatas: dnskeys.map((d) => dnskeyRdataBytes(d)),
            signerZone: rootFqdn,
            key: ksk,
            inception: NOW_SECONDS - 60,
            expiration: NOW_SECONDS + 7 * 24 * 60 * 60,
          }),
        ],
        txtOwner: challenge.txtOwner,
        txtRecords: [[challenge.txtValue]],
        txtRrsigs: [
          signRrset({
            ownerName: challenge.txtOwner,
            rrtype: DNS_TYPE_CODES.TXT,
            labels: 2,
            rrsetRdatas: [[challenge.txtValue]].map((tr) => encodeTxtRdata(tr)),
            signerZone: rootFqdn,
            key: zsk,
            inception: NOW_SECONDS - 60,
            expiration: NOW_SECONDS + 7 * 24 * 60 * 60,
          }),
        ],
      };
    },
  });

  assert.equal(res.branch, "retain");
  assert.equal(res.hsdAnchor.safeRead, true);
  assert.deepEqual(res.transportsVerified, ["udp", "tcp"]);
  assert.equal(res.hsdAnchor.chainHeight, 360348);
  assert.equal(res.hsdAnchor.bestBlockHash, BLOCK_HASH);
  assert.deepEqual(observedRpcs, [
    { method: "getblockchaininfo", params: [] },
    { method: "getblockheader", params: [BLOCK_HASH, true] },
    { method: "getnameinfo", params: [GENERIC_ROOT, true] },
    { method: "getnameresource", params: [GENERIC_ROOT, true] },
    { method: "getblockchaininfo", params: [] },
  ]);
});

test("mainnet SPV gather refuses useSafeTree=false, stale header, header mismatch, and null SPV responses before publishChallenge", async (t) => {
  let mode: "stale_header" | "header_mismatch" | "null_nameinfo" | "null_resource" = "stale_header";
  let rpcCalls = 0;

  const hsd = await startMockSpvHsd((method) => {
    rpcCalls += 1;
    if (method === "getblockchaininfo") {
      return { chain: "main", blocks: 360348, bestblockhash: BLOCK_HASH, verificationprogress: 1, initialblockdownload: false };
    }
    if (method === "getblockheader") {
      return {
        hash: mode === "header_mismatch" ? ALT_HASH : BLOCK_HASH,
        height: 360348,
        time: mode === "stale_header" ? NOW_SECONDS - 4_000 : NOW_SECONDS - 300,
      };
    }
    if (method === "getnameinfo") return mode === "null_nameinfo" ? null : { info: { state: "CLOSED" } };
    if (method === "getnameresource") return mode === "null_resource" ? null : { records: [] };
    return null;
  });
  t.after(() => hsd.close());

  // 1. Explicit useSafeTree: false on main fails closed before any RPC call
  await assert.rejects(
    () => readTrustedHsdAnchor({ nodeUrl: hsd.url, expectedNetwork: "main", useSafeTree: false }, GENERIC_ROOT),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_hsd_safe_tree_required",
  );
  assert.equal(rpcCalls, 0);

  // 2. Stale block header fails closed before publishChallenge
  let publishCalls = 0;
  await assert.rejects(
    () =>
      gatherAndVerifyHnsCustodyProof({
        mode: "retain",
        root: GENERIC_ROOT,
        expectedNsTargets: GENERIC_NS,
        hsdNode: { nodeUrl: hsd.url, expectedNetwork: "main", maxBlockHeaderAgeSeconds: 3_600, clock: () => NOW_SECONDS },
        dnsAuthority: { host: "127.0.0.1", port: 15353 },
        publishChallenge: async () => {
          publishCalls += 1;
        },
      }),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_hsd_header_stale",
  );
  assert.equal(publishCalls, 0);

  // 3. Header hash mismatch fails closed
  mode = "header_mismatch";
  await assert.rejects(
    () => readTrustedHsdAnchor({ nodeUrl: hsd.url, expectedNetwork: "main" }, GENERIC_ROOT),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_hsd_tip_changed",
  );

  // 4. Null getnameinfo (uncommitted in SPV safe tree) fails closed
  mode = "null_nameinfo";
  await assert.rejects(
    () => readTrustedHsdAnchor({ nodeUrl: hsd.url, expectedNetwork: "main" }, GENERIC_ROOT),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_name_not_closed",
  );

  // 5. Null getnameresource (uncommitted in SPV safe tree) fails closed
  mode = "null_resource";
  await assert.rejects(
    () => readTrustedHsdAnchor({ nodeUrl: hsd.url, expectedNetwork: "main" }, GENERIC_ROOT),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_hsd_resource_missing",
  );
});
