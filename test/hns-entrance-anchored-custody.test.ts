// Offline unit and loopback regtest tests for G8 + anchored custody wiring:
// resolveAnchoredCustodyEvidenceForParentDs (retain & replace),
// verifyAnchoredReplacementCommit (candidateResource digest + committed diff),
// and harness/hns-entrance-cli.ts anchoredCustody plan & callback wiring.
// Generic fixture labels only; zero live hsd/DNS/wallet/chain actions.
import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";
import dgram from "node:dgram";
import { chmodSync, existsSync, linkSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  gatherAndVerifyHnsCustodyProof,
  HnsCustodyGatherError,
  readTrustedHsdAnchor,
  verifyAnchoredReplacementCommit,
} from "../deploy/linux/hns-custody-gather.ts";
import {
  buildAnchoredCustodyOptionsFromPlan,
  custodyChallengeJournalPathForPlan,
  HNS_CUSTODY_CHALLENGE_JOURNAL_SCHEMA,
  readHnsCustodyChallengeJournal,
  reconcileAndVerifyHnsEntrance,
  resolveAnchoredCustodyEvidenceForParentDs,
  verifyJoinedHnsEntrance,
} from "../deploy/linux/hns-entrance-join.ts";
import {
  createPowerDnsCustodyChallengePublisher,
  publishCustodyChallengeToPowerDns,
} from "../packages/community-names/hns-entrance-records.ts";
import { PowerDnsClient } from "../packages/community-names/pirate-zone-publisher.ts";
import {
  HNS_ENTRANCE_PLAN_SCHEMA,
  parseHnsEntrancePlan,
  runHnsEntranceCli,
} from "../harness/hns-entrance-cli.ts";
import {
  deriveCustodyChallengeDnskey,
  type CustodyChallengeMarker,
  type CustodyRrsigInput,
  type HsdResource,
} from "../packages/community-names/hns-custody-verifier.ts";
import {
  buildRrsigSignedData,
  computeDnskeyTag,
  computeDsFromDnskey,
  dnskeyRdataBytes,
  formatDsString,
  type DnskeyRecord,
} from "../packages/community-names/hns-ds-lifecycle.ts";
import { DNS_TYPE_CODES } from "../packages/community-names/hns-regtest-dns.ts";
import { encodeName } from "../packages/community-names/v4-codec.ts";
import { bindLoopbackDnsPair, listenLoopbackHttp } from "./fixtures/hns-loopback-dns.ts";

const GENERIC_ROOT = "exampletld";
const GENERIC_SIBLING = "siblingtld";
const GENERIC_NS = ["ns1.example-dns.test."];
const SIBLING_NS = ["ns1.sibling-dns.test."];
const BLOCK_HASH_BEFORE = "c3".repeat(32);
const BLOCK_HASH_AFTER = "d4".repeat(32);
const FIXTURE_BLOCK_TIME = 1_790_100_000;

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).filter((k) => rec[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(",")}}`;
}

function sha256Json(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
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

function buildResourceForKsk(root: string, ns: string, ksk: EphemeralKey): HsdResource {
  const ds2 = computeDsFromDnskey(root, ksk.dnskey, 2);
  const ds4 = computeDsFromDnskey(root, ksk.dnskey, 4);
  return {
    records: [
      { type: "NS", ns },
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

function buildDnsWireResponse(request: Uint8Array, answers: readonly WireAnswer[]): Uint8Array {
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

interface ZoneState {
  dnskeys: DnskeyRecord[];
  dnskeyRrsigs: CustodyRrsigInput[];
  txtOwner: string;
  txtRecords: string[][];
  txtRrsigs: CustodyRrsigInput[];
}

function signZone(ksk: EphemeralKey, zsk: EphemeralKey, challenge: CustodyChallengeMarker): ZoneState {
  const rootFqdn = `${GENERIC_ROOT}.`;
  const dnskeys = [ksk.dnskey, zsk.dnskey, challenge.dnskey];
  const dnskeyRrsigs = [
    signRrset({
      ownerName: rootFqdn,
      rrtype: DNS_TYPE_CODES.DNSKEY,
      labels: 1,
      rrsetRdatas: dnskeys.map((d) => dnskeyRdataBytes(d)),
      signerZone: rootFqdn,
      key: ksk,
      inception: challenge.issuedAtSeconds - 60,
      expiration: challenge.issuedAtSeconds + 7 * 24 * 60 * 60,
    }),
  ];
  const txtRecords = [[challenge.txtValue]];
  const txtRrsigs = [
    signRrset({
      ownerName: challenge.txtOwner,
      rrtype: DNS_TYPE_CODES.TXT,
      labels: 2,
      rrsetRdatas: txtRecords.map((t) => encodeTxtRdata(t)),
      signerZone: rootFqdn,
      key: zsk,
      inception: challenge.issuedAtSeconds - 60,
      expiration: challenge.issuedAtSeconds + 7 * 24 * 60 * 60,
    }),
  ];
  return { dnskeys, dnskeyRrsigs, txtOwner: challenge.txtOwner, txtRecords, txtRrsigs };
}

async function startLoopbackUdpDns(getZone: () => ZoneState): Promise<{ port: number; close: () => Promise<void> }> {
  const answerWire = (req: Uint8Array): Uint8Array => {
    const q = readQname(req, 12);
    const qtype = new DataView(req.buffer, req.byteOffset, req.byteLength).getUint16(q.next);
    const z = getZone();
    const answers: WireAnswer[] = [];
    if (qtype === DNS_TYPE_CODES.DNSKEY) {
      for (const dk of z.dnskeys) answers.push({ name: q.name, type: DNS_TYPE_CODES.DNSKEY, ttl: 300, rdata: dnskeyRdataBytes(dk) });
      for (const s of z.dnskeyRrsigs) answers.push({ name: q.name, type: DNS_TYPE_CODES.RRSIG, ttl: 300, rdata: encodeRrsigRdata(s) });
    } else if (qtype === DNS_TYPE_CODES.TXT && q.name === z.txtOwner.toLowerCase()) {
      for (const t of z.txtRecords) answers.push({ name: q.name, type: DNS_TYPE_CODES.TXT, ttl: 300, rdata: encodeTxtRdata(t) });
      for (const s of z.txtRrsigs) answers.push({ name: q.name, type: DNS_TYPE_CODES.RRSIG, ttl: 300, rdata: encodeRrsigRdata(s) });
    }
    return buildDnsWireResponse(req, answers);
  };
  const createUdp = (): dgram.Socket => {
    const udp = dgram.createSocket("udp4");
    udp.on("message", (msg, rinfo) => {
      const req = new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength);
      udp.send(answerWire(req), rinfo.port, rinfo.address);
    });
    return udp;
  };
  const createTcp = (): net.Server => net.createServer((sock) => {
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
  return bindLoopbackDnsPair({ createUdp, createTcp });
}

interface HsdState {
  chain: "main" | "regtest";
  blocks: number;
  bestblockhash: string;
  resources: Record<string, HsdResource>;
}

async function startStatefulLoopbackHsd(getState: () => HsdState): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { method: string; params: unknown[] };
      const st = getState();
      let body: unknown;
      if (parsed.method === "getblockchaininfo") {
        body = {
          result: {
            chain: st.chain,
            blocks: st.blocks,
            bestblockhash: st.bestblockhash,
            verificationprogress: 1,
            initialblockdownload: false,
          },
        };
      } else if (parsed.method === "getblockheader") {
        body = { result: { hash: st.bestblockhash, height: st.blocks, time: FIXTURE_BLOCK_TIME } };
      } else if (parsed.method === "getnameinfo") {
        body = { result: { info: { state: "CLOSED" } } };
      } else if (parsed.method === "getnameresource") {
        const name = String(parsed.params[0] ?? "");
        body = { result: st.resources[name] ?? { records: [] } };
      } else {
        body = { error: { message: "unknown_method" } };
      }
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(body));
    });
  });
  const { port, close } = await listenLoopbackHttp(server);
  return { url: `http://127.0.0.1:${port}`, close };
}

test("resolveAnchoredCustodyEvidenceForParentDs wires retain proof into hsd_anchored_proof", async (t) => {
  const ksk = makeP256Key(257);
  const zsk = makeP256Key(256);
  const hsdState: HsdState = {
    chain: "regtest",
    blocks: 500,
    bestblockhash: BLOCK_HASH_BEFORE,
    resources: { [GENERIC_ROOT]: buildResourceForKsk(GENERIC_ROOT, GENERIC_NS[0]!, ksk) },
  };
  const hsd = await startStatefulLoopbackHsd(() => hsdState);
  t.after(() => hsd.close());

  let zone: ZoneState = { dnskeys: [], dnskeyRrsigs: [], txtOwner: `_custody.${GENERIC_ROOT}.`, txtRecords: [], txtRrsigs: [] };
  const dns = await startLoopbackUdpDns(() => zone);
  t.after(() => dns.close());

  const ticks = [1_790_100_100, 1_790_100_112];
  let idx = 0;

  const resolved = await resolveAnchoredCustodyEvidenceForParentDs({
    expectedZone: `${GENERIC_ROOT}.`,
    dnsAuthority: { host: "127.0.0.1", port: dns.port },
    anchoredCustody: {
      mode: "retain",
      hsdNode: { nodeUrl: hsd.url, expectedNetwork: "regtest" },
      expectedNsTargets: GENERIC_NS,
      clock: () => ticks[Math.min(idx++, ticks.length - 1)]!,
      publishChallenge: async (challenge) => {
        zone = signZone(ksk, zsk, challenge);
      },
    },
  });

  assert.equal(resolved.source.mode, "hsd_anchored_proof");
  assert.equal(resolved.source.branch, "retain");
  assert.equal(resolved.source.hsdAnchor?.chainHeight, 500);
  assert.equal(resolved.source.proofSha256, resolved.anchoredProof.proofSha256);
  assert.equal(resolved.source.custodyEvidenceSha256, resolved.anchoredProof.proofInputSha256);
  assert.equal(resolved.parentDs.length, 2);
  assert.deepEqual(resolved.parentDs.map((d) => d.digestType).sort((a, b) => a - b), [2, 4]);
  assert.equal(resolved.parentDs.every((d) => d.keyTag === ksk.keyTag), true);
  assert.equal(resolved.committedReplacement, undefined);
});

test("resolveAnchoredCustodyEvidenceForParentDs wires replace + candidate digest + independent committed update diff", async (t) => {
  const oldKsk = makeP256Key(257);
  const replacementKsk = makeDistinctKsk(oldKsk.keyTag);
  const siblingKsk = makeP256Key(257);
  const zsk = makeP256Key(256);

  const beforeRes = buildResourceForKsk(GENERIC_ROOT, GENERIC_NS[0]!, oldKsk);
  const siblingRes = buildResourceForKsk(GENERIC_SIBLING, SIBLING_NS[0]!, siblingKsk);
  const hsdState: HsdState = {
    chain: "regtest",
    blocks: 500,
    bestblockhash: BLOCK_HASH_BEFORE,
    resources: {
      [GENERIC_ROOT]: structuredClone(beforeRes),
      [GENERIC_SIBLING]: structuredClone(siblingRes),
    },
  };
  const hsd = await startStatefulLoopbackHsd(() => hsdState);
  t.after(() => hsd.close());

  let zone: ZoneState = { dnskeys: [], dnskeyRrsigs: [], txtOwner: `_custody.${GENERIC_ROOT}.`, txtRecords: [], txtRrsigs: [] };
  const dns = await startLoopbackUdpDns(() => zone);
  t.after(() => dns.close());

  const ticks = [1_790_100_200, 1_790_100_220];
  let idx = 0;
  let committedCandidateSha = "";

  const resolved = await resolveAnchoredCustodyEvidenceForParentDs({
    expectedZone: `${GENERIC_ROOT}.`,
    dnsAuthority: { host: "127.0.0.1", port: dns.port },
    anchoredCustody: {
      mode: "replace",
      hsdNode: { nodeUrl: hsd.url, expectedNetwork: "regtest" },
      expectedNsTargets: GENERIC_NS,
      replacementDnskey: replacementKsk.dnskey,
      siblingRoot: GENERIC_SIBLING,
      clock: () => ticks[Math.min(idx++, ticks.length - 1)]!,
      publishChallenge: async (challenge) => {
        zone = signZone(replacementKsk, zsk, challenge);
      },
      commitReplacementUpdate: async ({ root, candidateResource, candidateResourceSha256 }) => {
        assert.equal(root, GENERIC_ROOT);
        assert.equal(sha256Json(candidateResource), candidateResourceSha256);
        committedCandidateSha = candidateResourceSha256;
        hsdState.blocks = 502;
        hsdState.bestblockhash = BLOCK_HASH_AFTER;
        hsdState.resources[GENERIC_ROOT] = structuredClone(candidateResource);
      },
    },
  });

  assert.equal(resolved.source.mode, "hsd_anchored_proof");
  assert.equal(resolved.source.branch, "replace");
  assert.equal(resolved.parentDs.length, 2);
  assert.deepEqual(resolved.parentDs.map((d) => d.digestType).sort((a, b) => a - b), [2, 4]);
  assert.equal(resolved.parentDs.every((d) => d.keyTag === replacementKsk.keyTag), true);
  assert.ok(resolved.committedReplacement);
  assert.equal(resolved.source.committedReplacement?.beforeSha256, sha256Json(beforeRes));
  assert.equal(resolved.source.committedReplacement?.candidateSha256, committedCandidateSha);
  assert.equal(resolved.source.committedReplacement?.afterSha256, committedCandidateSha);
  assert.equal(resolved.source.committedReplacement?.siblingBeforeSha256, sha256Json(siblingRes));
  assert.equal(resolved.source.committedReplacement?.siblingAfterSha256, sha256Json(siblingRes));
  assert.equal(resolved.source.committedReplacement?.afterChainHeight, 502);
  assert.equal(resolved.source.committedReplacement?.afterBestBlockHash, BLOCK_HASH_AFTER);
  const { commitDiffInput: rawDiff, committedProofSha256: _ignoredCommitSha, ...commitSummary } = resolved.committedReplacement;
  assert.equal(resolved.committedReplacement.commitDiffInputSha256, sha256Json(rawDiff));
  assert.equal(
    resolved.source.committedReplacement?.committedProofSha256,
    sha256Json({ summary: commitSummary, commitDiffInput: rawDiff }),
  );
  const tamperedDiff = structuredClone(rawDiff);
  tamperedDiff.after.records.push({ type: "TXT", txt: ["tampered"] });
  assert.notEqual(sha256Json(tamperedDiff), resolved.committedReplacement.commitDiffInputSha256);
});

