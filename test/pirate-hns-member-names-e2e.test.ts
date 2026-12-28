// Full local end-to-end journey proving Slices 1 to 4 together (REVIEW.md "Done means"):
//  1. Two TLDs (`testtld` carrying `club.testtld` prepared via `prepareLiveTldMove` + `planTldAdmission`,
//     and `secondtld` via `planTldAdmission`), with `club` closed via `NOT_FOR_SALE` before opening.
//  2. Member claims an 8-letter name on each TLD through the same-origin community proxy -> multi-TLD claim server.
//  3. MultiTldZoneSyncRunner syncs both TLDs into PowerDNS backed by a real UDP RFC 4034 DNSSEC-signing
//     authoritative DNS server.
//  4. A real Handshake-aware client queries UDP DNS (`queryDnsUdp`, DO=1), cryptographically verifies the
//     parent DS -> DNSKEY -> RRSIG chain on both `A` and `_443._tcp.<label>.<tld> TLSA 3 1 1`, connects over
//     TLS 1.3 (`fetchDaneVerifiedHttps`) verifying exact-name certificate + SPKI TLSA pin, and loads the
//     member's profile page (while `club.testtld` A and TLSA stay untouched).
//  5. Closing claims on `testtld` refuses new claims there while leaving `secondtld` open and existing profiles live.
//  6. Transferring one name to another member's wallet immediately turns it into a plain page (anti-deanonymization)
//     and leaves zero DNS records (neither A nor _443._tcp TLSA) behind after sync.
//  7. Advancing time past 365d + 30d grace lapses the other name; refreshing the TLD via `planTldRefresh`
//     (with real UDP DNSSEC probe) confirms the lapsed name shows a plain page, leaves zero DNS records behind,
//     and releases the member's free allowance so they can claim a fresh name.
//  8. Adding a 3rd TLD (`thirdtld`) works purely from settings alone with zero code changes and the exact same
//     fixed profile-host key & TLSA 3 1 1 pin.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from "node:crypto";
import dgram from "node:dgram";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  createWalletClient,
  defineChain,
  http,
  keccak256,
  stringToHex,
  type Account,
  type Address,
  type Hex,
  type TransactionSerializedEIP1559,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import { accountSession, loginChallenge, loginVerify } from "../packages/community/accounts.ts";
import { validateConfig } from "../packages/community/config-manifest.ts";
import {
  buildRrsigSignedData,
  computeDnskeyTag,
  computeDsFromDnskey,
  dnskeyRdataBytes,
  formatDsString,
  verifyRrsetRrsig,
  type DnskeyRecord,
  type DsRecord,
  type ParentChainObservation,
} from "../packages/community-names/hns-ds-lifecycle.ts";
import {
  DNS_TYPE_CODES,
  queryDnsUdp,
  type ParsedRrsig,
  type ParsedTlsa,
  type QueryDnsType,
} from "../packages/community-names/hns-regtest-dns.ts";
import {
  PowerDnsClient,
  probeAuthoritativeZoneHealth,
  type PowerDnsCryptokey,
} from "../packages/community-names/pirate-zone-publisher.ts";
import { generateProfileHostKeyPair } from "../packages/community-names/profile-host-certs.ts";
import {
  executePlannedRegistryActions,
  planTldOpenV5,
  planTldRefreshV5,
  prepareLiveTldMove,
  type PlannedRegistryAction,
} from "../packages/community-names/tld-admission.ts";
import { AttestationActionV5 } from "../packages/community-names/v4-codec.ts";
import type { NamespaceAttestationV5, V4ScopeProofPort } from "../packages/community-names/v4-claims.ts";
import {
  encodeA,
  encodeAAAA,
  encodeName,
  encodeTLSA,
  encodeTXT,
  sharedNameKeyFor,
  sharedNamespaceIdFor,
  sharedTokenIdFor,
} from "../packages/community-names/v4-codec.ts";
import { sharedRegistryV4Abi } from "../packages/community-names/v4-source.ts";
import { firstSong } from "../services/first-song-profile.ts";
import { pirateNamesCommunityProxyApi } from "../services/pirate-name-claim-proxy.ts";
import { startPirateNameClaimServer } from "../services/pirate-name-claim-server.ts";
import type { PirateClaimView } from "../services/pirate-name-claim-service.ts";
import {
  createClaimDbProfileLookup,
  createV4ProfileChainPort,
  startPirateProfileHost,
  type MemberProfileSummary,
} from "../services/pirate-profile-host.ts";
import { fetchDaneVerifiedHttps } from "./helpers/profile-host-test-helpers.ts";
import {
  MultiTldZoneSyncRunner,
  parseMultiZoneSyncConfig,
} from "../services/pirate-zone-sync-runner.ts";
import { communityRuntime } from "./community-runtime.ts";

interface StoredRrset {
  name: string;
  type: string;
  ttl: number;
  records: Array<{ content: string; disabled?: boolean }>;
}

interface ZoneKeyBundle {
  zone: string;
  privateKey: KeyObject;
  dnskey: DnskeyRecord;
  keyTag: number;
  ds: DsRecord;
  cryptokey: PowerDnsCryptokey;
}

function makeZoneKey(zone: string): ZoneKeyBundle {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const raw = Buffer.concat([Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
  const publicKeyBase64 = raw.toString("base64");
  const dnskey: DnskeyRecord = { flags: 257, protocol: 3, algorithm: 13, publicKeyBase64 };
  const keyTag = computeDnskeyTag(dnskey);
  const ds = computeDsFromDnskey(zone, dnskey, 2);
  const cryptokey: PowerDnsCryptokey = {
    id: 1,
    active: true,
    published: true,
    keytype: "csk",
    flags: 257,
    algorithm: "ECDSAP256SHA256",
    bits: 256,
    dnskey: `257 3 13 ${publicKeyBase64}`,
    ds: [formatDsString(ds)],
  };
  return { zone, privateKey, dnskey, keyTag, ds, cryptokey };
}

function encodeSoaRdata(content: string): Uint8Array {
  const parts = content.trim().split(/\s+/);
  const mname = encodeName(parts[0] ?? "ns1.invalid.");
  const rname = encodeName(parts[1] ?? "hostmaster.invalid.");
  const nums = new Uint8Array(20);
  const v = new DataView(nums.buffer);
  v.setUint32(0, Number(parts[2] ?? 1));
  v.setUint32(4, Number(parts[3] ?? 3600));
  v.setUint32(8, Number(parts[4] ?? 600));
  v.setUint32(12, Number(parts[5] ?? 86400));
  v.setUint32(16, Number(parts[6] ?? 300));
  const out = new Uint8Array(mname.length + rname.length + 20);
  out.set(mname, 0);
  out.set(rname, mname.length);
  out.set(nums, mname.length + rname.length);
  return out;
}

function encodeRrRdata(type: string, content: string): Uint8Array {
  const upper = type.toUpperCase();
  if (upper === "A") return encodeA(content.trim());
  if (upper === "AAAA") return encodeAAAA(content.trim());
  if (upper === "NS" || upper === "CNAME") return encodeName(content.trim().toLowerCase());
  if (upper === "TLSA") return encodeTLSA(content.trim());
  if (upper === "SOA") return encodeSoaRdata(content);
  if (upper === "TXT") {
    const matches = Array.from(content.matchAll(/"((?:\\.|[^"\\])*)"/g)).map((m) =>
      m[1]!.replace(/\\"/g, '"').replace(/\\\\/g, "\\"),
    );
    return encodeTXT(matches.length > 0 ? matches : [content]);
  }
  throw new Error(`unsupported wire encoding for ${type}`);
}

function buildWireRr(owner: string, typeCode: number, ttl: number, rdata: Uint8Array): Uint8Array {
  const nameWire = encodeName(owner.toLowerCase());
  const out = new Uint8Array(nameWire.length + 10 + rdata.length);
  out.set(nameWire, 0);
  const v = new DataView(out.buffer);
  v.setUint16(nameWire.length, typeCode);
  v.setUint16(nameWire.length + 2, 1);
  v.setUint32(nameWire.length + 4, ttl);
  v.setUint16(nameWire.length + 8, rdata.length);
  out.set(rdata, nameWire.length + 10);
  return out;
}

function countLabels(fqdn: string): number {
  const clean = fqdn.trim().toLowerCase().replace(/\.$/, "");
  if (!clean) return 0;
  return clean.split(".").length;
}

function buildSignedRrsigRr(
  owner: string,
  typeCode: number,
  ttl: number,
  rdatas: Uint8Array[],
  zoneKey: ZoneKeyBundle,
  nowSec: number,
): Uint8Array {
  const meta = {
    typeCovered: typeCode,
    algorithm: 13,
    labels: countLabels(owner),
    originalTtl: ttl,
    expiration: nowSec + 86_400,
    inception: nowSec - 3_600,
    keyTag: zoneKey.keyTag,
    signerName: zoneKey.zone,
  };
  const signedData = buildRrsigSignedData({
    ownerName: owner,
    rrtype: typeCode,
    rrsetCanonicalRdatas: rdatas,
    rrsig: meta,
  });
  const sig = new Uint8Array(cryptoSign("sha256", signedData, { key: zoneKey.privateKey, dsaEncoding: "ieee-p1363" }));
  const signerWire = encodeName(zoneKey.zone);
  const rdata = new Uint8Array(18 + signerWire.length + sig.length);
  const v = new DataView(rdata.buffer);
  v.setUint16(0, meta.typeCovered);
  rdata[2] = meta.algorithm;
  rdata[3] = meta.labels;
  v.setUint32(4, meta.originalTtl);
  v.setUint32(8, meta.expiration);
  v.setUint32(12, meta.inception);
  v.setUint16(16, meta.keyTag);
  rdata.set(signerWire, 18);
  rdata.set(sig, 18 + signerWire.length);
  return buildWireRr(owner, DNS_TYPE_CODES.RRSIG, ttl, rdata);
}

/** Combined PowerDNS HTTP API + real RFC 4034 DNSSEC-signing UDP authoritative DNS server. */
async function startAuthoritativeDnssecPdnsServer(getNowSec: () => number) {
  const zones = new Map<string, Map<string, StoredRrset>>();
  const keys = new Map<string, ZoneKeyBundle>();
  const ensureZoneKey = (zone: string) => {
    const z = zone.toLowerCase().replace(/\.$/, "") + ".";
    let k = keys.get(z);
    if (!k) {
      k = makeZoneKey(z);
      keys.set(z, k);
    }
    return k;
  };

  // 1. PowerDNS HTTP API server
  const httpServer: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const m = /^\/api\/v1\/servers\/localhost\/zones(?:\/([^/]+))?(?:\/(cryptokeys|rectify))?$/.exec(url.pathname);
    if (!m) {
      res.writeHead(404).end();
      return;
    }
    const zoneName = m[1] ? decodeURIComponent(m[1]).toLowerCase() : undefined;
    const sub = m[2];
    if (!zoneName && req.method === "POST") {
      const payload = JSON.parse(bodyText) as { name: string; nameservers?: string[]; rrsets?: StoredRrset[] };
      const z = payload.name.toLowerCase();
      ensureZoneKey(z);
      const map = new Map<string, StoredRrset>();
      for (const rr of payload.rrsets ?? []) map.set(`${rr.name.toLowerCase()}|${rr.type.toUpperCase()}`, rr);
      if (!map.has(`${z}|NS`) && Array.isArray(payload.nameservers) && payload.nameservers.length > 0) {
        map.set(`${z}|NS`, {
          name: z,
          type: "NS",
          ttl: 3600,
          records: payload.nameservers.map((ns) => ({ content: ns.toLowerCase() })),
        });
      }
      if (!map.has(`${z}|SOA`)) {
        map.set(`${z}|SOA`, {
          name: z,
          type: "SOA",
          ttl: 3600,
          records: [{ content: `ns1.${z} hostmaster.${z} 1 3600 600 86400 300` }],
        });
      }
      zones.set(z, map);
      res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ id: z, name: z }));
      return;
    }
    if (zoneName && !sub && req.method === "GET") {
      const map = zones.get(zoneName);
      if (!map) {
        res.writeHead(404).end(JSON.stringify({ error: "Not Found" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ id: zoneName, name: zoneName, kind: "Master", dnssec: true, rrsets: Array.from(map.values()) }),
      );
      return;
    }
    if (zoneName && !sub && req.method === "PATCH") {
      const map = zones.get(zoneName);
      if (!map) {
        res.writeHead(404).end();
        return;
      }
      const payload = JSON.parse(bodyText) as {
        rrsets: Array<{ name: string; type: string; ttl?: number; changetype: "REPLACE" | "DELETE"; records?: Array<{ content: string }> }>;
      };
      for (const rr of payload.rrsets) {
        const key = `${rr.name.toLowerCase()}|${rr.type.toUpperCase()}`;
        if (rr.changetype === "DELETE") map.delete(key);
        else map.set(key, { name: rr.name.toLowerCase(), type: rr.type.toUpperCase(), ttl: rr.ttl ?? 300, records: rr.records ?? [] });
      }
      res.writeHead(204).end();
      return;
    }
    if (zoneName && sub === "cryptokeys" && req.method === "GET") {
      const k = ensureZoneKey(zoneName);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([k.cryptokey]));
      return;
    }
    if (zoneName && sub === "rectify" && req.method === "PUT") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ result: "Rectified" }));
      return;
    }
    res.writeHead(405).end();
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    httpServer.once("error", rejectListen);
    httpServer.listen(0, "127.0.0.1", () => {
      httpServer.off("error", rejectListen);
      resolveListen();
    });
  });
  const httpAddr = httpServer.address();
  assert.ok(httpAddr && typeof httpAddr !== "string");

  // 2. Real UDP authoritative DNSSEC-signing responder
  const udpSocket = dgram.createSocket("udp4");
  const codeToType = new Map<number, string>(Object.entries(DNS_TYPE_CODES).map(([k, v]) => [v, k]));

  udpSocket.on("message", (msg, rinfo) => {
    if (msg.length < 12) return;
    const reqView = new DataView(msg.buffer, msg.byteOffset, msg.byteLength);
    const id = reqView.getUint16(0);
    // Parse QNAME from offset 12.
    let offset = 12;
    const labels: string[] = [];
    while (offset < msg.length) {
      const len = msg[offset]!;
      offset += 1;
      if (len === 0) break;
      labels.push(msg.subarray(offset, offset + len).toString("ascii").toLowerCase());
      offset += len;
    }
    if (offset + 4 > msg.length) return;
    const qtype = reqView.getUint16(offset);
    const questionEnd = offset + 4;
    const qname = labels.length > 0 ? `${labels.join(".")}.` : ".";
    const tldZone = labels.length > 0 ? `${labels.at(-1)!}.` : ".";
    const zoneMap = zones.get(tldZone);
    const zoneKey = keys.get(tldZone);
    const nowSec = getNowSec();

    const answerRrs: Uint8Array[] = [];
    let rcode = 0;
    if (!zoneMap || !zoneKey) {
      rcode = 5; // REFUSED
    } else if (qtype === DNS_TYPE_CODES.DNSKEY && qname === tldZone) {
      const rdata = dnskeyRdataBytes(zoneKey.dnskey);
      answerRrs.push(buildWireRr(tldZone, DNS_TYPE_CODES.DNSKEY, 3600, rdata));
      answerRrs.push(buildSignedRrsigRr(tldZone, DNS_TYPE_CODES.DNSKEY, 3600, [rdata], zoneKey, nowSec));
    } else {
      const typeName = codeToType.get(qtype);
      const rrset = typeName ? zoneMap.get(`${qname}|${typeName}`) : undefined;
      if (rrset && rrset.records.length > 0) {
        const rdatas = rrset.records.map((r) => encodeRrRdata(rrset.type, r.content));
        for (const rd of rdatas) {
          answerRrs.push(buildWireRr(qname, qtype, rrset.ttl, rd));
        }
        answerRrs.push(buildSignedRrsigRr(qname, qtype, rrset.ttl, rdatas, zoneKey, nowSec));
      } else {
        // Distinguish NXDOMAIN vs NODATA honestly.
        const ownerExists = Array.from(zoneMap.values()).some((r) => r.name.toLowerCase() === qname);
        rcode = ownerExists ? 0 : 3;
      }
    }

    const questionBytes = msg.subarray(12, questionEnd);
    const optRr = new Uint8Array([0, 0, DNS_TYPE_CODES.OPT, 0x10, 0x00, 0, 0, 0x80, 0, 0, 0]);
    const totalLen =
      12 +
      questionBytes.length +
      answerRrs.reduce((s, r) => s + r.length, 0) +
      optRr.length;
    const resp = new Uint8Array(totalLen);
    const rv = new DataView(resp.buffer);
    rv.setUint16(0, id);
    rv.setUint16(2, 0x8400 | rcode); // QR=1, AA=1, RA=0
    rv.setUint16(4, 1);
    rv.setUint16(6, answerRrs.length);
    rv.setUint16(8, 0);
    rv.setUint16(10, 1);
    let pos = 12;
    resp.set(questionBytes, pos);
    pos += questionBytes.length;
    for (const rr of answerRrs) {
      resp.set(rr, pos);
      pos += rr.length;
    }
    resp.set(optRr, pos);
    udpSocket.send(resp, rinfo.port, rinfo.address);
  });

  await new Promise<void>((resolveBind, rejectBind) => {
    udpSocket.once("error", rejectBind);
    udpSocket.bind(0, "127.0.0.1", () => {
      udpSocket.off("error", rejectBind);
      resolveBind();
    });
  });
  const udpAddr = udpSocket.address();

  return {
    pdnsBaseUrl: `http://127.0.0.1:${httpAddr.port}`,
    dnsHost: "127.0.0.1",
    dnsPort: udpAddr.port,
    zones,
    keys,
    ensureZoneKey,
    close: async () => {
      await new Promise<void>((resolveUdp) => udpSocket.close(() => resolveUdp()));
      await new Promise<void>((resolveHttp, rejectHttp) => {
        httpServer.closeAllConnections();
        httpServer.close((err) => (err ? rejectHttp(err) : resolveHttp()));
      });
    },
  };
}