test("verifyAnchoredReplacementCommit fails closed on candidate tamper, uncommitted after, sibling drift, height regression, and same sibling", async (t) => {
  const oldKsk = makeP256Key(257);
  const replacementKsk = makeDistinctKsk(oldKsk.keyTag);
  const siblingKsk = makeP256Key(257);
  const zsk = makeP256Key(256);

  const beforeRes = buildResourceForKsk(GENERIC_ROOT, GENERIC_NS[0]!, oldKsk);
  const siblingRes = buildResourceForKsk(GENERIC_SIBLING, SIBLING_NS[0]!, siblingKsk);
  const hsdState: HsdState = {
    chain: "regtest",
    blocks: 600,
    bestblockhash: BLOCK_HASH_BEFORE,
    resources: {
      [GENERIC_ROOT]: structuredClone(beforeRes),
      [GENERIC_SIBLING]: structuredClone(siblingRes),
    },
  };
  const hsd = await startStatefulLoopbackHsd(() => hsdState);
  t.after(() => hsd.close());

  let zone: ZoneState = { dnskeys: [], dnskeyRrsigs: [], txtOwner: `_custody.${GENERIC_ROOT}.`, txtRecords: [], txtRrsigs: [] };
  const dns = await startLoopbackUdpDns(() => zone);
  t.after(() => dns.close());

  const hsdNode = { nodeUrl: hsd.url, expectedNetwork: "regtest" as const };
  const siblingBefore = await readTrustedHsdAnchor(hsdNode, GENERIC_SIBLING);

  const gathered = await resolveAnchoredCustodyEvidenceForParentDs({
    expectedZone: `${GENERIC_ROOT}.`,
    dnsAuthority: { host: "127.0.0.1", port: dns.port },
    anchoredCustody: {
      mode: "replace",
      hsdNode,
      expectedNsTargets: GENERIC_NS,
      replacementDnskey: replacementKsk.dnskey,
      siblingRoot: GENERIC_SIBLING,
      clock: () => 1_790_100_300,
      publishChallenge: async (challenge) => {
        zone = signZone(replacementKsk, zsk, challenge);
      },
      commitReplacementUpdate: async ({ candidateResource }) => {
        hsdState.blocks = 601;
        hsdState.bestblockhash = BLOCK_HASH_AFTER;
        hsdState.resources[GENERIC_ROOT] = structuredClone(candidateResource);
      },
    },
  });

  // 1. Same siblingRoot === root
  await assert.rejects(
    () =>
      verifyAnchoredReplacementCommit({
        anchoredProof: gathered.anchoredProof,
        hsdNode,
        siblingRoot: GENERIC_ROOT,
        siblingBefore,
      }),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_sibling_root_invalid",
  );

  // 2. Tampered candidateResource vs candidateResourceSha256
  const tamperedProof = structuredClone(gathered.anchoredProof);
  tamperedProof.candidateResource!.records.push({ type: "TXT", txt: ["tampered"] });
  await assert.rejects(
    () =>
      verifyAnchoredReplacementCommit({
        anchoredProof: tamperedProof,
        hsdNode,
        siblingRoot: GENERIC_SIBLING,
        siblingBefore,
      }),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_candidate_digest_mismatch",
  );

  // 3. Impossible same-tip change (same height & block hash) -> fails closed
  hsdState.blocks = 600;
  hsdState.bestblockhash = BLOCK_HASH_BEFORE;
  hsdState.resources[GENERIC_ROOT] = structuredClone(gathered.anchoredProof.candidateResource!);
  await assert.rejects(
    () =>
      verifyAnchoredReplacementCommit({
        anchoredProof: gathered.anchoredProof,
        hsdNode,
        siblingRoot: GENERIC_SIBLING,
        siblingBefore,
      }),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_after_tip_not_advanced",
  );

  // 3b. After height regression below before (600 -> 599) -> fails closed
  hsdState.blocks = 599;
  hsdState.bestblockhash = BLOCK_HASH_AFTER;
  await assert.rejects(
    () =>
      verifyAnchoredReplacementCommit({
        anchoredProof: gathered.anchoredProof,
        hsdNode,
        siblingRoot: GENERIC_SIBLING,
        siblingBefore,
      }),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_after_tip_not_advanced",
  );

  // 3c. Lagging / incoherent siblingBefore snapshot (older tip than target before) -> fails closed
  const laggingSibling = structuredClone(siblingBefore);
  laggingSibling.anchor.chainHeight = 599;
  hsdState.blocks = 602;
  hsdState.bestblockhash = BLOCK_HASH_AFTER;
  await assert.rejects(
    () =>
      verifyAnchoredReplacementCommit({
        anchoredProof: gathered.anchoredProof,
        hsdNode,
        siblingRoot: GENERIC_SIBLING,
        siblingBefore: laggingSibling,
      }),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_before_snapshot_incoherent",
  );

  // 3d. No repeat commit on post-commit readback mismatch (commit callback invoked exactly once)
  hsdState.blocks = 600;
  hsdState.bestblockhash = BLOCK_HASH_BEFORE;
  hsdState.resources[GENERIC_ROOT] = structuredClone(beforeRes);
  hsdState.resources[GENERIC_SIBLING] = structuredClone(siblingRes);
  let singleCommitCalls = 0;
  await assert.rejects(
    () =>
      resolveAnchoredCustodyEvidenceForParentDs({
        expectedZone: `${GENERIC_ROOT}.`,
        dnsAuthority: { host: "127.0.0.1", port: dns.port },
        anchoredCustody: {
          mode: "replace",
          hsdNode,
          expectedNsTargets: GENERIC_NS,
          replacementDnskey: replacementKsk.dnskey,
          siblingRoot: GENERIC_SIBLING,
          clock: () => 1_790_100_300,
          publishChallenge: async (challenge) => {
            zone = signZone(replacementKsk, zsk, challenge);
          },
          commitReplacementUpdate: async ({ candidateResource }) => {
            singleCommitCalls += 1;
            // Mutate resource without advancing tip -> triggers hns_custody_after_tip_not_advanced
            hsdState.resources[GENERIC_ROOT] = structuredClone(candidateResource);
          },
        },
      }),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_after_tip_not_advanced",
  );
  assert.equal(singleCommitCalls, 1);

  // 4. Uncommitted after resource (reverted to old beforeRes) at advanced tip
  hsdState.blocks = 602;
  hsdState.bestblockhash = BLOCK_HASH_AFTER;
  hsdState.resources[GENERIC_ROOT] = structuredClone(beforeRes);
  await assert.rejects(
    () =>
      verifyAnchoredReplacementCommit({
        anchoredProof: gathered.anchoredProof,
        hsdNode,
        siblingRoot: GENERIC_SIBLING,
        siblingBefore,
      }),
    (err: unknown) =>
      err instanceof HnsCustodyGatherError &&
      err.code === "hns_custody_commit_diff_failed" &&
      err.reasons.includes("after_candidate_mismatch"),
  );

  // 5. Sibling resource drifted
  hsdState.resources[GENERIC_ROOT] = structuredClone(gathered.anchoredProof.candidateResource!);
  hsdState.resources[GENERIC_SIBLING] = { records: [{ type: "NS", ns: "ns2.drifted.test." }] };
  await assert.rejects(
    () =>
      verifyAnchoredReplacementCommit({
        anchoredProof: gathered.anchoredProof,
        hsdNode,
        siblingRoot: GENERIC_SIBLING,
        siblingBefore,
      }),
    (err: unknown) =>
      err instanceof HnsCustodyGatherError &&
      err.code === "hns_custody_commit_diff_failed" &&
      err.reasons.includes("sibling_resource_drifted"),
  );
});