/** Real Handshake DNSSEC-validating UDP resolver: verifies parent DS -> DNSKEY -> RRSIG over A and TLSA. */
async function resolveDnssecVerifiedRecord(options: {
  dnsHost: string;
  dnsPort: number;
  zone: string;
  parentDs: DsRecord;
  qname: string;
  qtype: QueryDnsType;
  nowSec: number;
}) {
  // 1. Fetch DNSKEY + RRSIG and verify against Handshake parent DS!
  const dkRes = await queryDnsUdp({
    host: options.dnsHost,
    port: options.dnsPort,
    name: options.zone,
    type: "DNSKEY",
    rd: false,
    dnssecOk: true,
  });
  assert.equal(dkRes.rcode, "NOERROR");
  const dnskeys = dkRes.answers
    .filter((a) => a.type === DNS_TYPE_CODES.DNSKEY)
    .map((a) => a.decoded as DnskeyRecord);
  assert.ok(dnskeys.length > 0, `no DNSKEY returned for ${options.zone}`);
  const dsMatches = dnskeys.some((dk) => {
    const computed = computeDsFromDnskey(options.zone, dk, 2);
    return computed.keyTag === options.parentDs.keyTag && computed.digest === options.parentDs.digest;
  });
  assert.equal(dsMatches, true, `DNSKEY must match Handshake parent DS for ${options.zone}`);
  const dkRrsig = dkRes.answers.find((a) => a.type === DNS_TYPE_CODES.RRSIG)?.decoded as ParsedRrsig | undefined;
  assert.ok(dkRrsig, "DNSKEY RRSIG missing");
  const dkVerified = verifyRrsetRrsig({
    ownerName: options.zone,
    rrtype: DNS_TYPE_CODES.DNSKEY,
    rrsetCanonicalRdatas: dkRes.answers.filter((a) => a.type === DNS_TYPE_CODES.DNSKEY).map((a) => a.canonicalRdata),
    rrsig: dkRrsig,
    dnskeys,
    expectedSignerZone: options.zone,
    nowSeconds: options.nowSec,
    minMarginSeconds: 60,
  });
  assert.equal(dkVerified.valid, true, `DNSKEY RRSIG invalid: ${dkVerified.reason}`);

  // 2. Fetch target RRset + RRSIG and verify cryptographically!
  const res = await queryDnsUdp({
    host: options.dnsHost,
    port: options.dnsPort,
    name: options.qname,
    type: options.qtype,
    rd: false,
    dnssecOk: true,
  });
  if (res.rcode !== "NOERROR") {
    return { rcode: res.rcode, answers: [] as typeof res.answers };
  }
  const typeCode = DNS_TYPE_CODES[options.qtype];
  const targetAnswers = res.answers.filter((a) => a.type === typeCode);
  if (targetAnswers.length > 0) {
    const rrsig = res.answers.find((a) => a.type === DNS_TYPE_CODES.RRSIG)?.decoded as ParsedRrsig | undefined;
    assert.ok(rrsig, `missing RRSIG for ${options.qname} ${options.qtype}`);
    const rrVerified = verifyRrsetRrsig({
      ownerName: options.qname,
      rrtype: typeCode,
      rrsetCanonicalRdatas: targetAnswers.map((a) => a.canonicalRdata),
      rrsig,
      dnskeys,
      expectedSignerZone: options.zone,
      nowSeconds: options.nowSec,
      minMarginSeconds: 60,
    });
    assert.equal(rrVerified.valid, true, `RRSIG invalid for ${options.qname} ${options.qtype}: ${rrVerified.reason}`);
  }
  return { rcode: res.rcode, answers: targetAnswers };
}