test("harness/hns-entrance-cli validates anchoredCustody plans, XOR with custodyEvidenceFile, callbacks, and hsd auth env", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hns-entrance-cli-anchored-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const baseEntrance = {
    schema: "pirate.hns-redirect-entrance/1",
    installationId: "install-hns-plan-1",
    communityId: "0x" + "22".repeat(32),
    canonicalOrigin: "https://community.example.test",
    hnsHostname: "club.exampletld",
    tlsCertFile: join(dir, "cert.pem"),
    tlsKeyFile: join(dir, "key.pem"),
    tlsCertSha256: "33".repeat(32),
    allowedSpkiSha256: ["44".repeat(32)],
    executable: join(dir, "caddy"),
    executableSha256: "55".repeat(32),
    configurationFile: join(dir, "Caddyfile"),
    dataDirectory: join(dir, "data"),
    httpsPort: 18443,
  };

  // Legacy custodyEvidenceFile plan still parses identically
  const legacyPlan = parseHnsEntrancePlan({
    schema: HNS_ENTRANCE_PLAN_SCHEMA,
    entrance: baseEntrance,
    dnsAuthority: { host: "127.0.0.1", port: 15353 },
    custodyEvidenceFile: join(dir, "custody.json"),
    expectedIpv4: ["203.0.113.10"],
    expectedIpv6: [],
  });
  assert.equal(legacyPlan.custodyEvidenceFile, join(dir, "custody.json"));
  assert.equal(legacyPlan.anchoredCustody, undefined);

  // Neither custodyEvidenceFile nor anchoredCustody -> fails closed
  assert.throws(
    () =>
      parseHnsEntrancePlan({
        schema: HNS_ENTRANCE_PLAN_SCHEMA,
        entrance: baseEntrance,
        dnsAuthority: { host: "127.0.0.1", port: 15353 },
        expectedIpv4: ["203.0.113.10"],
        expectedIpv6: [],
      }),
    /hns_entrance_plan_custody_required/,
  );

  // Both custodyEvidenceFile and anchoredCustody -> fails closed
  assert.throws(
    () =>
      parseHnsEntrancePlan({
        schema: HNS_ENTRANCE_PLAN_SCHEMA,
        entrance: baseEntrance,
        dnsAuthority: { host: "127.0.0.1", port: 15353 },
        custodyEvidenceFile: join(dir, "custody.json"),
        anchoredCustody: {
          mode: "retain",
          hsdNode: { nodeUrl: "http://127.0.0.1:12037", expectedNetwork: "regtest" },
          expectedNsTargets: GENERIC_NS,
        },
        expectedIpv4: ["203.0.113.10"],
        expectedIpv6: [],
      }),
    /hns_entrance_plan_custody_ambiguous/,
  );

  // Replace plan missing siblingRoot/replacementDnskey -> fails closed
  assert.throws(
    () =>
      parseHnsEntrancePlan({
        schema: HNS_ENTRANCE_PLAN_SCHEMA,
        entrance: baseEntrance,
        dnsAuthority: { host: "127.0.0.1", port: 15353 },
        anchoredCustody: {
          mode: "replace",
          hsdNode: { nodeUrl: "http://127.0.0.1:12037", expectedNetwork: "regtest" },
          expectedNsTargets: GENERIC_NS,
        },
        expectedIpv4: ["203.0.113.10"],
        expectedIpv6: [],
      }),
    /hns_custody_plan_replace_fields_required/,
  );

  // CLI --mode verify is strictly read-only and refuses anchoredCustody with zero callbacks
  const retainPlanPath = join(dir, "retain-plan.json");
  writeFileSync(
    retainPlanPath,
    JSON.stringify({
      schema: HNS_ENTRANCE_PLAN_SCHEMA,
      entrance: baseEntrance,
      pdns: { apiBaseUrl: "http://127.0.0.1:18081", authEnvVar: "FIXTURE_PDNS_AUTH" },
      dnsAuthority: { host: "127.0.0.1", port: 15353 },
      anchoredCustody: {
        mode: "retain",
        hsdNode: {
          nodeUrl: "http://127.0.0.1:12037",
          expectedNetwork: "regtest",
          authEnvVar: "FIXTURE_HSD_AUTH",
        },
        expectedNsTargets: GENERIC_NS,
      },
      expectedIpv4: ["203.0.113.10"],
      expectedIpv6: [],
    }),
  );

  let verifyCbCalls = 0;
  const verifyReadOnly = await runHnsEntranceCli(["--mode", "verify", "--plan", retainPlanPath], {
    FIXTURE_PDNS_AUTH: "pdns-fixture",
    FIXTURE_HSD_AUTH: "hsd-fixture",
  }, {
    publishChallenge: async () => {
      verifyCbCalls += 1;
    },
  });
  assert.equal(verifyReadOnly.exitCode, 1);
  assert.equal(verifyReadOnly.stderr.trim(), "hns_entrance_verify_readonly_anchored_disallowed");
  assert.equal(verifyCbCalls, 0);

  // verifyJoinedHnsEntrance directly refuses anchoredCustody with zero callbacks
  await assert.rejects(
    () =>
      verifyJoinedHnsEntrance({
        entrance: baseEntrance,
        dnsAuthority: { host: "127.0.0.1", port: 15353 },
        anchoredCustody: {
          mode: "retain",
          hsdNode: { nodeUrl: "http://127.0.0.1:12037", expectedNetwork: "regtest" },
          expectedNsTargets: GENERIC_NS,
          publishChallenge: async () => {
            verifyCbCalls += 1;
          },
        },
        expectedIpv4: ["203.0.113.10"],
        expectedIpv6: [],
      }),
    /hns_entrance_verify_readonly_anchored_disallowed/,
  );
  assert.equal(verifyCbCalls, 0);

  // reconcile-and-verify in retain mode without explicit publishChallenge wires the
  // default PowerDNS retain publisher and proceeds to fail closed on missing hsd auth env
  const retainNoHookMissingEnv = await runHnsEntranceCli(["--mode", "reconcile-and-verify", "--plan", retainPlanPath], {
    FIXTURE_PDNS_AUTH: "pdns-fixture",
  });
  assert.equal(retainNoHookMissingEnv.exitCode, 1);
  assert.equal(retainNoHookMissingEnv.stderr.trim(), "hns_entrance_hsd_env_missing:FIXTURE_HSD_AUTH");

  // reconcile-and-verify with explicit callback and missing authEnvVar also fails closed without leaking value
  const missingEnv = await runHnsEntranceCli(["--mode", "reconcile-and-verify", "--plan", retainPlanPath], {
    FIXTURE_PDNS_AUTH: "pdns-fixture",
  }, {
    publishChallenge: async () => {},
  });
  assert.equal(missingEnv.exitCode, 1);
  assert.equal(missingEnv.stderr.trim(), "hns_entrance_hsd_env_missing:FIXTURE_HSD_AUTH");

  // Replace CLI run NEVER wires a default publishChallenge or commitReplacementUpdate callback
  const replacementKsk = makeP256Key(257);
  const replacePlanPath = join(dir, "replace-plan.json");
  writeFileSync(
    replacePlanPath,
    JSON.stringify({
      schema: HNS_ENTRANCE_PLAN_SCHEMA,
      entrance: baseEntrance,
      pdns: { apiBaseUrl: "http://127.0.0.1:18081", authEnvVar: "FIXTURE_PDNS_AUTH" },
      dnsAuthority: { host: "127.0.0.1", port: 15353 },
      anchoredCustody: {
        mode: "replace",
        hsdNode: { nodeUrl: "http://127.0.0.1:12037", expectedNetwork: "regtest" },
        expectedNsTargets: GENERIC_NS,
        siblingRoot: GENERIC_SIBLING,
        replacementDnskey: replacementKsk.dnskey,
      },
      expectedIpv4: ["203.0.113.10"],
      expectedIpv6: [],
    }),
  );
  const replaceNoChallengeCb = await runHnsEntranceCli(["--mode", "reconcile-and-verify", "--plan", replacePlanPath], {
    FIXTURE_PDNS_AUTH: "pdns-fixture",
  });
  assert.equal(replaceNoChallengeCb.exitCode, 1);
  assert.equal(replaceNoChallengeCb.stderr.trim(), "hns_entrance_cli_challenge_callback_required");

  const noCommitCb = await runHnsEntranceCli(["--mode", "reconcile-and-verify", "--plan", replacePlanPath], {
    FIXTURE_PDNS_AUTH: "pdns-fixture",
  }, {
    publishChallenge: async () => {},
  });
  assert.equal(noCommitCb.exitCode, 1);
  assert.equal(noCommitCb.stderr.trim(), "hns_entrance_cli_commit_callback_required");

  // Precondition gating: same normalized sibling fails BEFORE any callback or hsd read
  let earlyPublishCalls = 0;
  let earlyCommitCalls = 0;
  await assert.rejects(
    () =>
      resolveAnchoredCustodyEvidenceForParentDs({
        expectedZone: `${GENERIC_ROOT}.`,
        dnsAuthority: { host: "127.0.0.1", port: 15353 },
        anchoredCustody: {
          mode: "replace",
          hsdNode: { nodeUrl: "http://127.0.0.1:1", expectedNetwork: "regtest" },
          expectedNsTargets: GENERIC_NS,
          replacementDnskey: replacementKsk.dnskey,
          siblingRoot: "ExampleTLD.",
          publishChallenge: async () => {
            earlyPublishCalls += 1;
          },
          commitReplacementUpdate: async () => {
            earlyCommitCalls += 1;
          },
        },
      }),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_sibling_root_invalid",
  );
  assert.equal(earlyPublishCalls, 0);
  assert.equal(earlyCommitCalls, 0);

  // Precondition gating: reconcileAndVerifyHnsEntrance validates local TLS files BEFORE invoking any callback
  const tlsDir = realpathSync(mkdtempSync(join(tmpdir(), "hns-entrance-tls-gate-")));
  t.after(() => rmSync(tlsDir, { recursive: true, force: true }));
  const tlsCertFile = join(tlsDir, "cert.pem");
  const tlsKeyFile = join(tlsDir, "key.pem");
  writeFileSync(tlsKeyFile, "fixture-key-bytes", { mode: 0o600 });
  // Readable, but its digest differs from the pinned tlsCertSha256.
  writeFileSync(tlsCertFile, "fixture-cert-bytes", { mode: 0o600 });

  const tlsGateKsk = makeP256Key(257);
  const tlsGateZsk = makeP256Key(256);
  const tlsGateCalls = { hsd: 0, dns: 0, publish: 0 };
  const tlsGateHsd = await startStatefulLoopbackHsd(() => {
    tlsGateCalls.hsd += 1;
    return {
      chain: "regtest",
      blocks: 700,
      bestblockhash: BLOCK_HASH_BEFORE,
      resources: { [GENERIC_ROOT]: buildResourceForKsk(GENERIC_ROOT, GENERIC_NS[0]!, tlsGateKsk) },
    };
  });
  t.after(() => tlsGateHsd.close());
  let tlsGateZone: ZoneState = { dnskeys: [], dnskeyRrsigs: [], txtOwner: `_custody.${GENERIC_ROOT}.`, txtRecords: [], txtRrsigs: [] };
  const tlsGateDns = await startLoopbackUdpDns(() => {
    tlsGateCalls.dns += 1;
    return tlsGateZone;
  });
  t.after(() => tlsGateDns.close());
  const tlsGateAuthority = { host: "127.0.0.1", port: tlsGateDns.port };
  const tlsGateCustody = {
    mode: "retain" as const,
    hsdNode: { nodeUrl: tlsGateHsd.url, expectedNetwork: "regtest" as const },
    expectedNsTargets: GENERIC_NS,
    clock: () => 1_790_100_400,
    publishChallenge: async (challenge: CustodyChallengeMarker) => {
      tlsGateCalls.publish += 1;
      tlsGateZone = signZone(tlsGateKsk, tlsGateZsk, challenge);
    },
  };
  await assert.rejects(
    () =>
      reconcileAndVerifyHnsEntrance({
        entrance: { ...baseEntrance, tlsCertFile, tlsKeyFile },
        pdns: new PowerDnsClient({ apiBaseUrl: "http://127.0.0.1:18081", apiKey: "pdns-fixture" }),
        ipv4Addresses: ["203.0.113.10"],
        ipv6Addresses: [],
        dnsAuthority: tlsGateAuthority,
        anchoredCustody: tlsGateCustody,
        expectedIpv4: ["203.0.113.10"],
        expectedIpv6: [],
      }),
    {
      code: "ERR_ASSERTION",
      message: /^hns_tls_cert_changed(?:\r?\n|$)/,
      actual: createHash("sha256").update("fixture-cert-bytes").digest("hex"),
      expected: baseEntrance.tlsCertSha256,
    },
  );
  assert.deepEqual(tlsGateCalls, { hsd: 0, dns: 0, publish: 0 });

  // The same custody fixture succeeds on its own, so the zero counts above come from the TLS gate.
  const tlsGateControl = await resolveAnchoredCustodyEvidenceForParentDs({
    expectedZone: `${GENERIC_ROOT}.`,
    dnsAuthority: tlsGateAuthority,
    anchoredCustody: tlsGateCustody,
  });
  assert.equal(tlsGateControl.source.mode, "hsd_anchored_proof");
  assert.equal(tlsGateCalls.publish, 1);
  assert.ok(tlsGateCalls.hsd > 0);
  assert.ok(tlsGateCalls.dns > 0);

  // Direct public gatherAndVerifyHnsCustodyProof always performs a fresh trusted hsd read
  // and fails closed before publishChallenge when the trusted node is unavailable (even if extra properties are passed).
  let unavailablePublishCalls = 0;
  await assert.rejects(
    () =>
      gatherAndVerifyHnsCustodyProof({
        mode: "retain",
        root: GENERIC_ROOT,
        expectedNsTargets: GENERIC_NS,
        hsdNode: { nodeUrl: "http://127.0.0.1:1", expectedNetwork: "regtest", timeoutMs: 250 },
        dnsAuthority: { host: "127.0.0.1", port: 15353 },
        publishChallenge: async () => {
          unavailablePublishCalls += 1;
        },
        ...({
          preAnchoredTarget: {
            anchor: {
              nodeOrigin: "http://127.0.0.1:1",
              provider: "spoof",
              network: "regtest",
              chainHeight: 1,
              bestBlockHash: BLOCK_HASH_BEFORE,
              blockTimeSeconds: FIXTURE_BLOCK_TIME,
              nameState: "CLOSED",
              synced: true,
              resourceSha256: sha256Json({ records: [] }),
            },
            resource: { records: [] },
          },
        } as Record<string, unknown>),
      }),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_hsd_unreachable",
  );
  assert.equal(unavailablePublishCalls, 0);

  // Hook rejection non-echo controls for publishChallenge and commitReplacementUpdate
  const oldKsk = makeP256Key(257);
  const siblingKsk = makeP256Key(257);
  const zsk = makeP256Key(256);
  const hsdState: HsdState = {
    chain: "regtest",
    blocks: 700,
    bestblockhash: BLOCK_HASH_BEFORE,
    resources: {
      [GENERIC_ROOT]: buildResourceForKsk(GENERIC_ROOT, GENERIC_NS[0]!, oldKsk),
      [GENERIC_SIBLING]: buildResourceForKsk(GENERIC_SIBLING, SIBLING_NS[0]!, siblingKsk),
    },
  };
  const hsd = await startStatefulLoopbackHsd(() => hsdState);
  t.after(() => hsd.close());
  let zone: ZoneState = { dnskeys: [], dnskeyRrsigs: [], txtOwner: `_custody.${GENERIC_ROOT}.`, txtRecords: [], txtRrsigs: [] };
  const dns = await startLoopbackUdpDns(() => zone);
  t.after(() => dns.close());

  await assert.rejects(
    () =>
      resolveAnchoredCustodyEvidenceForParentDs({
        expectedZone: `${GENERIC_ROOT}.`,
        dnsAuthority: { host: "127.0.0.1", port: dns.port },
        anchoredCustody: {
          mode: "retain",
          hsdNode: { nodeUrl: hsd.url, expectedNetwork: "regtest" },
          expectedNsTargets: GENERIC_NS,
          clock: () => 1_790_100_400,
          publishChallenge: async () => {
            throw new Error("sensitive-pdns-cred-leak-123");
          },
        },
      }),
    (err: unknown) =>
      err instanceof HnsCustodyGatherError &&
      err.code === "hns_custody_challenge_publish_failed" &&
      !err.message.includes("sensitive-pdns-cred-leak-123"),
  );

  await assert.rejects(
    () =>
      resolveAnchoredCustodyEvidenceForParentDs({
        expectedZone: `${GENERIC_ROOT}.`,
        dnsAuthority: { host: "127.0.0.1", port: dns.port },
        anchoredCustody: {
          mode: "replace",
          hsdNode: { nodeUrl: hsd.url, expectedNetwork: "regtest" },
          expectedNsTargets: GENERIC_NS,
          replacementDnskey: replacementKsk.dnskey,
          siblingRoot: GENERIC_SIBLING,
          clock: () => 1_790_100_400,
          publishChallenge: async (challenge) => {
            zone = signZone(replacementKsk, zsk, challenge);
          },
          commitReplacementUpdate: async () => {
            throw new Error("sensitive-wallet-detail-456");
          },
        },
      }),
    (err: unknown) =>
      err instanceof HnsCustodyGatherError &&
      err.code === "hns_custody_commit_update_failed" &&
      !err.message.includes("sensitive-wallet-detail-456"),
  );
});

interface MockPdnsRrset {
  name: string;
  type: string;
  ttl: number;
  records: Array<{ content: string; disabled: boolean }>;
}

const PDNS_CONFIG_SENTINEL = "pdns-config-credential-sentinel-4417";
const DIRECT_DNSKEY_ON = { type: "ConfigSetting", name: "direct-dnskey", value: "yes" };

function pdnsConfigBody(directDnskeyEntries: readonly unknown[]): string {
  return JSON.stringify([
    { type: "ConfigSetting", name: "api", value: "yes" },
    { type: "ConfigSetting", name: "api-key", value: PDNS_CONFIG_SENTINEL },
    ...directDnskeyEntries,
    { type: "ConfigSetting", name: "webserver", value: "yes" },
  ]);
}

interface MockPdnsState {
  config: { status: number; body: string } | "drop_connection";
  configCalls: number;
  exists: boolean;
  dnssec: boolean | string;
  serial: number;
  zoneNameOverride?: string;
  omitRrsets?: boolean;
  skipSerialBump?: boolean;
  rrsets: MockPdnsRrset[];
  cryptokeys: Array<{
    id: number;
    keytype: string;
    active: boolean;
    flags: number;
    algorithm: string;
    bits: number;
    dnskey: string;
    ds: string[];
  }>;
  patchCalls: Array<{ zone: string; rrsets: Array<{ name: string; type: string; ttl?: number; changetype: string; records: Array<{ content: string; disabled: boolean }> }> }>;
  rectifyCalls: number;
  failPatchWith?: { status: number; body: string };
  onPatchStart?: () => Promise<void> | void;
  mutateAfterPatch?: (state: MockPdnsState) => void;
}

async function startLoopbackMockPdns(
  zoneName: string,
  state: MockPdnsState,
): Promise<{ url: string; close: () => Promise<void> }> {
  const encodedZone = encodeURIComponent(zoneName);
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const url = req.url ?? "/";
      const method = req.method ?? "GET";
      if (url === "/api/v1/servers/localhost/config" && method === "GET") {
        state.configCalls += 1;
        if (state.config === "drop_connection") {
          req.socket.destroy();
          return;
        }
        res.writeHead(state.config.status, { "content-type": "application/json" });
        res.end(state.config.body);
        return;
      }
      if (url === `/api/v1/servers/localhost/zones/${encodedZone}` && method === "GET") {
        if (!state.exists) {
          res.writeHead(404);
          res.end("Not Found");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            name: state.zoneNameOverride ?? zoneName,
            serial: state.serial,
            dnssec: state.dnssec,
            ...(state.omitRrsets ? {} : { rrsets: state.rrsets }),
          }),
        );
        return;
      }
      if (url === `/api/v1/servers/localhost/zones/${encodedZone}/cryptokeys` && method === "GET") {
        if (!state.exists) {
          res.writeHead(404);
          res.end("Not Found");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(state.cryptokeys));
        return;
      }
      if (url === `/api/v1/servers/localhost/zones/${encodedZone}` && method === "PATCH") {
        void Promise.resolve(state.onPatchStart ? state.onPatchStart() : undefined).then(() => {
        if (state.failPatchWith) {
          res.writeHead(state.failPatchWith.status, { "content-type": "text/plain" });
          res.end(state.failPatchWith.body);
          return;
        }
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          rrsets: Array<{
            name: string;
            type: string;
            ttl?: number;
            changetype: string;
            records: Array<{ content: string; disabled: boolean }>;
          }>;
        };
        state.patchCalls.push({ zone: zoneName, rrsets: parsed.rrsets });
        for (const patch of parsed.rrsets) {
          const idx = state.rrsets.findIndex(
            (r) => r.name.toLowerCase() === patch.name.toLowerCase() && r.type.toUpperCase() === patch.type.toUpperCase(),
          );
          if (patch.changetype === "DELETE") {
            if (idx >= 0) state.rrsets.splice(idx, 1);
          } else {
            const next: MockPdnsRrset = {
              name: patch.name,
              type: patch.type,
              ttl: patch.ttl ?? 60,
              records: patch.records,
            };
            if (idx >= 0) state.rrsets[idx] = next;
            else state.rrsets.push(next);
          }
        }
        if (!state.skipSerialBump) {
          state.serial += 1;
          const soa = state.rrsets.find((r) => r.name === zoneName && r.type === "SOA");
          if (soa && soa.records[0]) {
            soa.records[0].content = `ns1.example-dns.test. hostmaster.example-dns.test. ${state.serial} 3600 600 86400 300`;
          }
        }
        if (state.mutateAfterPatch) state.mutateAfterPatch(state);
        res.writeHead(204);
        res.end();
        });
        return;
      }
      if (url === `/api/v1/servers/localhost/zones/${encodedZone}/rectify` && method === "PUT") {
        state.rectifyCalls += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ result: "Rectified" }));
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
  });
  const { port, close } = await listenLoopbackHttp(server);
  return { url: `http://127.0.0.1:${port}`, close };
}

function makeMockPdnsStateForKsk(zoneName: string, ksk: ReturnType<typeof makeP256Key>): MockPdnsState {
  const ds2 = formatDsString(computeDsFromDnskey(zoneName, ksk.dnskey, 2));
  const ds4 = formatDsString(computeDsFromDnskey(zoneName, ksk.dnskey, 4));
  const kskStr = `${ksk.dnskey.flags} ${ksk.dnskey.protocol} ${ksk.dnskey.algorithm} ${ksk.dnskey.publicKeyBase64}`;
  return {
    config: { status: 200, body: pdnsConfigBody([DIRECT_DNSKEY_ON]) },
    configCalls: 0,
    exists: true,
    dnssec: true,
    serial: 2026121601,
    rrsets: [
      {
        name: zoneName,
        type: "SOA",
        ttl: 300,
        records: [{ content: "ns1.example-dns.test. hostmaster.example-dns.test. 2026121601 3600 600 86400 300", disabled: false }],
      },
      {
        name: zoneName,
        type: "NS",
        ttl: 300,
        records: [{ content: GENERIC_NS[0]!, disabled: false }],
      },
      {
        name: `app.${zoneName}`,
        type: "A",
        ttl: 300,
        records: [
          { content: "203.0.113.10", disabled: false },
          { content: "203.0.113.11", disabled: true },
        ],
      },
      {
        name: `sub.${zoneName}`,
        type: "NS",
        ttl: 300,
        records: [{ content: "ns1.sub-delegated.test.", disabled: false }],
      },
    ],
    cryptokeys: [
      {
        id: 1,
        keytype: "csk",
        active: true,
        flags: 257,
        algorithm: "ECDSAP256SHA256",
        bits: 256,
        dnskey: kskStr,
        ds: [ds2, ds4],
      },
    ],
    patchCalls: [],
    rectifyCalls: 0,
  };
}