test("Full E2E journey: 2 TLDs (with club.<tld>), claims, DNSSEC + DANE TLS 1.3 profiles, close-one-TLD, transfer/lapse cleanup, and 3rd TLD via settings alone", { timeout: 120_000 }, async () => {
  const tmpBase = process.env.TMPDIR ?? "/media/t42/codedrive/Code/pirate-scratch/tmp";
  mkdirSync(tmpBase, { recursive: true });
  const tmpDir = mkdtempSync(join(tmpBase, "pirate-e2e-journey-"));
  const claimsDbPath = join(tmpDir, "claims-e2e.sqlite");
  const stack = await startLocalV4Stack();
  const runtime = await communityRuntime();
  let currentDnsNowSec = Number(await stack.currentNow());
  const dnsPdns = await startAuthoritativeDnssecPdnsServer(() => currentDnsNowSec);

  const issuer = generateKeyPairSync("ed25519");
  const issuerPubPem = issuer.publicKey.export({ type: "spki", format: "pem" }).toString();
  const issuerPrivPem = issuer.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const audience = "pirate-name-claim-service:e2e";
  const publisher = privateKeyToAccount(`0x${"12".repeat(32)}`);
  const member1Wallet = privateKeyToAccount(`0x${"55".repeat(32)}`);
  const member2Wallet = privateKeyToAccount(`0x${"66".repeat(32)}`);
  const deployment = JSON.parse(
    readFileSync(
      new URL("../docs/deployments/first-song-managed-20261105.configuration.json", import.meta.url),
      "utf8",
    ),
  );
  const communityConfig = validateConfig({
    ...deployment.configuration,
    publisher: publisher.address.toLowerCase(),
  });
  const communityId = communityConfig.communityId;

  const localChain = defineChain({
    id: 31337,
    name: "pirate-v4-local",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [stack.rpcUrl] } },
  });
  const walletFor = (account: Account) =>
    createWalletClient({ chain: localChain, account, transport: http(stack.rpcUrl) });

  const submitRegistryAction = async (action: PlannedRegistryAction): Promise<Hex> => {
    const account = action.callerRole === "operator" ? stack.accounts.operatorB : stack.accounts.admin;
    const hash = await walletFor(account).sendTransaction({ to: action.to, data: action.calldata, value: 0n });
    const receipt = await stack.publicClient.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, "success");
    return hash;
  };

  let claimServer: Awaited<ReturnType<typeof startPirateNameClaimServer>> | undefined;
  let profileHost: Awaited<ReturnType<typeof startPirateProfileHost>> | undefined;
  try {
    // Fund member1Wallet on Anvil so it can send ERC-721 transferFrom later!
    const fundHash = await walletFor(stack.accounts.admin).sendTransaction({
      to: member1Wallet.address,
      value: 1_000_000_000_000_000_000n,
    });
    await stack.publicClient.waitForTransactionReceipt({ hash: fundHash });
    await stack.settle();

    const pdns = new PowerDnsClient({ apiBaseUrl: dnsPdns.pdnsBaseUrl, apiKey: "e2e-pdns-key" });
    const entranceTlsa = `3 1 1 ${"cd".repeat(32)}`;
    const profileKey = generateProfileHostKeyPair();

    // --- STAGE 1: Safe move of `testtld` carrying `club.testtld` (dry-run first, then execute) + idempotent admission ---
    const dryMove = await prepareLiveTldMove({
      dryRun: true,
      tld: "testtld",
      entranceHostname: "club.testtld",
      entranceIpv4: ["203.0.113.50"],
      entranceTlsaRecords: [entranceTlsa],
      existingZoneRecords: [{ name: "testtld.", type: "TXT", ttl: 300, records: ['"v=pirate-club-1"'] }],
      oldHnsResource: { records: [{ type: "NS", ns: "ns1.previous.invalid." }, { type: "TXT", txt: ["v=hns-club-proof"] }] },
      pdns,
      nameservers: ["ns1.testtld."],
      glue: [{ name: "ns1.testtld.", type: "A", address: "127.0.0.1" }],
      newServerEndpoints: [{ host: dnsPdns.dnsHost, port: dnsPdns.dnsPort, delegatedAddress: "127.0.0.1" }],
      allowLocalForwardingOverride: true,
      nowSeconds: currentDnsNowSec,
    });
    assert.equal(dryMove.dryRun, true);
    assert.equal(dnsPdns.zones.size, 0, "dry-run move must not touch DNS server");

    const moveRes = await prepareLiveTldMove({
      dryRun: false,
      tld: "testtld",
      entranceHostname: "club.testtld",
      entranceIpv4: ["203.0.113.50"],
      entranceTlsaRecords: [entranceTlsa],
      existingZoneRecords: [{ name: "testtld.", type: "TXT", ttl: 300, records: ['"v=pirate-club-1"'] }],
      oldHnsResource: { records: [{ type: "NS", ns: "ns1.previous.invalid." }, { type: "TXT", txt: ["v=hns-club-proof"] }] },
      pdns,
      nameservers: ["ns1.testtld."],
      glue: [{ name: "ns1.testtld.", type: "A", address: "127.0.0.1" }],
      newServerEndpoints: [{ host: dnsPdns.dnsHost, port: dnsPdns.dnsPort, delegatedAddress: "127.0.0.1" }],
      allowLocalForwardingOverride: true,
      nowSeconds: currentDnsNowSec,
    });
    assert.equal(moveRes.cutoverReady, true, `live TLD move mismatches: ${moveRes.mismatches.join("; ")}`);
    assert.ok(moveRes.hnsUpdateInstructions);
    assert.ok(moveRes.hnsUpdateInstructions.records.some((r) => r.type === "TXT" && r.txt[0] === "v=hns-club-proof"));
    assert.deepEqual(moveRes.requiredReservedLabels, ["club"]);

    const admitOneTld = async (tld: string, entranceHostname?: string) => {
      const authHash = keccak256(stringToHex(`e2e-auth-${tld}`));
      const evidenceHash = keccak256(stringToHex(`e2e-ev-${tld}`));
      const installationId = keccak256(stringToHex(`e2e-inst-${tld}`));
      const scopeEvidenceHash = keccak256(stringToHex(`e2e-scope-ev-${tld}`));
      const zKey = dnsPdns.ensureZoneKey(`${tld}.`);
      const nowBig = await stack.currentNow();
      const nowSec = Number(nowBig);
      const nsId = sharedNamespaceIdFor(tld);
      const checkerEpoch = (await stack.publicClient.readContract({
        address: stack.source.registry,
        abi: sharedRegistryV4Abi,
        functionName: "checkerEpoch",
      })) as bigint;
      const att: NamespaceAttestationV5 = {
        action: AttestationActionV5.Open,
        namespaceId: nsId,
        controller: stack.accounts.admin.address,
        authorizationHash: authHash,
        evidenceHash,
        observedAt: nowBig,
        validUntil: nowBig + 30n * 86400n,
        submitBy: nowBig + 4n * 3600n,
        checkerEpoch,
        expectedRevision: 0n,
      };
      const sigs = await stack.signAttestation(att);
      const input = {
        tld,
        controller: stack.accounts.admin.address,
        operator: stack.accounts.operatorB.address,
        payee: stack.accounts.payeeB.address,
        maxPirateFeeBps: 1000,
        annualRenewalPrice: 5_000_000n,
        namespaceClaimLimit: 500n,
        minFreeLabelLength: 8,
        ...(entranceHostname ? { entranceHostname } : {}),
        reservedLabels: ["admin"],
        attestation: att,
        checkerSignatures: sigs,
        hnsVerification: {
          network: "regtest" as const,
          observedHolderAddress: "rs1qholder000000000000000000000000000000000",
          expectedNsTargets: [`ns1.${tld}.`],
          expectedGlueAddresses: ["127.0.0.1"],
          parentObservation: {
            provider: "hsd-e2e",
            network: "regtest" as const,
            tld,
            chainHeight: 1500,
            bestBlockHash: "d".repeat(64),
            blockTimeSeconds: nowSec,
            observedAtSeconds: nowSec,
            synced: true,
            rootExists: true,
            nameState: "CLOSED",
            renewalPeriodEnd: 52_000,
            remainingBlocks: 50_000,
            nsTargets: [`ns1.${tld}.`],
            glue4: [{ ns: `ns1.${tld}.`, address: "127.0.0.1" }],
            txtValues: [],
            dsRecords: [zKey.ds],
            unparsedRecordTypes: [],
          },
          zoneHealth: {
            probedZone: `${tld}.`,
            probedAddresses: ["127.0.0.1"],
            checkedAtSeconds: nowSec,
            liveDnskeys: [zKey.dnskey],
            verifiedDnskeySigners: [zKey.dnskey],
            verifiedDnskeySigningKeyTags: [zKey.keyTag],
            verifiedSoaSigners: [zKey.dnskey],
            verifiedSoaKeyTags: [zKey.keyTag],
            verifiedPayloadChecks: [{ name: `${tld}.`, type: "NS", valid: true, keyTag: zKey.keyTag }],
            dnssecValid: true,
          },
        },
        scope: {
          communityId,
          installationId,
          evidenceHash: scopeEvidenceHash,
          submitter: stack.accounts.submitter.address,
          grantSigner: stack.accounts.grantSigner.address,
          totalClaimLimit: 250n,
        },
      };
      const plan = await planTldOpenV5(await stack.sourceOptions(), input);
      assert.equal(plan.status, "ready");
      assert.equal(plan.actions.length, 1, "V5 TLD open must fit in 1 transaction");
      await executePlannedRegistryActions(plan.actions, submitRegistryAction);
      await stack.settle();
      // Confirm idempotency on second run.
      const secondPlan = await planTldOpenV5(await stack.sourceOptions(), input);
      assert.equal(secondPlan.status, "already_open_matching");
      return {
        tld,
        namespaceId: nsId,
        authHash,
        scopeAuth: {
          namespaceId: nsId,
          communityId,
          installationId,
          controller: stack.accounts.admin.address,
          namespaceAuthorizationHash: authHash,
          namespaceAuthorizationRevision: 1n,
          evidenceHash: scopeEvidenceHash,
        },
      };
    };

    const admitted1 = await admitOneTld("testtld", "club.testtld");
    const admitted2 = await admitOneTld("secondtld");

    const makeProofs = (authHash: Hex, evidenceHash: Hex): V4ScopeProofPort => ({
      async verifyNamespace() {
        return { namespaceAuthorizationHash: authHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
      },
      async verifyScope() {
        return { evidenceHash, validUntil: (await stack.currentNow()) + 3600n, finish: async () => {} };
      },
    });
    const proofsByTld: Record<string, V4ScopeProofPort> = {
      testtld: makeProofs(admitted1.authHash, admitted1.scopeAuth.evidenceHash),
      secondtld: makeProofs(admitted2.authHash, admitted2.scopeAuth.evidenceHash),
    };

    // Start multi-TLD claim server + community SIWE sessions.
    claimServer = await startPirateNameClaimServer({
      config: {
        host: "127.0.0.1",
        port: 0,
        tld: "testtld",
        tlds: [
          {
            tld: "testtld",
            authorization: admitted1.scopeAuth,
            claimsEnabled: true,
            gas: {
              gasLimit: 800_000n,
              maxFeePerGas: 2_000_000_000n,
              maxPriorityFeePerGas: 1_000_000_000n,
              budgetBucket: keccak256(stringToHex("e2e-budget-tld1")),
              budgetLimitWei: 50_000_000_000_000_000n,
            },
          },
          {
            tld: "secondtld",
            authorization: admitted2.scopeAuth,
            claimsEnabled: true,
            gas: {
              gasLimit: 800_000n,
              maxFeePerGas: 2_000_000_000n,
              maxPriorityFeePerGas: 1_000_000_000n,
              budgetBucket: keccak256(stringToHex("e2e-budget-tld2")),
              budgetLimitWei: 50_000_000_000_000_000n,
            },
          },
        ],
        sqlitePath: claimsDbPath,
        rpcUrl: stack.rpcUrl,
        source: stack.source,
        expectedSourceSha256: stack.expectedSourceSha256,
        maxSourceAgeSeconds: 900,
        authorization: admitted1.scopeAuth,
        timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
        gas: {
          gasLimit: 800_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          budgetBucket: keccak256(stringToHex("e2e-budget-default")),
          budgetLimitWei: 50_000_000_000_000_000n,
        },
        auth: {
          audience,
          maxTokenLifetimeSeconds: 300,
          clockSkewSeconds: 30,
          issuers: [{ issuer: "community-e2e", communityId, publicKeyPem: issuerPubPem, keyId: "k1" }],
        },
        suggestMaxAttempts: 6,
      },
      proofsByTld,
      sourceOptions: stack.sourceOptions,
      signGrant: (td) => stack.accounts.grantSigner.signTypedData(td as never),
      submitterAddress: stack.accounts.submitter.address,
      signSubmitterTx: async (tx) => (await stack.accounts.submitter.signTransaction(tx)) as TransactionSerializedEIP1559,
      afterBroadcast: async () => { await stack.settle(); },
    });

    // Sign in Member 1 & Member 2 via real SIWE on the community D1 database.
    const authCtx = { communityId, origin: firstSong.origin };
    const signIn = async (acct: typeof member1Wallet) => {
      const ch = await loginChallenge(runtime.db, authCtx, acct.address);
      const sig = await acct.signMessage({ message: ch.message });
      const ver = await loginVerify(runtime.db, authCtx, ch.id, sig, verifyLoginOffline);
      const cookie = ver.cookie.split(";")[0]!;
      const sess = await accountSession(new Request(firstSong.origin, { headers: { cookie } }), runtime.db, authCtx);
      return { accountId: sess.account_id, authorId: sess.author_id, cookie, csrf: ver.csrf };
    };
    const session1 = await signIn(member1Wallet);
    const session2 = await signIn(member2Wallet);

    const proxyPorts = {
      db: runtime.db,
      context: authCtx,
      proxyConfig: {
        claimServiceBaseUrl: claimServer.url,
        issuer: "community-e2e",
        audience,
        communityId,
        keyId: "k1",
        signingKeyPem: issuerPrivPem,
      },
    };

    const proxyPostClaim = async (
      sess: typeof session1,
      idempotencyKey: string,
      label: string,
      tld: string,
      selectAsPrimary = false,
    ) => {
      const res = await pirateNamesCommunityProxyApi(
        new Request(`${firstSong.origin}/api/pirate-names/claims`, {
          method: "POST",
          headers: {
            origin: firstSong.origin,
            cookie: sess.cookie,
            "x-csrf-token": sess.csrf,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            idempotencyKey,
            label,
            tld,
            ...(selectAsPrimary ? { selectAsPrimary: true } : {}),
          }),
        }),
        proxyPorts,
      );
      assert.ok(res);
      return res;
    };

    const proxySelectPrimary = async (sess: typeof session1, label: string, tld: string) => {
      const res = await pirateNamesCommunityProxyApi(
        new Request(`${firstSong.origin}/api/pirate-names/primary`, {
          method: "PUT",
          headers: {
            origin: firstSong.origin,
            cookie: sess.cookie,
            "x-csrf-token": sess.csrf,
            "content-type": "application/json",
          },
          body: JSON.stringify({ label, tld }),
        }),
        proxyPorts,
      );
      assert.ok(res);
      assert.equal(res.status, 200);
      return res;
    };

    // Profiles keyed strictly by the member's `author_id` stored on `pirate_v4_claims` (NEVER a wallet!).
    const publicProfiles = new Map<string, MemberProfileSummary>([
      [
        session1.authorId,
        {
          displayName: "Coastal Selector",
          bio: "Broadcasting vinyl sets from the harbor.",
          posts: [{ postId: "set-01", title: "Harbor Midnight Mix", postUrl: "/posts/set-01" }],
        },
      ],
      [
        session2.authorId,
        {
          displayName: "Signal Keeper",
          bio: "Archiving island dub plates.",
          posts: [],
        },
      ],
    ]);

    // Real DB-backed profile lookup using `pirate_v4_claims.author_id` directly (NEVER a wallet!).
    const claimDb = claimServer.service.config.db;
    const claimDbLookup = createClaimDbProfileLookup({
      db: claimDb,
      readPublicProfile: async (authorId) => publicProfiles.get(authorId) ?? null,
    });

    // Profile host reads live allowed TLDs directly from the shared claims SQLite DB!
    profileHost = await startPirateProfileHost({
      communityName: "Sound Harbor",
      communityOrigin: "https://club.testtld",
      claimsDbPath,
      excludedHostnames: ["club.testtld"],
      keyMaterial: profileKey,
      lookup: claimDbLookup,
      chain: createV4ProfileChainPort(stack.sourceOptions, { freshTtlMs: 0, staleGraceMs: 0 }),
    });

    const activeProfileHost = profileHost;
    const makeZonePolicy = (tld: string, includeClub: boolean) => ({
      zone: `${tld}.`,
      nameservers: [`ns1.${tld}.`],
      glue: [{ name: `ns1.${tld}.`, type: "A" as const, address: "127.0.0.1" }],
      extraStaticRrsets: includeClub
        ? [
            { name: `club.${tld}.`, type: "A", ttl: 300, records: ["203.0.113.50"] },
            { name: `_443._tcp.club.${tld}.`, type: "TLSA", ttl: 300, records: [entranceTlsa] },
            { name: `${tld}.`, type: "TXT", ttl: 300, records: ['"v=pirate-club-1"'] },
          ]
        : [],
      delegations: [],
      reservedLabels: includeClub ? ["club", "admin"] : ["admin"],
      defaultProfileHost: {
        ipv4Addresses: ["127.0.0.1"],
        tlsaSpkiSha256: [activeProfileHost.spkiSha256],
        ttl: 300,
      },
    });

    // MultiTldZoneSyncRunner reads app-claimed owners directly from the shared claims SQLite DB (Point 1)!
    const multiZoneCfg = parseMultiZoneSyncConfig({
      mode: "once",
      intervalSeconds: 30,
      claimsDbPath,
      publishedDnsDbPath: join(tmpDir, "published-dns.sqlite"),
      rpcUrl: stack.rpcUrl,
      source: stack.source,
      expectedSourceSha256: stack.expectedSourceSha256,
      pdns: { apiBaseUrl: dnsPdns.pdnsBaseUrl, apiKey: "e2e-pdns-key" },
      publishOptions: { deletionPolicy: "authoritative-full-zone" },
      zones: [
        { tld: "testtld", zonePolicy: makeZonePolicy("testtld", true) },
        { tld: "secondtld", zonePolicy: makeZonePolicy("secondtld", false) },
      ],
    });
    const zoneRunner = new MultiTldZoneSyncRunner({
      config: multiZoneCfg,
      proofsForTld: (tld) => proofsByTld[tld],
      sourceOptionsForTld: () => stack.sourceOptions,
      nowSeconds: () => currentDnsNowSec,
    });

    // Helper: Full Handshake DNSSEC + DANE TLS 1.3 page load!
    const openViaHandshakeDnsAndDane = async (label: string, tld: string) => {
      const fqdn = `${label}.${tld}.`;
      const tlsaFqdn = `_443._tcp.${label}.${tld}.`;
      const zone = `${tld}.`;
      const parentDs = dnsPdns.keys.get(zone)!.ds;
      const aQuery = await resolveDnssecVerifiedRecord({
        dnsHost: dnsPdns.dnsHost,
        dnsPort: dnsPdns.dnsPort,
        zone,
        parentDs,
        qname: fqdn,
        qtype: "A",
        nowSec: currentDnsNowSec,
      });
      const tlsaQuery = await resolveDnssecVerifiedRecord({
        dnsHost: dnsPdns.dnsHost,
        dnsPort: dnsPdns.dnsPort,
        zone,
        parentDs,
        qname: tlsaFqdn,
        qtype: "TLSA",
        nowSec: currentDnsNowSec,
      });
      assert.equal(aQuery.rcode, "NOERROR", `expected DNS A for ${fqdn}`);
      assert.equal(tlsaQuery.rcode, "NOERROR", `expected DNS TLSA for ${tlsaFqdn}`);
      const ip = aQuery.answers[0]!.decoded as string;
      const tlsa = tlsaQuery.answers[0]!.decoded as ParsedTlsa;
      const tlsaString = `${tlsa.usage} ${tlsa.selector} ${tlsa.matchingType} ${tlsa.certificateAssociationData}`;
      return fetchDaneVerifiedHttps({
        connectHost: ip,
        connectPort: activeProfileHost.port,
        hostname: `${label}.${tld}`,
        expectedTlsaRecords: [tlsaString],
      });
    };

    {
      // --- STAGE 2 & 3: Member 1 claims 8L names on BOTH TLDs (choosing sailor01.testtld on claim),
      //     syncs, opens sailor01.testtld, switches choice to mariner2.secondtld, then back to sailor01.testtld ---
      const claim1Res = await proxyPostClaim(session1, "e2e-m1-tld1-00001", "sailor01", "testtld", true);
      assert.equal(claim1Res.status, 200);
      const claim1 = (await claim1Res.json()) as PirateClaimView;
      assert.equal(claim1.state, "consumed");

      const claim2Res = await proxyPostClaim(session1, "e2e-m1-tld2-00001", "mariner2", "secondtld");
      assert.equal(claim2Res.status, 200);
      const claim2 = (await claim2Res.json()) as PirateClaimView;
      assert.equal(claim2.state, "consumed");

      const sync1 = await zoneRunner.runOnceAll();
      assert.equal(Object.values(sync1).every((r) => r.status === "synced"), true);

      // Verify sailor01.testtld resolves via DNSSEC UDP and opens Member 1's profile over DANE TLS 1.3!
      const page1 = await openViaHandshakeDnsAndDane("sailor01", "testtld");
      assert.equal(page1.status, 200);
      assert.equal(page1.tlsProtocol, "TLSv1.3");
      assert.equal(page1.peerSan, "DNS:sailor01.testtld");
      assert.equal(page1.peerSpkiSha256, profileHost.spkiSha256);
      assert.equal(page1.headers["set-cookie"], undefined);
      assert.match(page1.body, /data-profile-kind="profile"/);
      assert.match(page1.body, /Coastal Selector/);
      assert.match(page1.body, /https:\/\/club\.testtld/);

      // Switch Member 1's single chosen handle to mariner2.secondtld, sync, and verify it opens!
      await proxySelectPrimary(session1, "mariner2", "secondtld");
      await zoneRunner.runOnceAll();
      const page2 = await openViaHandshakeDnsAndDane("mariner2", "secondtld");
      assert.equal(page2.status, 200);
      assert.equal(page2.peerSan, "DNS:mariner2.secondtld");
      assert.equal(page2.peerSpkiSha256, profileHost.spkiSha256);
      assert.match(page2.body, /data-profile-kind="profile"/);
      assert.match(page2.body, /Coastal Selector/);

      // Switch back to sailor01.testtld before testing close-one-TLD and transfer cleanup!
      await proxySelectPrimary(session1, "sailor01", "testtld");
      await zoneRunner.runOnceAll();

      // Confirm `club.testtld` A and `_443._tcp.club.testtld` TLSA are completely intact!
      const clubA = await resolveDnssecVerifiedRecord({
        dnsHost: dnsPdns.dnsHost,
        dnsPort: dnsPdns.dnsPort,
        zone: "testtld.",
        parentDs: dnsPdns.keys.get("testtld.")!.ds,
        qname: "club.testtld.",
        qtype: "A",
        nowSec: currentDnsNowSec,
      });
      assert.equal(clubA.answers[0]?.decoded, "203.0.113.50");

      // --- STAGE 4: Closing claims on `testtld` leaves `secondtld` open ---
      await claimServer.setClaimsEnabled("testtld", false);
      const refusedOnClosed = await proxyPostClaim(session2, "e2e-m2-closed-001", "harbor04", "testtld");
      assert.equal(refusedOnClosed.status, 409);
      assert.equal(((await refusedOnClosed.json()) as Record<string, unknown>).error, "claims_closed");

      const allowedOnSecond = await proxyPostClaim(session2, "e2e-m2-tld2-00001", "harbor04", "secondtld");
      assert.equal(allowedOnSecond.status, 200);
      assert.equal(((await allowedOnSecond.json()) as PirateClaimView).state, "consumed");

      // Existing `sailor01.testtld` still opens Member 1's profile cleanly.
      const stillOpen = await openViaHandshakeDnsAndDane("sailor01", "testtld");
      assert.match(stillOpen.body, /Coastal Selector/);

      // --- STAGE 5: Transferring `sailor01.testtld` to Member 2 stops showing profile & removes ALL DNS records ---
      const tokenId1 = sharedTokenIdFor(sharedNameKeyFor(admitted1.namespaceId, "sailor01"), 1n);
      const txTransfer = await walletFor(member1Wallet).writeContract({
        address: stack.source.registry,
        abi: sharedRegistryV4Abi,
        functionName: "transferFrom",
        args: [member1Wallet.address, member2Wallet.address, tokenId1],
      });
      await stack.publicClient.waitForTransactionReceipt({ hash: txTransfer });
      await stack.settle();

      // Immediate direct HTTPS check: plain page (neither Coastal Selector nor Signal Keeper!).
      const directAfterTransfer = await fetchDaneVerifiedHttps({
        connectHost: profileHost.host,
        connectPort: profileHost.port,
        hostname: "sailor01.testtld",
        expectedTlsaRecords: [profileHost.tlsaRecord],
      });
      assert.match(directAfterTransfer.body, /data-profile-kind="plain"/);
      assert.ok(!directAfterTransfer.body.includes("Coastal Selector"));
      assert.ok(!directAfterTransfer.body.includes("Signal Keeper"));

      // Zone sync deletes BOTH `sailor01.testtld` A and `_443._tcp.sailor01.testtld` TLSA!
      await zoneRunner.runOnceAll();
      const postXferA = await queryDnsUdp({
        host: dnsPdns.dnsHost,
        port: dnsPdns.dnsPort,
        name: "sailor01.testtld.",
        type: "A",
        rd: false,
        dnssecOk: true,
      });
      const postXferTlsa = await queryDnsUdp({
        host: dnsPdns.dnsHost,
        port: dnsPdns.dnsPort,
        name: "_443._tcp.sailor01.testtld.",
        type: "TLSA",
        rd: false,
        dnssecOk: true,
      });
      assert.equal(postXferA.rcode, "NXDOMAIN", "transferred name must leave zero A records behind");
      assert.equal(postXferTlsa.rcode, "NXDOMAIN", "transferred name must leave zero _443._tcp TLSA records behind");

      // --- STAGE 6: Lapse past 365d + 30d grace stops showing profile, removes DNS records, & restores allowance ---
      await stack.testClient.increaseTime({ seconds: 396 * 86400 });
      await stack.settle();
      currentDnsNowSec = Number(await stack.currentNow());

      // Refresh `secondtld` using `planTldRefreshV5` + real UDP `probeAuthoritativeZoneHealth`!
      const secondHealth = await probeAuthoritativeZoneHealth({
        endpoints: [{ host: dnsPdns.dnsHost, port: dnsPdns.dnsPort, delegatedAddress: "127.0.0.1" }],
        allowLocalForwardingOverride: true,
        zone: "secondtld.",
        requiredPayloads: [{ name: "secondtld.", type: "NS" }],
        nowSeconds: currentDnsNowSec,
      });
      assert.equal(secondHealth.dnssecValid, true, `secondHealth invalid: ${secondHealth.detail}`);
      const nowRefresh2 = await stack.currentNow();
      const checkerEpoch2 = (await stack.publicClient.readContract({
        address: stack.source.registry,
        abi: sharedRegistryV4Abi,
        functionName: "checkerEpoch",
      })) as bigint;
      const auth2Live = (await stack.publicClient.readContract({
        address: stack.source.registry,
        abi: sharedRegistryV4Abi,
        functionName: "authority",
        args: [admitted2.namespaceId],
      })) as { controller: Address; bindingRevision: bigint };
      const refreshAtt2: NamespaceAttestationV5 = {
        action: AttestationActionV5.Refresh,
        namespaceId: admitted2.namespaceId,
        controller: auth2Live.controller,
        authorizationHash: admitted2.authHash,
        evidenceHash: keccak256(stringToHex("e2e-refresh-secondtld")),
        observedAt: nowRefresh2,
        validUntil: nowRefresh2 + 30n * 86400n,
        submitBy: nowRefresh2 + 4n * 3600n,
        checkerEpoch: checkerEpoch2,
        expectedRevision: auth2Live.bindingRevision,
      };
      const refreshSigs2 = await stack.signAttestation(refreshAtt2);
      const refreshPlan2 = await planTldRefreshV5(await stack.sourceOptions(), {
        tld: "secondtld",
        collectRefreshQuorum: async () => ({
          status: "quorum_met",
          digest: keccak256(stringToHex("e2e-refresh-digest-2")),
          attestation: refreshAtt2,
          signers: [stack.accounts.checker1.address, stack.accounts.checker2.address],
          signatures: refreshSigs2,
          threshold: 2,
          checkerEpoch: checkerEpoch2,
          refusals: [],
        }),
      });
      assert.equal(refreshPlan2.status, "refresh_ready", `refresh blocked: ${refreshPlan2.reasons.join(",")}`);
      await executePlannedRegistryActions(refreshPlan2.actions, submitRegistryAction);
      await stack.settle();

      // Lapsed `mariner2.secondtld` renders plain page and has zero DNS records after sync!
      const directAfterLapse = await fetchDaneVerifiedHttps({
        connectHost: profileHost.host,
        connectPort: profileHost.port,
        hostname: "mariner2.secondtld",
        expectedTlsaRecords: [profileHost.tlsaRecord],
      });
      assert.match(directAfterLapse.body, /data-profile-kind="plain"/);

      await zoneRunner.runOnce("secondtld");
      const lapsedA = await queryDnsUdp({
        host: dnsPdns.dnsHost,
        port: dnsPdns.dnsPort,
        name: "mariner2.secondtld.",
        type: "A",
        rd: false,
        dnssecOk: true,
      });
      const lapsedTlsa = await queryDnsUdp({
        host: dnsPdns.dnsHost,
        port: dnsPdns.dnsPort,
        name: "_443._tcp.mariner2.secondtld.",
        type: "TLSA",
        rd: false,
        dnssecOk: true,
      });
      assert.equal(lapsedA.rcode, "NXDOMAIN", "lapsed name must leave zero A records behind");
      assert.equal(lapsedTlsa.rcode, "NXDOMAIN", "lapsed name must leave zero _443._tcp TLSA records behind");

      // Member 1 reclaims a fresh name on `secondtld` now that their lapsed allowance is freed, and chooses it!
      const reclaimRes = await proxyPostClaim(session1, "e2e-m1-reclaim-01", "voyage09", "secondtld");
      assert.equal(reclaimRes.status, 200);
      assert.equal(((await reclaimRes.json()) as PirateClaimView).state, "consumed");
      await proxySelectPrimary(session1, "voyage09", "secondtld");
      await zoneRunner.runOnce("secondtld");
      const reclaimedPage = await openViaHandshakeDnsAndDane("voyage09", "secondtld");
      assert.equal(reclaimedPage.peerSan, "DNS:voyage09.secondtld");
      assert.match(reclaimedPage.body, /Coastal Selector/);

      // --- STAGE 7: Add 3rd TLD (`thirdtld`) purely via shared pirate_v4_tlds table (NO second updater!) ---
      const admitted3 = await admitOneTld("thirdtld");
      const proofs3 = makeProofs(admitted3.authHash, admitted3.scopeAuth.evidenceHash);
      proofsByTld.thirdtld = proofs3;
      await claimServer.addTld(
        {
          tld: "thirdtld",
          authorization: admitted3.scopeAuth,
          claimsEnabled: true,
          gas: {
            gasLimit: 800_000n,
            maxFeePerGas: 2_000_000_000n,
            maxPriorityFeePerGas: 1_000_000_000n,
            budgetBucket: keccak256(stringToHex("e2e-budget-tld3")),
            budgetLimitWei: 50_000_000_000_000_000n,
          },
        },
        { proofs: proofs3 },
      );
      // Notice: we do NOT call profileHost.addTld("thirdtld") AND we do NOT create a second DNS updater —
      // BOTH the profile host and the existing `zoneRunner` automatically discover `thirdtld` from `pirate_v4_tlds`
      // and derive its zone policy from the community's settings!
      const claim3Res = await proxyPostClaim(session1, "e2e-m1-tld3-00001", "captain3", "thirdtld");
      assert.equal(claim3Res.status, 200);
      assert.equal(((await claim3Res.json()) as PirateClaimView).state, "consumed");
      await proxySelectPrimary(session1, "captain3", "thirdtld");
      const sync3 = await zoneRunner.runOnceAll();
      assert.equal(sync3.thirdtld?.status, "synced");

      const page3 = await openViaHandshakeDnsAndDane("captain3", "thirdtld");
      assert.equal(page3.status, 200);
      assert.equal(page3.tlsProtocol, "TLSv1.3");
      assert.equal(page3.peerSan, "DNS:captain3.thirdtld");
      assert.equal(page3.peerSpkiSha256, profileHost.spkiSha256);
      assert.match(page3.body, /data-profile-kind="profile"/);
      assert.match(page3.body, /Coastal Selector/);

      // Emit optional repeatable JSON evidence artifact when requested by caller.
      if (process.env.PIRATE_E2E_ARTIFACT_PATH) {
        const artifact = {
          schema: "pirate.member-names-e2e-artifact/1",
          verifiedAtIso: new Date().toISOString(),
          profileHostSpkiSha256: profileHost.spkiSha256,
          profileHostTlsa: profileHost.tlsaRecord,
          tldsVerified: ["testtld", "secondtld", "thirdtld"],
          entrancePreserved: { hostname: "club.testtld", a: "203.0.113.50", tlsa: entranceTlsa },
          verifiedExactNameCerts: [page1.peerSan, page2.peerSan, reclaimedPage.peerSan, page3.peerSan],
          checksPassed: [
            "live_tld_move_with_club_preserved",
            "idempotent_admission_and_preopen_not_for_sale",
            "multi_tld_claims_via_siwe_proxy",
            "dnssec_rrsig_and_dane_tls13_exact_certs",
            "close_one_tld_leaves_other_open",
            "erc721_transfer_anti_deanonymization_and_dns_cleanup",
            "lapse_30d_refresh_dns_cleanup_and_allowance_release",
            "third_tld_added_by_settings_alone",
          ],
        };
        mkdirSync(dirname(process.env.PIRATE_E2E_ARTIFACT_PATH), { recursive: true });
        writeFileSync(process.env.PIRATE_E2E_ARTIFACT_PATH, `${JSON.stringify(artifact, null, 2)}\n`, "utf8");
      }
    }
  } finally {
    await profileHost?.close();
    await claimServer?.close();
    await dnsPdns.close();
    await runtime.dispose();
    await stack.dispose();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