test("publishCustodyChallengeToPowerDns publishes marker DNSKEY+TXT, preserves unrelated RRsets, and fails closed on every invariant", async (t) => {
  const zoneName = `${GENERIC_ROOT}.`;
  const ksk = makeP256Key(257);
  const externalZsk = makeP256Key(256);
  const externalZskStr = `256 3 13 ${externalZsk.dnskey.publicKeyBase64}`;
  const otherMarker = deriveCustodyChallengeDnskey({
    root: GENERIC_ROOT,
    issuedAtSeconds: 1_790_100_000,
    nonceHex: "aa".repeat(24),
  });
  const freshChallenge = deriveCustodyChallengeDnskey({
    root: GENERIC_ROOT,
    issuedAtSeconds: 1_790_100_300,
    nonceHex: "bb".repeat(24),
  });

  const state = makeMockPdnsStateForKsk(zoneName, ksk);
  const mockPdns = await startLoopbackMockPdns(zoneName, state);
  t.after(() => mockPdns.close());
  const pdns = new PowerDnsClient({ apiBaseUrl: mockPdns.url, apiKey: "pdns-fixture" });

  // Pre-write fail-closed controls (zero PATCH/rectify calls)
  const wrongZoneChallenge = deriveCustodyChallengeDnskey({
    root: GENERIC_SIBLING,
    issuedAtSeconds: 1_790_100_300,
    nonceHex: "bb".repeat(24),
  });
  await assert.rejects(
    () => publishCustodyChallengeToPowerDns(pdns, { expectedZone: zoneName, challenge: wrongZoneChallenge }),
    /hns_custody_challenge_zone_mismatch/,
  );
  await assert.rejects(
    () =>
      publishCustodyChallengeToPowerDns(pdns, {
        expectedZone: zoneName,
        challenge: { ...freshChallenge, txtOwner: `_other.${zoneName}` },
      }),
    /hns_custody_challenge_txt_owner_mismatch/,
  );
  await assert.rejects(
    () =>
      publishCustodyChallengeToPowerDns(pdns, {
        expectedZone: zoneName,
        challenge: {
          ...freshChallenge,
          dnskey: { ...freshChallenge.dnskey, flags: 257 },
          dnskeyString: `257 3 13 ${freshChallenge.dnskey.publicKeyBase64}`,
        },
      }),
    /hns_custody_challenge_marker_invalid/,
  );
  await assert.rejects(
    () =>
      publishCustodyChallengeToPowerDns(pdns, {
        expectedZone: zoneName,
        challenge: {
          ...freshChallenge,
          dnskey: otherMarker.dnskey,
          dnskeyString: otherMarker.dnskeyString,
          keyTag: otherMarker.keyTag,
          counter: otherMarker.counter,
        },
      }),
    /hns_custody_challenge_marker_invalid/,
  );
  await assert.rejects(
    () =>
      publishCustodyChallengeToPowerDns(pdns, {
        expectedZone: zoneName,
        challenge: { ...freshChallenge, txtValue: "cc".repeat(24) },
      }),
    /hns_custody_challenge_nonce_invalid/,
  );
  await assert.rejects(
    () =>
      publishCustodyChallengeToPowerDns(pdns, {
        expectedZone: zoneName,
        challenge: { ...freshChallenge, nonceHex: "cc".repeat(32), txtValue: "cc".repeat(32) },
      }),
    /hns_custody_challenge_nonce_invalid/,
  );
  // Pre-write incomplete/mismatched anchored DS and NS target mismatch controls (zero PATCH/rectify)
  const foreignKsk = makeP256Key(257);
  await assert.rejects(
    () =>
      publishCustodyChallengeToPowerDns(pdns, {
        expectedZone: zoneName,
        challenge: freshChallenge,
        expectedAnchoredDs: [computeDsFromDnskey(zoneName, ksk.dnskey, 2)],
      }),
    /hns_custody_challenge_anchored_ds_incomplete/,
  );
  await assert.rejects(
    () =>
      publishCustodyChallengeToPowerDns(pdns, {
        expectedZone: zoneName,
        challenge: freshChallenge,
        expectedAnchoredDs: [
          computeDsFromDnskey(zoneName, foreignKsk.dnskey, 2),
          computeDsFromDnskey(zoneName, foreignKsk.dnskey, 4),
        ],
      }),
    /hns_custody_challenge_anchored_ds_mismatch/,
  );
  // Split-KSK DS pair (type 2 from KSK A + type 4 from KSK B, both active in PowerDNS) fails closed before PATCH
  const splitKskB = makeP256Key(257);
  const savedCryptokeys = structuredClone(state.cryptokeys);
  state.cryptokeys.push({
    id: 2,
    keytype: "csk",
    active: true,
    flags: 257,
    algorithm: "ECDSAP256SHA256",
    bits: 256,
    dnskey: `257 3 13 ${splitKskB.dnskey.publicKeyBase64}`,
    ds: [
      formatDsString(computeDsFromDnskey(zoneName, splitKskB.dnskey, 2)),
      formatDsString(computeDsFromDnskey(zoneName, splitKskB.dnskey, 4)),
    ],
  });
  await assert.rejects(
    () =>
      publishCustodyChallengeToPowerDns(pdns, {
        expectedZone: zoneName,
        challenge: freshChallenge,
        expectedAnchoredDs: [
          computeDsFromDnskey(zoneName, ksk.dnskey, 2),
          computeDsFromDnskey(zoneName, splitKskB.dnskey, 4),
        ],
      }),
    /hns_custody_challenge_anchored_ds_mismatch/,
  );
  state.cryptokeys = savedCryptokeys;
  await assert.rejects(
    () =>
      publishCustodyChallengeToPowerDns(pdns, {
        expectedZone: zoneName,
        challenge: freshChallenge,
        expectedNsTargets: ["ns9.wrong-authority.test."],
      }),
    /hns_custody_challenge_ns_mismatch/,
  );
  const directPublisher = createPowerDnsCustodyChallengePublisher({ pdns, expectedZone: zoneName, ttl: 90 });
  await assert.rejects(
    () =>
      directPublisher(
        freshChallenge,
        { synced: false, nameState: "CLOSED", resourceSha256: "a".repeat(64) },
        { mode: "retain", root: GENERIC_ROOT, expectedNsTargets: GENERIC_NS, anchoredDs: [computeDsFromDnskey(zoneName, ksk.dnskey, 2)] },
      ),
    /hns_custody_challenge_anchor_invalid/,
  );
  await assert.rejects(
    () =>
      directPublisher(
        freshChallenge,
        { synced: true, nameState: "CLOSED", resourceSha256: "a".repeat(64) },
        { mode: "replace", root: GENERIC_ROOT, expectedNsTargets: GENERIC_NS, anchoredDs: [computeDsFromDnskey(zoneName, ksk.dnskey, 2)] },
      ),
    /hns_custody_challenge_target_invalid/,
  );
  await assert.rejects(
    () => publishCustodyChallengeToPowerDns(pdns, { expectedZone: zoneName, challenge: freshChallenge, ttl: 0 }),
    /hns_custody_challenge_ttl_invalid/,
  );
  assert.throws(
    () => createPowerDnsCustodyChallengePublisher({ pdns, expectedZone: zoneName, ttl: 86_401 }),
    /hns_custody_challenge_ttl_invalid/,
  );

  // Missing zone, unsigned zone, incomplete snapshot (missing rrsets, wrong name, bad SOA serial) fail before any PATCH
  state.exists = false;
  await assert.rejects(
    () => publishCustodyChallengeToPowerDns(pdns, { expectedZone: zoneName, challenge: freshChallenge }),
    /existing_zone_required/,
  );
  state.exists = true;
  state.dnssec = false;
  await assert.rejects(
    () => publishCustodyChallengeToPowerDns(pdns, { expectedZone: zoneName, challenge: freshChallenge }),
    /unsigned_existing_zone_refused/,
  );
  state.dnssec = "true";
  await assert.rejects(
    () => publishCustodyChallengeToPowerDns(pdns, { expectedZone: zoneName, challenge: freshChallenge }),
    /unsigned_existing_zone_refused/,
  );
  state.dnssec = true;
  state.omitRrsets = true;
  await assert.rejects(
    () => publishCustodyChallengeToPowerDns(pdns, { expectedZone: zoneName, challenge: freshChallenge }),
    /pdns_zone_snapshot_invalid/,
  );
  state.omitRrsets = false;
  state.zoneNameOverride = `${GENERIC_SIBLING}.`;
  await assert.rejects(
    () => publishCustodyChallengeToPowerDns(pdns, { expectedZone: zoneName, challenge: freshChallenge }),
    /pdns_zone_snapshot_invalid/,
  );
  state.zoneNameOverride = undefined;
  state.serial = 2026121699; // SOA still has 2026121601
  await assert.rejects(
    () => publishCustodyChallengeToPowerDns(pdns, { expectedZone: zoneName, challenge: freshChallenge }),
    /pdns_zone_soa_invalid/,
  );
  state.serial = 2026121601;

  // Ambiguous/unowned/disabled DNSKEY & TXT records fail closed before any PATCH
  const baseRrsets = structuredClone(state.rrsets);
  state.rrsets = [
    ...structuredClone(baseRrsets),
    { name: zoneName, type: "DNSKEY", ttl: 60, records: [{ content: otherMarker.dnskeyString, disabled: false }] },
  ];
  await assert.rejects(
    () =>
      publishCustodyChallengeToPowerDns(pdns, {
        expectedZone: zoneName,
        challenge: freshChallenge,
        ttl: 90,
        priorChallenge: { issuedAtSeconds: otherMarker.issuedAtSeconds, nonceHex: otherMarker.nonceHex },
      }),
    /hns_custody_challenge_existing_dnskey_conflict/,
  );
  state.rrsets = [
    ...structuredClone(baseRrsets),
    { name: `_custody.${zoneName}`, type: "TXT", ttl: 60, records: [{ content: `"${otherMarker.nonceHex}"`, disabled: false }] },
  ];
  await assert.rejects(
    () =>
      publishCustodyChallengeToPowerDns(pdns, {
        expectedZone: zoneName,
        challenge: freshChallenge,
        ttl: 90,
        priorChallenge: { issuedAtSeconds: otherMarker.issuedAtSeconds, nonceHex: otherMarker.nonceHex },
      }),
    /hns_custody_challenge_existing_txt_conflict/,
  );
  // Factory zero-write control: crossed prior pair (valid marker from otherMarker + valid 48-hex TXT from different nonce)
  const validAnchor = { synced: true, nameState: "CLOSED", resourceSha256: "a".repeat(64) };
  const validTarget = {
    mode: "retain" as const,
    root: GENERIC_ROOT,
    expectedNsTargets: GENERIC_NS,
    anchoredDs: [computeDsFromDnskey(zoneName, ksk.dnskey, 2), computeDsFromDnskey(zoneName, ksk.dnskey, 4)],
  };
  state.rrsets = [
    ...structuredClone(baseRrsets),
    { name: zoneName, type: "DNSKEY", ttl: 60, records: [{ content: otherMarker.dnskeyString, disabled: false }] },
    { name: `_custody.${zoneName}`, type: "TXT", ttl: 60, records: [{ content: `"${"dd".repeat(24)}"`, disabled: false }] },
  ];
  const crossedFactory = createPowerDnsCustodyChallengePublisher({
    pdns,
    expectedZone: zoneName,
    ttl: 90,
    priorChallenge: { issuedAtSeconds: otherMarker.issuedAtSeconds, nonceHex: otherMarker.nonceHex },
  });
  await assert.rejects(
    () => crossedFactory(freshChallenge, validAnchor, validTarget),
    /hns_custody_challenge_existing_dnskey_conflict/,
  );
  // Factory zero-write control: shape-matched prior pair with NO priorChallenge ownership proof is refused
  state.rrsets = [
    ...structuredClone(baseRrsets),
    { name: zoneName, type: "DNSKEY", ttl: 60, records: [{ content: otherMarker.dnskeyString, disabled: false }] },
    { name: `_custody.${zoneName}`, type: "TXT", ttl: 60, records: [{ content: `"${otherMarker.nonceHex}"`, disabled: false }] },
  ];
  await assert.rejects(
    () => directPublisher(freshChallenge, validAnchor, validTarget),
    /hns_custody_challenge_existing_dnskey_conflict/,
  );
  // Factory zero-write control: wrong-length alg13 KSK (32 bytes instead of 64) with both SHA-256 and SHA-384 DS
  state.rrsets = structuredClone(baseRrsets);
  const shortKeyB64 = Buffer.alloc(32, 7).toString("base64");
  const shortDnskey: DnskeyRecord = { flags: 257, protocol: 3, algorithm: 13, publicKeyBase64: shortKeyB64 };
  const shortDs2 = computeDsFromDnskey(zoneName, shortDnskey, 2);
  const shortDs4 = computeDsFromDnskey(zoneName, shortDnskey, 4);
  const savedKeysForShort = structuredClone(state.cryptokeys);
  state.cryptokeys = [
    {
      id: 9,
      keytype: "csk",
      active: true,
      flags: 257,
      algorithm: "ECDSAP256SHA256",
      bits: 256,
      dnskey: `257 3 13 ${shortKeyB64}`,
      ds: [formatDsString(shortDs2), formatDsString(shortDs4)],
    },
  ];
  await assert.rejects(
    () =>
      directPublisher(freshChallenge, validAnchor, {
        ...validTarget,
        anchoredDs: [shortDs2, shortDs4],
      }),
    /hns_custody_challenge_anchored_ds_mismatch/,
  );
  state.cryptokeys = savedKeysForShort;
  state.rrsets = [
    ...structuredClone(baseRrsets),
    { name: zoneName, type: "DNSKEY", ttl: 60, records: [{ content: externalZskStr, disabled: false }] },
  ];
  await assert.rejects(
    () => publishCustodyChallengeToPowerDns(pdns, { expectedZone: zoneName, challenge: freshChallenge, ttl: 90 }),
    /hns_custody_challenge_existing_dnskey_conflict/,
  );
  state.rrsets = [
    ...structuredClone(baseRrsets),
    { name: zoneName, type: "DNSKEY", ttl: 90, records: [{ content: freshChallenge.dnskeyString, disabled: true }] },
  ];
  await assert.rejects(
    () => publishCustodyChallengeToPowerDns(pdns, { expectedZone: zoneName, challenge: freshChallenge, ttl: 90 }),
    /hns_custody_challenge_disabled_record_refused/,
  );
  state.rrsets = [
    ...structuredClone(baseRrsets),
    { name: `_custody.${zoneName}`, type: "TXT", ttl: 90, records: [{ content: '"unrelated-owner-txt"', disabled: false }] },
  ];
  await assert.rejects(
    () => publishCustodyChallengeToPowerDns(pdns, { expectedZone: zoneName, challenge: freshChallenge, ttl: 90 }),
    /hns_custody_challenge_existing_txt_conflict/,
  );
  state.rrsets = [
    ...structuredClone(baseRrsets),
    { name: `_custody.${zoneName}`, type: "TXT", ttl: 90, records: [{ content: `"${freshChallenge.nonceHex}"`, disabled: true }] },
  ];
  await assert.rejects(
    () => publishCustodyChallengeToPowerDns(pdns, { expectedZone: zoneName, challenge: freshChallenge, ttl: 90 }),
    /hns_custody_challenge_disabled_record_refused/,
  );
  state.rrsets = [
    ...structuredClone(baseRrsets),
    { name: zoneName, type: "DNSKEY", ttl: 300, records: [{ content: freshChallenge.dnskeyString, disabled: false }] },
  ];
  await assert.rejects(
    () => publishCustodyChallengeToPowerDns(pdns, { expectedZone: zoneName, challenge: freshChallenge, ttl: 90 }),
    /hns_custody_challenge_existing_dnskey_conflict/,
  );

  // Zero writes across all refusal controls
  assert.equal(state.patchCalls.length, 0);
  assert.equal(state.rectifyCalls, 0);

  // Happy path: clean zone without pre-existing apex DNSKEY or _custody TXT -> single atomic PATCH + rectify
  state.rrsets = structuredClone(baseRrsets);
  const receipt = await publishCustodyChallengeToPowerDns(pdns, {
    expectedZone: zoneName,
    challenge: freshChallenge,
    ttl: 90,
  });
  assert.equal(receipt.zone, zoneName);
  assert.equal(receipt.action, "patched");
  assert.equal(receipt.txtOwner, `_custody.${zoneName}`);
  assert.equal(receipt.dnskeyRecord, freshChallenge.dnskeyString);
  assert.equal(receipt.txtRecord, `"${freshChallenge.nonceHex}"`);
  assert.equal(receipt.ttl, 90);
  assert.equal(receipt.beforeSerial, 2026121601);
  assert.equal(receipt.serial, 2026121602);
  assert.equal(state.patchCalls.length, 1);
  assert.equal(state.rectifyCalls, 1);
  assert.deepEqual(
    state.patchCalls[0]!.rrsets.map((r) => `${r.name}|${r.type}|${r.changetype}|${r.ttl}`),
    [`${zoneName}|DNSKEY|REPLACE|90`, `_custody.${zoneName}|TXT|REPLACE|90`],
  );

  // True no-op: repeating the exact same challenge + TTL performs zero PATCH/rectify calls and preserves serial
  const noopReceipt = await publishCustodyChallengeToPowerDns(pdns, {
    expectedZone: zoneName,
    challenge: freshChallenge,
    ttl: 90,
  });
  assert.equal(noopReceipt.action, "unchanged");
  assert.equal(noopReceipt.beforeSerial, 2026121602);
  assert.equal(noopReceipt.serial, 2026121602);
  assert.equal(state.patchCalls.length, 1);
  assert.equal(state.rectifyCalls, 1);

  // An already-published marker does not excuse the setting: the no-op path refuses too
  const enabledConfig = state.config;
  state.config = { status: 200, body: pdnsConfigBody([{ ...DIRECT_DNSKEY_ON, value: "no" }]) };
  await assert.rejects(
    () => publishCustodyChallengeToPowerDns(pdns, { expectedZone: zoneName, challenge: freshChallenge, ttl: 90 }),
    { message: "hns_custody_pdns_direct_dnskey_required" },
  );
  assert.equal(state.patchCalls.length, 1);
  assert.equal(state.rectifyCalls, 1);
  state.config = enabledConfig;

  // Post-publish fail-closed readback controls (start each from clean baseRrsets)
  const resetClean = () => {
    state.rrsets = structuredClone(baseRrsets);
    state.serial = 2026121601;
    state.skipSerialBump = false;
    state.mutateAfterPatch = undefined;
    state.cryptokeys = makeMockPdnsStateForKsk(zoneName, ksk).cryptokeys;
  };

  // Equal serial after PATCH fails closed
  resetClean();
  state.skipSerialBump = true;
  await assert.rejects(
    () => publishCustodyChallengeToPowerDns(pdns, { expectedZone: zoneName, challenge: freshChallenge, ttl: 90 }),
    /post_challenge_serial_did_not_advance/,
  );

  // SOA serial mismatch vs zone serial on readback fails closed
  resetClean();
  state.mutateAfterPatch = (s) => {
    const soa = s.rrsets.find((r) => r.name === zoneName && r.type === "SOA");
    if (soa && soa.records[0]) {
      soa.records[0].content = "ns1.example-dns.test. hostmaster.example-dns.test. 2026121601 3600 600 86400 300";
    }
  };
  await assert.rejects(
    () => publishCustodyChallengeToPowerDns(pdns, { expectedZone: zoneName, challenge: freshChallenge, ttl: 90 }),
    /post_challenge_soa_invalid/,
  );

  // Wrong DNSKEY TTL and wrong TXT TTL on readback fail closed
  resetClean();
  state.mutateAfterPatch = (s) => {
    const rr = s.rrsets.find((r) => r.name === zoneName && r.type === "DNSKEY");
    if (rr) rr.ttl = 300;
  };
  await assert.rejects(
    () => publishCustodyChallengeToPowerDns(pdns, { expectedZone: zoneName, challenge: freshChallenge, ttl: 90 }),
    /post_challenge_dnskey_ttl_mismatch/,
  );

  resetClean();
  state.mutateAfterPatch = (s) => {
    const rr = s.rrsets.find((r) => r.name === `_custody.${zoneName}` && r.type === "TXT");
    if (rr) rr.ttl = 300;
  };
  await assert.rejects(
    () => publishCustodyChallengeToPowerDns(pdns, { expectedZone: zoneName, challenge: freshChallenge, ttl: 90 }),
    /post_challenge_txt_ttl_mismatch/,
  );

  // DS rotation during publish fails closed
  resetClean();
  const rotatedKsk = makeP256Key(257);
  state.mutateAfterPatch = (s) => {
    s.cryptokeys = [
      {
        id: 2,
        keytype: "csk",
        active: true,
        flags: 257,
        algorithm: "ECDSAP256SHA256",
        bits: 256,
        dnskey: `257 3 13 ${rotatedKsk.dnskey.publicKeyBase64}`,
        ds: [
          formatDsString(computeDsFromDnskey(zoneName, rotatedKsk.dnskey, 2)),
          formatDsString(computeDsFromDnskey(zoneName, rotatedKsk.dnskey, 4)),
        ],
      },
    ];
  };
  await assert.rejects(
    () => publishCustodyChallengeToPowerDns(pdns, { expectedZone: zoneName, challenge: freshChallenge, ttl: 90 }),
    /key_rotation_invariant_violated/,
  );

  // Marker DNSKEY drop, wrong TXT, disabled target on readback, and disabled preserved record drop all fail closed
  resetClean();
  state.mutateAfterPatch = (s) => {
    const rr = s.rrsets.find((r) => r.name === zoneName && r.type === "DNSKEY");
    if (rr) rr.records = [{ content: externalZskStr, disabled: false }];
  };
  await assert.rejects(
    () => publishCustodyChallengeToPowerDns(pdns, { expectedZone: zoneName, challenge: freshChallenge, ttl: 90 }),
    /post_challenge_dnskey_readback_mismatch/,
  );

  resetClean();
  state.mutateAfterPatch = (s) => {
    const rr = s.rrsets.find((r) => r.name === `_custody.${zoneName}` && r.type === "TXT");
    if (rr) rr.records = [{ content: '"deadbeef"', disabled: false }];
  };
  await assert.rejects(
    () => publishCustodyChallengeToPowerDns(pdns, { expectedZone: zoneName, challenge: freshChallenge, ttl: 90 }),
    /post_challenge_txt_readback_mismatch/,
  );

  resetClean();
  state.mutateAfterPatch = (s) => {
    const rr = s.rrsets.find((r) => r.name === `app.${zoneName}` && r.type === "A");
    if (rr) rr.records = rr.records.filter((r) => !r.disabled); // drops disabled preserved record
  };
  await assert.rejects(
    () => publishCustodyChallengeToPowerDns(pdns, { expectedZone: zoneName, challenge: freshChallenge, ttl: 90 }),
    /post_challenge_preserved_rrset_drifted/,
  );

  resetClean();
  state.mutateAfterPatch = (s) => {
    const rr = s.rrsets.find((r) => r.name === `sub.${zoneName}` && r.type === "NS");
    if (rr) rr.records = [{ content: "ns1.hijacked.test.", disabled: false }];
  };
  await assert.rejects(
    () => publishCustodyChallengeToPowerDns(pdns, { expectedZone: zoneName, challenge: freshChallenge, ttl: 90 }),
    /post_challenge_preserved_rrset_drifted/,
  );
});

test("retain-only PowerDNS publishChallenge wires end-to-end with zero publishChallenge mock and never wires replace", async (t) => {
  const zoneName = `${GENERIC_ROOT}.`;
  const ksk = makeP256Key(257);
  const zsk = makeP256Key(256);
  const pdnsState = makeMockPdnsStateForKsk(zoneName, ksk);
  const mockPdns = await startLoopbackMockPdns(zoneName, pdnsState);
  t.after(() => mockPdns.close());
  const pdns = new PowerDnsClient({ apiBaseUrl: mockPdns.url, apiKey: "pdns-fixture" });

  const hsdState: HsdState = {
    chain: "regtest",
    blocks: 810,
    bestblockhash: BLOCK_HASH_BEFORE,
    resources: {
      [GENERIC_ROOT]: buildResourceForKsk(GENERIC_ROOT, GENERIC_NS[0]!, ksk),
    },
  };
  const hsd = await startStatefulLoopbackHsd(() => hsdState);
  t.after(() => hsd.close());

  // Authoritative UDP responder dynamically signs whatever marker DNSKEY + _custody TXT was written to PowerDNS
  const dns = await startLoopbackUdpDns(() => {
    const dnskeyRr = pdnsState.rrsets.find((r) => r.name === zoneName && r.type === "DNSKEY");
    const txtRr = pdnsState.rrsets.find((r) => r.name === `_custody.${zoneName}` && r.type === "TXT");
    if (!dnskeyRr || !txtRr || !dnskeyRr.records[0] || !txtRr.records[0]) {
      return { dnskeys: [], dnskeyRrsigs: [], txtOwner: `_custody.${zoneName}`, txtRecords: [], txtRrsigs: [] };
    }
    const rawTxt = txtRr.records[0].content.replace(/^"|"$/g, "");
    const parts = dnskeyRr.records[0].content.trim().split(/\s+/);
    const markerDnskey: DnskeyRecord = {
      flags: Number(parts[0]),
      protocol: Number(parts[1]),
      algorithm: Number(parts[2]),
      publicKeyBase64: parts[3]!,
    };
    const reconstructed: CustodyChallengeMarker = {
      root: GENERIC_ROOT,
      issuedAtSeconds: 1_790_100_400,
      nonceHex: rawTxt,
      counter: 0,
      dnskey: markerDnskey,
      dnskeyString: dnskeyRr.records[0].content.trim(),
      keyTag: computeDnskeyTag(markerDnskey),
      txtOwner: `_custody.${zoneName}`,
      txtValue: rawTxt,
    };
    return signZone(ksk, zsk, reconstructed);
  });
  t.after(() => dns.close());

  // Retain mode via buildAnchoredCustodyOptionsFromPlan with ZERO publishChallenge hook uses real PowerDNS publisher
  const retainOptions = buildAnchoredCustodyOptionsFromPlan(
    {
      mode: "retain",
      hsdNode: { nodeUrl: hsd.url, expectedNetwork: "regtest" },
      expectedNsTargets: GENERIC_NS,
    },
    {},
    {
      clock: () => 1_790_100_400,
      generateNonceHex: () => "ef".repeat(24),
    },
    { pdns, expectedZone: zoneName, ttl: 75 },
  );
  const resolved = await resolveAnchoredCustodyEvidenceForParentDs({
    expectedZone: zoneName,
    dnsAuthority: { host: "127.0.0.1", port: dns.port },
    anchoredCustody: retainOptions,
  });
  assert.equal(resolved.anchoredProof.branch, "retain");
  assert.equal(resolved.source.mode, "hsd_anchored_proof");
  assert.equal(resolved.anchoredProof.verifiedKskKeyTag, computeDnskeyTag(ksk.dnskey));
  assert.equal(pdnsState.patchCalls.length, 1);
  assert.equal(pdnsState.rectifyCalls, 1);
  assert.equal(pdnsState.patchCalls[0]!.rrsets[0]!.ttl, 75);
  assert.equal(pdnsState.patchCalls[0]!.rrsets[1]!.records[0]!.content, `"${"ef".repeat(24)}"`);

  // Unverified fresh publisher instance refuses automatic replacement of Run 1's pair (0 writes)
  const unverifiedSecondRun = buildAnchoredCustodyOptionsFromPlan(
    {
      mode: "retain",
      hsdNode: { nodeUrl: hsd.url, expectedNetwork: "regtest" },
      expectedNsTargets: GENERIC_NS,
    },
    {},
    {
      clock: () => 1_790_100_460,
      generateNonceHex: () => "ab".repeat(24),
    },
    { pdns, expectedZone: zoneName, ttl: 75 },
  );
  await assert.rejects(
    () =>
      resolveAnchoredCustodyEvidenceForParentDs({
        expectedZone: zoneName,
        dnsAuthority: { host: "127.0.0.1", port: dns.port },
        anchoredCustody: unverifiedSecondRun,
      }),
    (err: unknown) =>
      err instanceof HnsCustodyGatherError && err.code === "hns_custody_challenge_existing_dnskey_conflict",
  );
  assert.equal(pdnsState.patchCalls.length, 1);
  assert.equal(pdnsState.rectifyCalls, 1);

  // Fresh second retain invocation with verified priorChallenge ownership (zone + issuedAtSeconds + nonceHex)
  // cleanly replaces Run 1's paired marker+TXT and advances serial
  const retainOptionsSecondRun = buildAnchoredCustodyOptionsFromPlan(
    {
      mode: "retain",
      hsdNode: { nodeUrl: hsd.url, expectedNetwork: "regtest" },
      expectedNsTargets: GENERIC_NS,
    },
    {},
    {
      clock: () => 1_790_100_460,
      generateNonceHex: () => "ab".repeat(24),
    },
    {
      pdns,
      expectedZone: zoneName,
      ttl: 75,
      priorChallenge: {
        issuedAtSeconds: resolved.anchoredProof.issuedAtSeconds,
        nonceHex: resolved.anchoredProof.nonceHex,
      },
    },
  );
  const resolvedSecond = await resolveAnchoredCustodyEvidenceForParentDs({
    expectedZone: zoneName,
    dnsAuthority: { host: "127.0.0.1", port: dns.port },
    anchoredCustody: retainOptionsSecondRun,
  });
  assert.equal(resolvedSecond.anchoredProof.branch, "retain");
  assert.equal(resolvedSecond.anchoredProof.nonceHex, "ab".repeat(24));
  assert.equal(pdnsState.patchCalls.length, 2);
  assert.equal(pdnsState.rectifyCalls, 2);
  assert.equal(pdnsState.serial, 2026121603);
  assert.equal(pdnsState.patchCalls[1]!.rrsets[1]!.records[0]!.content, `"${"ab".repeat(24)}"`);

  // Incomplete parent DS (SHA-256 only, missing SHA-384) fails closed BEFORE publishChallenge with 0 writes
  const incompleteDsHsd = await startStatefulLoopbackHsd(() => ({
    chain: "regtest",
    blocks: 810,
    bestblockhash: BLOCK_HASH_BEFORE,
    resources: {
      [GENERIC_ROOT]: {
        records: [
          { type: "NS", ns: GENERIC_NS[0]! },
          { type: "DS", ...computeDsFromDnskey(zoneName, ksk.dnskey, 2) },
        ],
      },
    },
  }));
  t.after(() => incompleteDsHsd.close());
  const incompleteDsPdnsState = makeMockPdnsStateForKsk(zoneName, ksk);
  const incompleteDsMockPdns = await startLoopbackMockPdns(zoneName, incompleteDsPdnsState);
  t.after(() => incompleteDsMockPdns.close());
  const incompleteDsPdns = new PowerDnsClient({ apiBaseUrl: incompleteDsMockPdns.url, apiKey: "pdns-fixture" });
  const incompleteDsOptions = buildAnchoredCustodyOptionsFromPlan(
    {
      mode: "retain",
      hsdNode: { nodeUrl: incompleteDsHsd.url, expectedNetwork: "regtest" },
      expectedNsTargets: GENERIC_NS,
    },
    {},
    { clock: () => 1_790_100_400, generateNonceHex: () => "ef".repeat(24) },
    { pdns: incompleteDsPdns, expectedZone: zoneName, ttl: 75 },
  );
  await assert.rejects(
    () =>
      resolveAnchoredCustodyEvidenceForParentDs({
        expectedZone: zoneName,
        dnsAuthority: { host: "127.0.0.1", port: dns.port },
        anchoredCustody: incompleteDsOptions,
      }),
    (err: unknown) =>
      err instanceof HnsCustodyGatherError &&
      err.code === "hns_custody_verification_failed" &&
      err.reasons.includes("incomplete_anchored_ds_digest_types"),
  );
  assert.equal(incompleteDsPdnsState.patchCalls.length, 0);
  assert.equal(incompleteDsPdnsState.rectifyCalls, 0);

  // Replace mode NEVER wires the retain PowerDNS publisher or any commit hook
  const replacementKsk = makeP256Key(257);
  assert.throws(
    () =>
      buildAnchoredCustodyOptionsFromPlan(
        {
          mode: "replace",
          hsdNode: { nodeUrl: hsd.url, expectedNetwork: "regtest" },
          expectedNsTargets: GENERIC_NS,
          siblingRoot: GENERIC_SIBLING,
          replacementDnskey: replacementKsk.dnskey,
        },
        {},
        undefined,
        { pdns, expectedZone: zoneName },
      ),
    /hns_entrance_cli_challenge_callback_required/,
  );
  assert.throws(
    () =>
      buildAnchoredCustodyOptionsFromPlan(
        {
          mode: "replace",
          hsdNode: { nodeUrl: hsd.url, expectedNetwork: "regtest" },
          expectedNsTargets: GENERIC_NS,
          siblingRoot: GENERIC_SIBLING,
          replacementDnskey: replacementKsk.dnskey,
        },
        {},
        { publishChallenge: async () => {} },
        { pdns, expectedZone: zoneName },
      ),
    /hns_entrance_cli_commit_callback_required/,
  );

  // Mismatched retain anchors fail closed BEFORE any PowerDNS PATCH/rectify:
  // (a) Wrong NS target in trusted hsd resource -> hns_custody_verification_failed with 0 writes
  const wrongNsPdnsState = makeMockPdnsStateForKsk(zoneName, ksk);
  const wrongNsMockPdns = await startLoopbackMockPdns(zoneName, wrongNsPdnsState);
  t.after(() => wrongNsMockPdns.close());
  const wrongNsPdns = new PowerDnsClient({ apiBaseUrl: wrongNsMockPdns.url, apiKey: "pdns-fixture" });
  const wrongNsRetainOptions = buildAnchoredCustodyOptionsFromPlan(
    {
      mode: "retain",
      hsdNode: { nodeUrl: hsd.url, expectedNetwork: "regtest" },
      expectedNsTargets: ["ns9.mismatched.test."],
    },
    {},
    { clock: () => 1_790_100_400, generateNonceHex: () => "ef".repeat(24) },
    { pdns: wrongNsPdns, expectedZone: zoneName, ttl: 75 },
  );
  await assert.rejects(
    () =>
      resolveAnchoredCustodyEvidenceForParentDs({
        expectedZone: zoneName,
        dnsAuthority: { host: "127.0.0.1", port: dns.port },
        anchoredCustody: wrongNsRetainOptions,
      }),
    (err: unknown) =>
      err instanceof HnsCustodyGatherError &&
      err.code === "hns_custody_verification_failed" &&
      err.reasons.includes("unexpected_ns_targets"),
  );
  assert.equal(wrongNsPdnsState.patchCalls.length, 0);
  assert.equal(wrongNsPdnsState.rectifyCalls, 0);

  // (b) Non-matching anchored DS in trusted hsd resource vs PowerDNS active KSK -> fails before PATCH with 0 writes
  const otherKsk = makeP256Key(257);
  const wrongDsPdnsState = makeMockPdnsStateForKsk(zoneName, otherKsk);
  const wrongDsMockPdns = await startLoopbackMockPdns(zoneName, wrongDsPdnsState);
  t.after(() => wrongDsMockPdns.close());
  const wrongDsPdns = new PowerDnsClient({ apiBaseUrl: wrongDsMockPdns.url, apiKey: "pdns-fixture" });
  const wrongDsRetainOptions = buildAnchoredCustodyOptionsFromPlan(
    {
      mode: "retain",
      hsdNode: { nodeUrl: hsd.url, expectedNetwork: "regtest" },
      expectedNsTargets: GENERIC_NS,
    },
    {},
    { clock: () => 1_790_100_400, generateNonceHex: () => "ef".repeat(24) },
    { pdns: wrongDsPdns, expectedZone: zoneName, ttl: 75 },
  );
  await assert.rejects(
    () =>
      resolveAnchoredCustodyEvidenceForParentDs({
        expectedZone: zoneName,
        dnsAuthority: { host: "127.0.0.1", port: dns.port },
        anchoredCustody: wrongDsRetainOptions,
      }),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_challenge_publish_failed",
  );
  assert.equal(wrongDsPdnsState.patchCalls.length, 0);
  assert.equal(wrongDsPdnsState.rectifyCalls, 0);

  // PowerDNS failure wraps cleanly as hns_custody_challenge_publish_failed without echoing PowerDNS body
  pdnsState.rrsets = pdnsState.rrsets.filter(
    (r) => !(r.name === zoneName && r.type === "DNSKEY") && !(r.name === `_custody.${zoneName}` && r.type === "TXT"),
  );
  pdnsState.failPatchWith = { status: 500, body: "internal-pdns-credential-sentinel-987" };
  await assert.rejects(
    () =>
      resolveAnchoredCustodyEvidenceForParentDs({
        expectedZone: zoneName,
        dnsAuthority: { host: "127.0.0.1", port: dns.port },
        anchoredCustody: retainOptions,
      }),
    (err: unknown) =>
      err instanceof HnsCustodyGatherError &&
      err.code === "hns_custody_challenge_publish_failed" &&
      !err.message.includes("internal-pdns-credential-sentinel-987"),
  );
});

test("file-journal restart recovery persists write-ahead priorChallenge beside plan across fresh builders, loss before/after PATCH, lock serialization, and CLI foreign-journal refusal", { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hns-restart-recovery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const zoneName = `${GENERIC_ROOT}.`;
  const planPath = join(dir, "retain-plan.json");
  const journalPath = custodyChallengeJournalPathForPlan(planPath);
  const ksk = makeP256Key(257);
  const zsk = makeP256Key(256);
  const pdnsState = makeMockPdnsStateForKsk(zoneName, ksk);
  const mockPdns = await startLoopbackMockPdns(zoneName, pdnsState);
  t.after(() => mockPdns.close());
  const pdns = new PowerDnsClient({ apiBaseUrl: mockPdns.url, apiKey: "pdns-fixture" });

  const hsdState: HsdState = {
    chain: "regtest",
    blocks: 850,
    bestblockhash: BLOCK_HASH_BEFORE,
    resources: {
      [GENERIC_ROOT]: buildResourceForKsk(GENERIC_ROOT, GENERIC_NS[0]!, ksk),
    },
  };
  const hsd = await startStatefulLoopbackHsd(() => hsdState);
  t.after(() => hsd.close());

  let activeIssuedAt = 1_790_200_000;
  const dns = await startLoopbackUdpDns(() => {
    const dnskeyRr = pdnsState.rrsets.find((r) => r.name === zoneName && r.type === "DNSKEY");
    const txtRr = pdnsState.rrsets.find((r) => r.name === `_custody.${zoneName}` && r.type === "TXT");
    if (!dnskeyRr || !txtRr || !dnskeyRr.records[0] || !txtRr.records[0]) {
      return { dnskeys: [], dnskeyRrsigs: [], txtOwner: `_custody.${zoneName}`, txtRecords: [], txtRrsigs: [] };
    }
    const rawTxt = txtRr.records[0].content.replace(/^"|"$/g, "");
    const parts = dnskeyRr.records[0].content.trim().split(/\s+/);
    const markerDnskey: DnskeyRecord = {
      flags: Number(parts[0]),
      protocol: Number(parts[1]),
      algorithm: Number(parts[2]),
      publicKeyBase64: parts[3]!,
    };
    return signZone(ksk, zsk, {
      root: GENERIC_ROOT,
      issuedAtSeconds: activeIssuedAt,
      nonceHex: rawTxt,
      counter: 0,
      dnskey: markerDnskey,
      dnskeyString: dnskeyRr.records[0].content.trim(),
      keyTag: computeDnskeyTag(markerDnskey),
      txtOwner: `_custody.${zoneName}`,
      txtValue: rawTxt,
    });
  });
  t.after(() => dns.close());

  const runFreshProcess = async (issuedAtSeconds: number, nonceHex: string) => {
    activeIssuedAt = issuedAtSeconds;
    // Brand-new buildAnchoredCustodyOptionsFromPlan per run (zero in-memory state carried over)
    const opts = buildAnchoredCustodyOptionsFromPlan(
      {
        mode: "retain",
        hsdNode: { nodeUrl: hsd.url, expectedNetwork: "regtest" },
        expectedNsTargets: GENERIC_NS,
      },
      {},
      { clock: () => issuedAtSeconds, generateNonceHex: () => nonceHex },
      { pdns, expectedZone: zoneName, ttl: 75, journalFile: journalPath },
    );
    return await resolveAnchoredCustodyEvidenceForParentDs({
      expectedZone: zoneName,
      dnsAuthority: { host: "127.0.0.1", port: dns.port },
      anchoredCustody: opts,
    });
  };

  // PowerDNS must report exactly one affirmative direct-dnskey setting. Every other answer refuses with the
  // precise reason, before any journal, PATCH or rectify effect, and without echoing the config or response
  const isDirectDnskeyRefusal = (err: unknown): boolean =>
    err instanceof HnsCustodyGatherError &&
    err.code === "hns_custody_pdns_direct_dnskey_required" &&
    err.message === "hns_custody_pdns_direct_dnskey_required" &&
    err.reasons.length === 0 &&
    err.cause === undefined;
  const enabledConfig = pdnsState.config;
  const configRefusals: Array<[string, MockPdnsState["config"]]> = [
    ["off", { status: 200, body: pdnsConfigBody([{ ...DIRECT_DNSKEY_ON, value: "no" }]) }],
    ["missing", { status: 200, body: pdnsConfigBody([]) }],
    ["empty list", { status: 200, body: "[]" }],
    ["conflicting", { status: 200, body: pdnsConfigBody([DIRECT_DNSKEY_ON, { ...DIRECT_DNSKEY_ON, value: "no" }]) }],
    ["duplicate", { status: 200, body: pdnsConfigBody([DIRECT_DNSKEY_ON, DIRECT_DNSKEY_ON]) }],
    ["boolean value", { status: 200, body: pdnsConfigBody([{ ...DIRECT_DNSKEY_ON, value: true }]) }],
    ["inexact value", { status: 200, body: pdnsConfigBody([{ ...DIRECT_DNSKEY_ON, value: "Yes" }]) }],
    ["missing value", { status: 200, body: pdnsConfigBody([{ type: "ConfigSetting", name: "direct-dnskey" }]) }],
    ["wrong type", { status: 200, body: pdnsConfigBody([{ ...DIRECT_DNSKEY_ON, type: "StatisticItem" }]) }],
    ["inexact name", { status: 200, body: pdnsConfigBody([{ ...DIRECT_DNSKEY_ON, name: "Direct-DNSKEY" }]) }],
    ["malformed sibling entry", { status: 200, body: pdnsConfigBody([DIRECT_DNSKEY_ON, null]) }],
    ["object instead of list", { status: 200, body: JSON.stringify(DIRECT_DNSKEY_ON) }],
    ["null body", { status: 200, body: "null" }],
    ["empty body", { status: 200, body: "" }],
    ["invalid JSON", { status: 200, body: `${PDNS_CONFIG_SENTINEL} not json` }],
    ["no content", { status: 204, body: "" }],
    ["unexpected success status", { status: 202, body: pdnsConfigBody([DIRECT_DNSKEY_ON]) }],
    ["unauthorized", { status: 401, body: PDNS_CONFIG_SENTINEL }],
    ["not found", { status: 404, body: PDNS_CONFIG_SENTINEL }],
    ["server error", { status: 500, body: PDNS_CONFIG_SENTINEL }],
    ["connection dropped", "drop_connection"],
  ];
  const zoneBeforeRefusals = structuredClone({ serial: pdnsState.serial, rrsets: pdnsState.rrsets });
  for (const [label, config] of configRefusals) {
    pdnsState.config = config;
    const configCallsBefore = pdnsState.configCalls;
    await assert.rejects(() => runFreshProcess(1_790_200_050, "01".repeat(24)), isDirectDnskeyRefusal, label);
    assert.ok(pdnsState.configCalls > configCallsBefore, label);
    assert.equal(pdnsState.patchCalls.length, 0, label);
    assert.equal(pdnsState.rectifyCalls, 0, label);
    assert.deepEqual({ serial: pdnsState.serial, rrsets: pdnsState.rrsets }, zoneBeforeRefusals, label);
    assert.equal(existsSync(journalPath), false, label);
    assert.equal(existsSync(`${journalPath}.lock`), false, label);
  }
  pdnsState.config = enabledConfig;

  // A missing lock utility or an unowned live record must have an actionable reason without disclosing raw detail.
  const lockUnavailable = "hns_custody_challenge_journal_lock_unavailable";
  const dnskeyConflict = "hns_custody_challenge_existing_dnskey_conflict";
  const txtConflict = "hns_custody_challenge_existing_txt_conflict";
  const genericFailure = "hns_custody_challenge_publish_failed";
  const isExactRefusal = (code: string) => (err: unknown): boolean =>
    err instanceof HnsCustodyGatherError &&
    err.code === code &&
    err.message === code &&
    err.reasons.length === 0 &&
    err.cause === undefined;
  for (const [reason, expected] of [
    [lockUnavailable, lockUnavailable],
    [lockUnavailable + " " + PDNS_CONFIG_SENTINEL, genericFailure],
    ["hns_custody_pdns_direct_dnskey_required: " + PDNS_CONFIG_SENTINEL, genericFailure],
    [dnskeyConflict, dnskeyConflict],
    [`${dnskeyConflict}: ${PDNS_CONFIG_SENTINEL}`, genericFailure],
    [`${dnskeyConflict}_${PDNS_CONFIG_SENTINEL}`, genericFailure],
    [`${PDNS_CONFIG_SENTINEL} ${dnskeyConflict}`, genericFailure],
    [`${dnskeyConflict}\n`, genericFailure],
    [txtConflict, txtConflict],
    [`${txtConflict}: ${PDNS_CONFIG_SENTINEL}`, genericFailure],
    [`${txtConflict}_${PDNS_CONFIG_SENTINEL}`, genericFailure],
    [`${PDNS_CONFIG_SENTINEL} ${txtConflict}`, genericFailure],
    [`${txtConflict}\n`, genericFailure],
  ] as const) {
    await assert.rejects(
      () =>
        resolveAnchoredCustodyEvidenceForParentDs({
          expectedZone: zoneName,
          dnsAuthority: { host: "127.0.0.1", port: dns.port },
          anchoredCustody: buildAnchoredCustodyOptionsFromPlan(
            {
              mode: "retain",
              hsdNode: { nodeUrl: hsd.url, expectedNetwork: "regtest" },
              expectedNsTargets: GENERIC_NS,
            },
            {},
            {
              publishChallenge: async () => {
                throw new Error(reason);
              },
            },
          ),
        }),
      isExactRefusal(expected),
    );
  }

  // Run 1 (fresh process): write-ahead persists pending C1 BEFORE PATCH, then commits C1
  const observedBeforePatch: Array<{ committed: unknown; pending: unknown }> = [];
  pdnsState.onPatchStart = () => {
    const raw = JSON.parse(readFileSync(journalPath, "utf8")) as { committed: unknown; pending: unknown };
    observedBeforePatch.push({ committed: raw.committed, pending: raw.pending });
  };
  const c1 = { issuedAtSeconds: 1_790_200_100, nonceHex: "11".repeat(24) };
  const r1 = await runFreshProcess(c1.issuedAtSeconds, c1.nonceHex);
  assert.equal(r1.anchoredProof.nonceHex, c1.nonceHex);
  assert.equal(observedBeforePatch.length, 1);
  assert.deepEqual(observedBeforePatch[0], { committed: null, pending: c1 });
  assert.equal(statSync(journalPath).mode & 0o777, 0o600);
  assert.deepEqual(await readHnsCustodyChallengeJournal(journalPath, zoneName), {
    schema: HNS_CUSTODY_CHALLENGE_JOURNAL_SCHEMA,
    zone: zoneName,
    committed: c1,
    pending: null,
  });

  // Run 2 (fresh process restart): reads C1 from journal, writes {committed: C1, pending: C2} BEFORE PATCH, replaces C1 -> C2
  const c2 = { issuedAtSeconds: 1_790_200_200, nonceHex: "22".repeat(24) };
  const r2 = await runFreshProcess(c2.issuedAtSeconds, c2.nonceHex);
  assert.equal(r2.anchoredProof.nonceHex, c2.nonceHex);
  assert.equal(pdnsState.serial, 2026121603);
  assert.deepEqual(observedBeforePatch[1], { committed: c1, pending: c2 });
  assert.deepEqual(await readHnsCustodyChallengeJournal(journalPath, zoneName), {
    schema: HNS_CUSTODY_CHALLENGE_JOURNAL_SCHEMA,
    zone: zoneName,
    committed: c2,
    pending: null,
  });

  // Setting turned off after a committed run: the journal bytes and the live C2 pair both stay untouched
  const journalBeforeDisabled = readFileSync(journalPath, "utf8");
  const zoneBeforeDisabled = structuredClone({ serial: pdnsState.serial, rrsets: pdnsState.rrsets });
  pdnsState.config = { status: 200, body: pdnsConfigBody([{ ...DIRECT_DNSKEY_ON, value: "no" }]) };
  await assert.rejects(() => runFreshProcess(1_790_200_250, "02".repeat(24)), isDirectDnskeyRefusal);
  pdnsState.config = enabledConfig;
  assert.equal(pdnsState.patchCalls.length, 2);
  assert.equal(pdnsState.rectifyCalls, 2);
  assert.deepEqual({ serial: pdnsState.serial, rrsets: pdnsState.rrsets }, zoneBeforeDisabled);
  assert.equal(readFileSync(journalPath, "utf8"), journalBeforeDisabled);
  assert.equal(existsSync(`${journalPath}.lock`), false);

  // Run 3 (loss BEFORE PATCH lands): PowerDNS returns 500; C2 stays live in PowerDNS and preserved as committed in journal
  const c3 = { issuedAtSeconds: 1_790_200_300, nonceHex: "33".repeat(24) };
  pdnsState.failPatchWith = { status: 500, body: "pdns-down-before-patch" };
  await assert.rejects(
    () => runFreshProcess(c3.issuedAtSeconds, c3.nonceHex),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_challenge_publish_failed",
  );
  pdnsState.failPatchWith = undefined;
  assert.deepEqual(await readHnsCustodyChallengeJournal(journalPath, zoneName), {
    schema: HNS_CUSTODY_CHALLENGE_JOURNAL_SCHEMA,
    zone: zoneName,
    committed: c2,
    pending: c3,
  });

  // Run 4 (fresh process recovery after loss-before-PATCH): matches live C2, preserves C2 before PATCH, publishes C4
  const c4 = { issuedAtSeconds: 1_790_200_400, nonceHex: "44".repeat(24) };
  const r4 = await runFreshProcess(c4.issuedAtSeconds, c4.nonceHex);
  assert.equal(r4.anchoredProof.nonceHex, c4.nonceHex);
  assert.equal(pdnsState.serial, 2026121604);
  assert.deepEqual(observedBeforePatch[3], { committed: c2, pending: c4 });
  assert.deepEqual(await readHnsCustodyChallengeJournal(journalPath, zoneName), {
    schema: HNS_CUSTODY_CHALLENGE_JOURNAL_SCHEMA,
    zone: zoneName,
    committed: c4,
    pending: null,
  });

  // Run 5 (loss AFTER PATCH lands): PATCH mutates PowerDNS to C5, then post-write readback fails so afterCommit never runs
  const c5 = { issuedAtSeconds: 1_790_200_500, nonceHex: "55".repeat(24) };
  pdnsState.mutateAfterPatch = (s) => {
    s.omitRrsets = true;
  };
  await assert.rejects(
    () => runFreshProcess(c5.issuedAtSeconds, c5.nonceHex),
    (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_challenge_publish_failed",
  );
  pdnsState.mutateAfterPatch = undefined;
  pdnsState.omitRrsets = false;
  assert.deepEqual(await readHnsCustodyChallengeJournal(journalPath, zoneName), {
    schema: HNS_CUSTODY_CHALLENGE_JOURNAL_SCHEMA,
    zone: zoneName,
    committed: c4,
    pending: c5,
  });

  // Run 6 (fresh process recovery after loss-after-PATCH): matches live C5 (pending), promotes C5 before PATCH, publishes C6
  const c6 = { issuedAtSeconds: 1_790_200_600, nonceHex: "66".repeat(24) };
  const r6 = await runFreshProcess(c6.issuedAtSeconds, c6.nonceHex);
  assert.equal(r6.anchoredProof.nonceHex, c6.nonceHex);
  assert.equal(pdnsState.serial, 2026121606);
  assert.deepEqual(observedBeforePatch[5], { committed: c5, pending: c6 });
  assert.deepEqual(await readHnsCustodyChallengeJournal(journalPath, zoneName), {
    schema: HNS_CUSTODY_CHALLENGE_JOURNAL_SCHEMA,
    zone: zoneName,
    committed: c6,
    pending: null,
  });

  // Competing-writer serialization: while Run 7 holds journal.lock inside PATCH, concurrent Run 8 fails closed with 0 extra writes
  const c7 = { issuedAtSeconds: 1_790_200_650, nonceHex: "71".repeat(24) };
  const c8 = { issuedAtSeconds: 1_790_200_660, nonceHex: "81".repeat(24) };
  let releasePatchGate!: () => void;
  const patchGate = new Promise<void>((resolve) => {
    releasePatchGate = resolve;
  });
  let notifyPatchEntered!: () => void;
  const patchEntered = new Promise<void>((resolve) => {
    notifyPatchEntered = resolve;
  });
  const savedOnPatchStart = pdnsState.onPatchStart;
  pdnsState.onPatchStart = async () => {
    notifyPatchEntered();
    await patchGate;
  };
  const run7Promise = runFreshProcess(c7.issuedAtSeconds, c7.nonceHex);
  let patchEnteredTimer: NodeJS.Timeout | undefined;
  try {
    // Run 7 failing or finishing before its PATCH must end the wait instead of hanging the suite.
    await Promise.race([
      patchEntered,
      run7Promise.then(() => {
        throw new Error("run7_settled_before_patch_entered");
      }),
      new Promise<never>((_resolve, reject) => {
        patchEnteredTimer = setTimeout(() => reject(new Error("run7_patch_not_entered")), 10_000);
      }),
    ]);
    const patchCountDuringLock = pdnsState.patchCalls.length;
    await assert.rejects(
      () => runFreshProcess(c8.issuedAtSeconds, c8.nonceHex),
      (err: unknown) => err instanceof HnsCustodyGatherError && err.code === "hns_custody_challenge_publish_failed",
    );
    assert.equal(pdnsState.patchCalls.length, patchCountDuringLock);
    releasePatchGate();
    const r7 = await run7Promise;
    assert.equal(r7.anchoredProof.nonceHex, c7.nonceHex);
  } finally {
    clearTimeout(patchEnteredTimer);
    releasePatchGate();
    pdnsState.onPatchStart = savedOnPatchStart;
    let cleanupTimer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.allSettled([run7Promise]),
        new Promise<never>((_resolve, reject) => {
          cleanupTimer = setTimeout(() => reject(new Error("run7_cleanup_timeout")), 10_000);
        }),
      ]);
    } finally {
      clearTimeout(cleanupTimer);
    }
  }
  assert.deepEqual(await readHnsCustodyChallengeJournal(journalPath, zoneName), {
    schema: HNS_CUSTODY_CHALLENGE_JOURNAL_SCHEMA,
    zone: zoneName,
    committed: c7,
    pending: null,
  });

  // Delayed PATCH A: the client gives up on A at its real deadline, later attempt B replaces A in the journal, and only
  // then does PowerDNS apply A. The journal no longer vouches for A, so the next attempt must refuse the live A pair
  // and write nothing, whether or not B's own PATCH landed. Ownership is never inferred from A having been ours once.
  const beforeDelayed = structuredClone({ serial: pdnsState.serial, rrsets: pdnsState.rrsets });
  const journalBeforeDelayed = readFileSync(journalPath, "utf8");
  for (const laterPatchLands of [false, true]) {
    const label = laterPatchLands ? "B committed" : "B pending";
    const a = { issuedAtSeconds: 1_790_200_710, nonceHex: "a1".repeat(24) };
    const b = { issuedAtSeconds: 1_790_200_720, nonceHex: "b1".repeat(24) };
    let releaseDelayedPatch!: () => void;
    const delayedPatch = new Promise<void>((resolve) => {
      releaseDelayedPatch = resolve;
    });
    try {
      pdnsState.onPatchStart = () => delayedPatch;
      await assert.rejects(
        () => runFreshProcess(a.issuedAtSeconds, a.nonceHex),
        isExactRefusal("hns_custody_pdns_timeout"),
        label,
      );
      const journalAfterA = await readHnsCustodyChallengeJournal(journalPath, zoneName);
      assert.deepEqual([journalAfterA?.committed, journalAfterA?.pending], [c7, a], label);

      pdnsState.onPatchStart = savedOnPatchStart;
      if (laterPatchLands) {
        const resolvedB = await runFreshProcess(b.issuedAtSeconds, b.nonceHex);
        assert.equal(resolvedB.anchoredProof.nonceHex, b.nonceHex, label);
      } else {
        pdnsState.failPatchWith = { status: 500, body: PDNS_CONFIG_SENTINEL };
        await assert.rejects(() => runFreshProcess(b.issuedAtSeconds, b.nonceHex), isExactRefusal(genericFailure), label);
        pdnsState.failPatchWith = undefined;
      }
      assert.deepEqual(observedBeforePatch.at(-1), { committed: c7, pending: b }, label);
      const journalAfterB = await readHnsCustodyChallengeJournal(journalPath, zoneName);
      assert.deepEqual(
        [journalAfterB?.committed, journalAfterB?.pending],
        laterPatchLands ? [b, null] : [c7, b],
        label,
      );

      const delayedPatchApplied = new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("late_patch_not_applied")), 5_000);
        pdnsState.mutateAfterPatch = () => {
          clearTimeout(timeout);
          resolve();
        };
      });
      releaseDelayedPatch();
      await delayedPatchApplied;
    } finally {
      releaseDelayedPatch();
      pdnsState.onPatchStart = savedOnPatchStart;
      pdnsState.failPatchWith = undefined;
      pdnsState.mutateAfterPatch = undefined;
    }
    const liveTxt = pdnsState.rrsets.find((r) => r.name === `_custody.${zoneName}` && r.type === "TXT");
    assert.equal(liveTxt?.records[0]?.content, `"${a.nonceHex}"`, label);

    const zoneWithLateA: Pick<MockPdnsState, "serial" | "rrsets"> = structuredClone({ serial: pdnsState.serial, rrsets: pdnsState.rrsets });
    const journalWithLateA = readFileSync(journalPath, "utf8");
    const writesWithLateA: [number, number] = [pdnsState.patchCalls.length, pdnsState.rectifyCalls];
    await assert.rejects(
      () => runFreshProcess(1_790_200_730, "c1".repeat(24)),
      isExactRefusal(dnskeyConflict),
      label,
    );
    assert.deepEqual([pdnsState.patchCalls.length, pdnsState.rectifyCalls], writesWithLateA, label);
    assert.deepEqual({ serial: pdnsState.serial, rrsets: pdnsState.rrsets }, zoneWithLateA, label);
    assert.equal(readFileSync(journalPath, "utf8"), journalWithLateA, label);
    assert.equal(existsSync(`${journalPath}.lock`), false, label);

    pdnsState.serial = beforeDelayed.serial;
    pdnsState.rrsets = structuredClone(beforeDelayed.rrsets);
    writeFileSync(journalPath, journalBeforeDelayed);
  }

  // Foreign live PowerDNS record not matching journal refuses BEFORE beforePatch and BEFORE PATCH (journal untouched, 0 writes)
  const foreignMarker = deriveCustodyChallengeDnskey({
    root: GENERIC_ROOT,
    issuedAtSeconds: 1_790_200_999,
    nonceHex: "99".repeat(24),
  });
  pdnsState.rrsets = pdnsState.rrsets.map((rr) => {
    if (rr.name === zoneName && rr.type === "DNSKEY") {
      return { ...rr, records: [{ content: foreignMarker.dnskeyString, disabled: false }] };
    }
    if (rr.name === `_custody.${zoneName}` && rr.type === "TXT") {
      return { ...rr, records: [{ content: `"${foreignMarker.nonceHex}"`, disabled: false }] };
    }
    return rr;
  });
  const patchCountBeforeForeign = pdnsState.patchCalls.length;
  const journalBeforeForeign = readFileSync(journalPath, "utf8");
  await assert.rejects(
    () => runFreshProcess(1_790_200_700, "77".repeat(24)),
    isExactRefusal(dnskeyConflict),
  );
  assert.equal(pdnsState.patchCalls.length, patchCountBeforeForeign);
  assert.equal(readFileSync(journalPath, "utf8"), journalBeforeForeign);

  // A foreign custody TXT with no apex DNSKEY refuses with its own label, equally without writes or record content
  pdnsState.rrsets = pdnsState.rrsets
    .filter((rr) => !(rr.name === zoneName && rr.type === "DNSKEY"))
    .map((rr) =>
      rr.name === `_custody.${zoneName}` && rr.type === "TXT"
        ? { ...rr, records: [{ content: `"${PDNS_CONFIG_SENTINEL}"`, disabled: false }] }
        : rr,
    );
  const zoneWithForeignTxt = structuredClone({ serial: pdnsState.serial, rrsets: pdnsState.rrsets });
  const rectifyCountBeforeForeignTxt = pdnsState.rectifyCalls;
  await assert.rejects(() => runFreshProcess(1_790_200_740, "78".repeat(24)), isExactRefusal(txtConflict));
  assert.equal(pdnsState.patchCalls.length, patchCountBeforeForeign);
  assert.equal(pdnsState.rectifyCalls, rectifyCountBeforeForeignTxt);
  assert.deepEqual({ serial: pdnsState.serial, rrsets: pdnsState.rrsets }, zoneWithForeignTxt);
  assert.equal(readFileSync(journalPath, "utf8"), journalBeforeForeign);

  // Refuse foreign/corrupt/bad-mode/hardlink/oversized/symlink journal data BEFORE any PowerDNS or hsd call
  writeFileSync(
    journalPath,
    JSON.stringify({
      schema: HNS_CUSTODY_CHALLENGE_JOURNAL_SCHEMA,
      zone: `${GENERIC_SIBLING}.`,
      committed: c7,
      pending: null,
    }),
    { mode: 0o600 },
  );
  chmodSync(journalPath, 0o600);
  await assert.rejects(
    () => readHnsCustodyChallengeJournal(journalPath, zoneName),
    /hns_custody_challenge_journal_invalid/,
  );

  // CLI entrypoint parses complete hnsRedirectEntranceFrom plan and refuses foreign journal beside plan before any network call
  writeFileSync(
    planPath,
    JSON.stringify({
      schema: HNS_ENTRANCE_PLAN_SCHEMA,
      entrance: {
        schema: "pirate.hns-redirect-entrance/1",
        installationId: "install-hns-restart-1",
        communityId: "0x" + "22".repeat(32),
        canonicalOrigin: "https://community.example.test",
        hnsHostname: `app.${GENERIC_ROOT}`,
        tlsCertFile: join(dir, "cert.pem"),
        tlsKeyFile: join(dir, "key.pem"),
        tlsCertSha256: "33".repeat(32),
        allowedSpkiSha256: ["44".repeat(32)],
        executable: join(dir, "caddy"),
        executableSha256: "55".repeat(32),
        configurationFile: join(dir, "Caddyfile"),
        dataDirectory: join(dir, "data"),
        httpsPort: 18443,
      },
      pdns: { apiBaseUrl: mockPdns.url, authEnvVar: "FIXTURE_PDNS_AUTH" },
      dnsAuthority: { host: "127.0.0.1", port: dns.port },
      anchoredCustody: {
        mode: "retain",
        hsdNode: { nodeUrl: hsd.url, expectedNetwork: "regtest" },
        expectedNsTargets: GENERIC_NS,
      },
      expectedIpv4: ["203.0.113.10"],
      expectedIpv6: [],
    }),
  );
  const cliForeignJournal = await runHnsEntranceCli(["--mode", "reconcile-and-verify", "--plan", planPath], {
    FIXTURE_PDNS_AUTH: "pdns-fixture",
  });
  assert.equal(cliForeignJournal.exitCode, 1);
  assert.equal(cliForeignJournal.stderr.trim(), "hns_custody_challenge_journal_invalid");
  assert.equal(pdnsState.patchCalls.length, patchCountBeforeForeign);

  // Unknown extra field in journal refused
  writeFileSync(
    journalPath,
    JSON.stringify({
      schema: HNS_CUSTODY_CHALLENGE_JOURNAL_SCHEMA,
      zone: zoneName,
      committed: c7,
      pending: null,
      extra: true,
    }),
  );
  chmodSync(journalPath, 0o600);
  await assert.rejects(
    () => readHnsCustodyChallengeJournal(journalPath, zoneName),
    /hns_custody_challenge_journal_invalid/,
  );

  // Group/world-readable mode (0644), hardlink (nlink=2), oversized (>4096B), and symlink all refused
  writeFileSync(
    journalPath,
    JSON.stringify({
      schema: HNS_CUSTODY_CHALLENGE_JOURNAL_SCHEMA,
      zone: zoneName,
      committed: c7,
      pending: null,
    }),
  );
  chmodSync(journalPath, 0o644);
  await assert.rejects(
    () => readHnsCustodyChallengeJournal(journalPath, zoneName),
    /hns_custody_challenge_journal_mode_invalid/,
  );
  chmodSync(journalPath, 0o700);
  await assert.rejects(
    () => readHnsCustodyChallengeJournal(journalPath, zoneName),
    /hns_custody_challenge_journal_mode_invalid/,
  );
  chmodSync(journalPath, 0o600);

  const hardlinkCopy = join(dir, "hardlink-journal.json");
  linkSync(journalPath, hardlinkCopy);
  await assert.rejects(
    () => readHnsCustodyChallengeJournal(journalPath, zoneName),
    /hns_custody_challenge_journal_hardlink_refused/,
  );
  rmSync(hardlinkCopy);

  writeFileSync(journalPath, " ".repeat(4097));
  chmodSync(journalPath, 0o600);
  await assert.rejects(
    () => readHnsCustodyChallengeJournal(journalPath, zoneName),
    /hns_custody_challenge_journal_invalid/,
  );

  const symlinkPlan = join(dir, "symlink-plan.json");
  const symlinkJournal = custodyChallengeJournalPathForPlan(symlinkPlan);
  const targetFile = join(dir, "other.json");
  writeFileSync(targetFile, "{}");
  chmodSync(targetFile, 0o600);
  symlinkSync(targetFile, symlinkJournal);
  await assert.rejects(
    () => readHnsCustodyChallengeJournal(symlinkJournal, zoneName),
    /hns_custody_challenge_journal_symlink_refused/,
  );
});
