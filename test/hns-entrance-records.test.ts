// Offline cryptographic and wire-protocol tests for Handshake entrance records:
//  - Leaf X.509 SAN validation and SPKI SHA-256 TLSA 3 1 1 derivation (1-2 pin overlap).
//  - Deterministic PowerDNS entrance reconciler preserving SOA/NS/unrelated records and DS pair.
//  - UDP + RFC 1035 2-byte-framed TCP DNSSEC/TLSA (52) wire client and authoritative AA/RA enforcement.
//  - Offline RFC 4034/4035 DS -> DNSKEY -> SOA/NS/A/TLSA verifier with positive and negative controls.
import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";
import dgram from "node:dgram";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer, type ServerResponse } from "node:http";
import { createServer as createTcpServer, type Server as TcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  createFileCustodyChallengeJournal,
  readHnsCustodyChallengeJournal,
} from "../deploy/linux/hns-entrance-join.ts";
import { deriveCustodyChallengeDnskey } from "../packages/community-names/hns-custody-verifier.ts";
import {
  buildRrsigSignedData,
  computeDnskeyTag,
  computeDsFromDnskey,
  dnskeyRdataBytes,
  formatDsString,
  type DnskeyRecord,
} from "../packages/community-names/hns-ds-lifecycle.ts";
import {
  buildEntranceTlsaRecords,
  createPowerDnsCustodyChallengePublisher,
  EntranceReconcileError,
  parseTlsaString,
  probeEntranceDnssecChain,
  publishCustodyChallengeToPowerDns,
  reconcileEntranceRecords,
  validateDaneEeSpkiSha256Tlsa,
  validateEntranceLeafCertificate,
  verifyEntranceDnssecChain,
} from "../packages/community-names/hns-entrance-records.ts";
import {
  DNS_TYPE_CODES,
  queryDnsTcp,
  queryDnsUdp,
  type ParsedTlsa,
} from "../packages/community-names/hns-regtest-dns.ts";
import {
  PowerDnsClient,
  probeAuthoritativeZoneHealth,
  type PowerDnsCryptokey,
} from "../packages/community-names/pirate-zone-publisher.ts";
import { encodeA, encodeAAAA, encodeName } from "../packages/community-names/v4-codec.ts";
import { sharedRegistryV4Build, sharedSourceSha256V4 } from "../packages/community-names/v4-source.ts";
import { parseZoneSyncConfig } from "../services/pirate-zone-sync-runner.ts";

// --- Dynamic P-256 DNSSEC & X.509 DER certificate helpers (zero static keys/certs) ---

function makeP256SigningPair(): { publicKey: KeyObject; signingKey: KeyObject } {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return { publicKey: pair.publicKey, signingKey: pair.privateKey };
}

function makeDnssecP256Key(): { dnskey: DnskeyRecord; keyTag: number; signingKey: KeyObject } {
  const { publicKey, signingKey } = makeP256SigningPair();
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const raw = Buffer.concat([Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
  const dnskey: DnskeyRecord = {
    flags: 257,
    protocol: 3,
    algorithm: 13,
    publicKeyBase64: raw.toString("base64"),
  };
  return { dnskey, keyTag: computeDnskeyTag(dnskey), signingKey };
}

function derLen(len: number): Buffer {
  if (len < 128) return Buffer.from([len]);
  if (len < 256) return Buffer.from([0x81, len]);
  return Buffer.from([0x82, (len >> 8) & 0xff, len & 0xff]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

function derSeq(...parts: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(parts));
}

function derSet(...parts: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(parts));
}

function derInt(bytes: Buffer): Buffer {
  const normalized = bytes[0]! >= 0x80 ? Buffer.concat([Buffer.from([0x00]), bytes]) : bytes;
  return derTag(0x02, normalized);
}

function derBitString(bytes: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), bytes]));
}

function derOctetString(bytes: Buffer): Buffer {
  return derTag(0x04, bytes);
}

function derOid(bytes: readonly number[]): Buffer {
  return derTag(0x06, Buffer.from(bytes));
}

function derUtcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, "0");
  const yy = String(date.getUTCFullYear() % 100).padStart(2, "0");
  const str =
    yy +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    "Z";
  return derTag(0x17, Buffer.from(str, "ascii"));
}

function derContext(num: number, content: Buffer, constructed = true): Buffer {
  return derTag((constructed ? 0xa0 : 0x80) | num, content);
}

/** Build a real self-signed P-256 X.509 v3 certificate in DER format at runtime. */
function makeLeafX509Der(options: {
  commonName: string;
  dnsSans: readonly string[];
  isCa?: boolean;
  notBeforeMs?: number;
  notAfterMs?: number;
}): { der: Buffer; spkiSha256: string } {
  const { publicKey, signingKey } = makeP256SigningPair();
  const spkiDer = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  const spkiSha256 = createHash("sha256").update(spkiDer).digest("hex");

  const sigAlg = derSeq(derOid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
  const name = derSeq(derSet(derSeq(derOid([0x55, 0x04, 0x03]), derTag(0x0c, Buffer.from(options.commonName, "utf8")))));
  const now = Date.now();
  const validity = derSeq(
    derUtcTime(new Date(options.notBeforeMs ?? now - 3_600_000)),
    derUtcTime(new Date(options.notAfterMs ?? now + 86_400_000 * 30)),
  );

  const bcValue = options.isCa ? derSeq(Buffer.from([0x01, 0x01, 0xff])) : derSeq();
  const extensions: Buffer[] = [
    derSeq(derOid([0x55, 0x1d, 0x13]), Buffer.from([0x01, 0x01, 0xff]), derOctetString(bcValue)),
  ];
  if (options.dnsSans.length > 0) {
    const sanList = options.dnsSans.map((nameItem) => derContext(2, Buffer.from(nameItem, "ascii"), false));
    extensions.push(derSeq(derOid([0x55, 0x1d, 0x11]), derOctetString(derSeq(...sanList))));
  }

  const serial = randomBytes(8);
  serial[0] = (serial[0]! & 0x7f) | 0x01;
  const tbs = derSeq(
    derContext(0, derInt(Buffer.from([0x02])), true),
    derInt(serial),
    sigAlg,
    name,
    validity,
    name,
    spkiDer,
    derContext(3, derSeq(...extensions), true),
  );
  const sig = cryptoSign("sha256", tbs, signingKey);
  const der = derSeq(tbs, sigAlg, derBitString(sig));
  return { der, spkiSha256 };
}

function makePdnsClient(apiBaseUrl: string, authValue: string): PowerDnsClient {
  return new PowerDnsClient({ apiBaseUrl, apiKey: authValue });
}

// --- Loopback PowerDNS API stub ---

interface StubZoneState {
  name: string;
  serial: number;
  dnssec: boolean;
  rrsets: Array<{ name: string; type: string; ttl: number; records: Array<{ content: string; disabled: boolean }> }>;
  cryptokeys: PowerDnsCryptokey[];
}

type StubGetZoneHook = (
  zoneName: string,
  zone: StubZoneState | undefined,
  getCallNumber: number,
) => { status: number; body?: unknown } | undefined;

/** Runs before each routed reply, and as "PATCH applied" once a PATCH has taken effect but is
 * still unanswered. Returning true leaves the response to the hook. */
type StubRequestHook = (route: string, res: ServerResponse) => boolean | Promise<boolean>;

async function startPowerDnsStub(authHeaderValue: string) {
  const zones = new Map<string, StubZoneState>();
  let rectifyCalls = 0;
  let patchCalls = 0;
  let getZoneCalls = 0;
  let mutateKeyOnPatch = false;
  let getZoneHook: StubGetZoneHook | undefined;
  let requestHook: StubRequestHook | undefined;

  const server: HttpServer = createHttpServer(async (req, res) => {
    if (req.headers["x-api-key"] !== authHeaderValue) {
      res.writeHead(401).end("unauthorized");
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const url = req.url ?? "/";

    const zoneMatch = /^\/api\/v1\/servers\/localhost\/zones\/([^/]+)(\/(cryptokeys|rectify))?$/.exec(url);
    const isConfig = url === "/api/v1/servers/localhost/config";
    if (await requestHook?.(`${req.method} ${isConfig ? "config" : (zoneMatch?.[3] ?? "zone")}`, res)) return;
    if (isConfig) {
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify([{ type: "ConfigSetting", name: "direct-dnskey", value: "yes" }]));
      return;
    }
    if (!zoneMatch) {
      res.writeHead(404).end("not found");
      return;
    }
    const zoneName = decodeURIComponent(zoneMatch[1]!);
    const sub = zoneMatch[3];
    const zone = zones.get(zoneName);
    if (!sub && req.method === "GET") {
      getZoneCalls += 1;
      const override = getZoneHook?.(zoneName, zone, getZoneCalls);
      if (override) {
        if (override.status === 404) {
          res.writeHead(404).end("zone not found");
        } else {
          res.writeHead(override.status, { "content-type": "application/json" }).end(JSON.stringify(override.body));
        }
        return;
      }
      if (!zone) {
        res.writeHead(404).end("zone not found");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(zone));
      return;
    }
    if (!zone) {
      res.writeHead(404).end("zone not found");
      return;
    }
    if (sub === "cryptokeys" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(zone.cryptokeys));
      return;
    }
    if (sub === "rectify" && req.method === "PUT") {
      rectifyCalls += 1;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ result: "Rectified" }));
      return;
    }
    if (!sub && req.method === "PATCH") {
      patchCalls += 1;
      const patch = JSON.parse(bodyText) as {
        rrsets: Array<{
          name: string;
          type: string;
          ttl?: number;
          changetype: "REPLACE" | "DELETE";
          records: Array<{ content: string; disabled: boolean }>;
        }>;
      };
      for (const change of patch.rrsets) {
        zone.rrsets = zone.rrsets.filter((r) => !(r.name === change.name && r.type === change.type));
        if (change.changetype === "REPLACE") {
          zone.rrsets.push({ name: change.name, type: change.type, ttl: change.ttl ?? 300, records: change.records });
        }
      }
      zone.serial += 1;
      const soaRr = zone.rrsets.find((r) => r.name === zone.name && r.type === "SOA");
      if (soaRr && soaRr.records[0]) {
        const parts = soaRr.records[0].content.trim().split(/\s+/);
        if (parts.length === 7) {
          parts[2] = String(zone.serial);
          soaRr.records[0] = { ...soaRr.records[0], content: parts.join(" ") };
        }
      }
      if (mutateKeyOnPatch) {
        const rotated = makeDnssecP256Key();
        const ds2 = computeDsFromDnskey(zone.name, rotated.dnskey, 2);
        const ds4 = computeDsFromDnskey(zone.name, rotated.dnskey, 4);
        zone.cryptokeys = [
          {
            id: 2,
            keytype: "csk",
            active: true,
            published: true,
            flags: 257,
            algorithm: "ECDSAP256SHA256",
            bits: 256,
            dnskey: `${rotated.dnskey.flags} ${rotated.dnskey.protocol} ${rotated.dnskey.algorithm} ${rotated.dnskey.publicKeyBase64}`,
            ds: [formatDsString(ds2), formatDsString(ds4)],
          },
        ];
      }
      if (await requestHook?.("PATCH applied", res)) return;
      res.writeHead(204).end();
      return;
    }
    res.writeHead(405).end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    zones,
    rectifyCalls: () => rectifyCalls,
    patchCalls: () => patchCalls,
    resetGetZoneCalls: () => {
      getZoneCalls = 0;
    },
    setGetZoneHook: (hook: StubGetZoneHook | undefined) => {
      getZoneHook = hook;
    },
    setRequestHook: (hook: StubRequestHook | undefined) => {
      requestHook = hook;
    },
    setMutateKeyOnPatch: (val: boolean) => {
      mutateKeyOnPatch = val;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      }),
  };
}

function seedSignedZone(zoneName: string): { zone: StubZoneState; key: ReturnType<typeof makeDnssecP256Key> } {
  const key = makeDnssecP256Key();
  const ds2 = computeDsFromDnskey(zoneName, key.dnskey, 2);
  const ds4 = computeDsFromDnskey(zoneName, key.dnskey, 4);
  const zone: StubZoneState = {
    name: zoneName,
    serial: 10,
    dnssec: true,
    rrsets: [
      {
        name: zoneName,
        type: "SOA",
        ttl: 3600,
        records: [{ content: `ns1.${zoneName} hostmaster.${zoneName} 10 10800 3600 604800 3600`, disabled: false }],
      },
      {
        name: zoneName,
        type: "NS",
        ttl: 3600,
        records: [{ content: `ns1.${zoneName}`, disabled: false }],
      },
      {
        name: `unrelated.${zoneName}`,
        type: "TXT",
        ttl: 300,
        records: [{ content: '"keep-untouched"', disabled: false }],
      },
    ],
    cryptokeys: [
      {
        id: 1,
        keytype: "csk",
        active: true,
        published: true,
        flags: 257,
        algorithm: "ECDSAP256SHA256",
        bits: 256,
        dnskey: `${key.dnskey.flags} ${key.dnskey.protocol} ${key.dnskey.algorithm} ${key.dnskey.publicKeyBase64}`,
        ds: [formatDsString(ds2), formatDsString(ds4)],
      },
    ],
  };
  return { zone, key };
}

// --- Loopback signed UDP + TCP DNS wire server ---

function encodeSoaRdata(mname: string, rname: string, serial: number): Uint8Array {
  const m = encodeName(mname);
  const r = encodeName(rname);
  const timers = new Uint8Array(20);
  const view = new DataView(timers.buffer);
  view.setUint32(0, serial);
  view.setUint32(4, 10800);
  view.setUint32(8, 3600);
  view.setUint32(12, 604800);
  view.setUint32(16, 3600);
  return new Uint8Array(Buffer.concat([m, r, timers]));
}

function encodeTlsaRdata(usage: number, selector: number, matchingType: number, hexDigest: string): Uint8Array {
  const digest = Buffer.from(hexDigest, "hex");
  return new Uint8Array(Buffer.concat([Buffer.from([usage, selector, matchingType]), digest]));
}

function signRrset(options: {
  ownerName: string;
  rrtype: number;
  ttl: number;
  rdatas: readonly Uint8Array[];
  zone: string;
  keyTag: number;
  signingKey: KeyObject;
  inception: number;
  expiration: number;
  tamper?: boolean;
}): Uint8Array {
  const labels = options.ownerName.toLowerCase().replace(/\.$/, "").split(".").length;
  const rrsigMeta = {
    typeCovered: options.rrtype,
    algorithm: 13,
    labels,
    originalTtl: options.ttl,
    expiration: options.expiration,
    inception: options.inception,
    keyTag: options.keyTag,
    signerName: options.zone,
  };
  const signedData = buildRrsigSignedData({
    ownerName: options.ownerName,
    rrtype: options.rrtype,
    rrsetCanonicalRdatas: options.rdatas,
    rrsig: rrsigMeta,
  });
  const sig = Buffer.from(
    cryptoSign("sha256", signedData, { key: options.signingKey, dsaEncoding: "ieee-p1363" }),
  );
  if (options.tamper) {
    sig[0] = sig[0]! ^ 0xff;
  }
  const fixed = new Uint8Array(18);
  const view = new DataView(fixed.buffer);
  view.setUint16(0, rrsigMeta.typeCovered);
  fixed[2] = rrsigMeta.algorithm;
  fixed[3] = rrsigMeta.labels;
  view.setUint32(4, rrsigMeta.originalTtl);
  view.setUint32(8, rrsigMeta.expiration);
  view.setUint32(12, rrsigMeta.inception);
  view.setUint16(16, rrsigMeta.keyTag);
  const signerWire = encodeName(options.zone);
  return new Uint8Array(Buffer.concat([fixed, signerWire, sig]));
}

function encodeWireRr(name: string, type: number, ttl: number, rdata: Uint8Array): Buffer {
  const ownerWire = Buffer.from(encodeName(name));
  const hdr = Buffer.alloc(10);
  hdr.writeUInt16BE(type, 0);
  hdr.writeUInt16BE(1, 2);
  hdr.writeUInt32BE(ttl, 4);
  hdr.writeUInt16BE(rdata.length, 8);
  return Buffer.concat([ownerWire, hdr, Buffer.from(rdata)]);
}

function parseQueryPacket(buf: Buffer): { id: number; rd: boolean; qname: string; qtype: number; questionBytes: Buffer } {
  const id = buf.readUInt16BE(0);
  const flags = buf.readUInt16BE(2);
  const rd = Boolean(flags & 0x0100);
  let offset = 12;
  const labels: string[] = [];
  while (offset < buf.length) {
    const len = buf[offset]!;
    offset += 1;
    if (len === 0) break;
    labels.push(buf.subarray(offset, offset + len).toString("ascii"));
    offset += len;
  }
  const qtype = buf.readUInt16BE(offset);
  const questionEnd = offset + 4;
  return {
    id,
    rd,
    qname: `${labels.join(".").toLowerCase()}.`,
    qtype,
    questionBytes: buf.subarray(12, questionEnd),
  };
}

interface WireServerFaults {
  stall?: { open: Set<import("node:net").Socket>; udpPorts: Set<number> };
  aa?: boolean;
  ra?: boolean;
  tamperRrsigType?: number;
  expireRrsigType?: number;
  overrideTlsaOwner?: string;
}

async function startSignedWireServer(options: {
  zone: string;
  key: ReturnType<typeof makeDnssecP256Key>;
  nowSeconds: number;
  rrsets: Map<string, { name: string; type: number; ttl: number; rdatas: Uint8Array[] }>;
  faults?: WireServerFaults;
  ipv6?: boolean;
  aaaaDenial?: { owner: string; nsec?: Uint8Array };
}) {
  const host = options.ipv6 ? "::1" : "127.0.0.1";
  const faults: WireServerFaults = { ...(options.faults ?? {}) };
  const queried: Array<{ name: string; type: number }> = [];

  const buildReply = (queryBuf: Buffer): Buffer => {
    const q = parseQueryPacket(queryBuf);
    queried.push({ name: q.qname, type: q.qtype });
    const key = `${q.qname}|${q.qtype}`;
    const entry = options.rrsets.get(key);
    const aa = faults.aa ?? true;
    const ra = faults.ra ?? false;
    const header = Buffer.alloc(12);
    header.writeUInt16BE(q.id, 0);
    const ownerExists = Array.from(options.rrsets.values()).some((r) => r.name === q.qname);
    const rcode = entry || ownerExists ? 0 : 3;
    const respFlags = 0x8000 | (aa ? 0x0400 : 0) | (q.rd ? 0x0100 : 0) | (ra ? 0x0080 : 0) | rcode;
    header.writeUInt16BE(respFlags, 2);
    header.writeUInt16BE(1, 4);
    if (!entry) {
      const denial = options.aaaaDenial;
      if (q.qtype === DNS_TYPE_CODES.AAAA && denial?.owner === q.qname && denial.nsec) {
        const sig = signRrset({
          ownerName: q.qname, rrtype: 47, ttl: 300, rdatas: [denial.nsec], zone: options.zone,
          keyTag: options.key.keyTag, signingKey: options.key.signingKey,
          inception: options.nowSeconds - 7200, expiration: options.nowSeconds + 86400,
          tamper: faults.tamperRrsigType === 47,
        });
        header.writeUInt16BE(2, 8);
        return Buffer.concat([header, q.questionBytes, encodeWireRr(q.qname, 47, 300, denial.nsec),
          encodeWireRr(q.qname, DNS_TYPE_CODES.RRSIG, 300, sig)]);
      }
      header.writeUInt16BE(0, 6);
      return Buffer.concat([header, q.questionBytes]);
    }

    const answerOwner =
      q.qtype === DNS_TYPE_CODES.TLSA && faults.overrideTlsaOwner ? faults.overrideTlsaOwner : entry.name;
    const expired = faults.expireRrsigType === q.qtype;
    const rrsigRdata = signRrset({
      ownerName: answerOwner,
      rrtype: entry.type,
      ttl: entry.ttl,
      rdatas: entry.rdatas,
      zone: options.zone,
      keyTag: options.key.keyTag,
      signingKey: options.key.signingKey,
      inception: options.nowSeconds - 7200,
      expiration: expired ? options.nowSeconds - 60 : options.nowSeconds + 86_400 * 7,
      tamper: faults.tamperRrsigType === q.qtype,
    });

    const answerParts = [
      ...entry.rdatas.map((rd) => encodeWireRr(answerOwner, entry.type, entry.ttl, rd)),
      encodeWireRr(answerOwner, DNS_TYPE_CODES.RRSIG, entry.ttl, rrsigRdata),
    ];
    header.writeUInt16BE(answerParts.length, 6);
    return Buffer.concat([header, q.questionBytes, ...answerParts]);
  };

  let tcpServer!: TcpServer;
  let udpSocket!: dgram.Socket;
  let port = 0;

  for (let attempt = 0; attempt < 5; attempt++) {
    tcpServer = createTcpServer((socket) => {
      if (faults.stall) {
        const { open } = faults.stall;
        open.add(socket);
        socket.on("close", () => open.delete(socket));
        socket.resume();
        return;
      }
      let buf: Buffer = Buffer.alloc(0);
      socket.on("data", (chunk: Buffer) => {
        buf = buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const msgLen = buf.readUInt16BE(0);
          if (buf.length < 2 + msgLen) break;
          const query = buf.subarray(2, 2 + msgLen);
          buf = buf.subarray(2 + msgLen);
          const reply = buildReply(query);
          const framed = Buffer.alloc(2 + reply.length);
          framed.writeUInt16BE(reply.length, 0);
          reply.copy(framed, 2);
          socket.write(framed);
        }
      });
    });

    await new Promise<void>((resolve) => tcpServer.listen(0, host, () => resolve()));
    const addr = tcpServer.address();
    assert.ok(addr && typeof addr !== "string");
    port = addr.port;

    udpSocket = dgram.createSocket(options.ipv6 ? "udp6" : "udp4");
    const bound = await new Promise<boolean>((resolve) => {
      udpSocket.once("error", () => resolve(false));
      udpSocket.bind(port, host, () => resolve(true));
    });
    if (bound) {
      udpSocket.on("message", (msg, rinfo) => {
        if (faults.stall) {
          faults.stall.udpPorts.add(rinfo.port);
          return;
        }
        const reply = buildReply(msg);
        udpSocket.send(reply, rinfo.port, rinfo.address);
      });
      break;
    }
    udpSocket.close();
    await new Promise<void>((resolve) => tcpServer.close(() => resolve()));
  }

  return {
    host,
    port,
    faults,
    queried,
    clearQueried: () => {
      queried.length = 0;
    },
    close: async () => {
      await new Promise<void>((resolve) => udpSocket.close(() => resolve()));
      await new Promise<void>((resolve, reject) => tcpServer.close((err) => (err ? reject(err) : resolve())));
    },
  };
}

// --- Tests ---

test("Leaf X.509 SAN validation and TLSA 3 1 1 pin derivation (single, dual overlap, and negative controls)", () => {
  const leafA = makeLeafX509Der({ commonName: "portal.example", dnsSans: ["portal.example"] });
  const leafB = makeLeafX509Der({ commonName: "portal.example", dnsSans: ["portal.example"] });

  const single = buildEntranceTlsaRecords({ expectedHostname: "portal.example", certs: [leafA.der] });
  assert.equal(single.owner, "_443._tcp.portal.example.");
  assert.equal(single.records.length, 1);
  assert.equal(single.records[0]!.usage, 3);
  assert.equal(single.records[0]!.selector, 1);
  assert.equal(single.records[0]!.matchingType, 1);
  assert.equal(single.records[0]!.certificateAssociationData, leafA.spkiSha256);

  const dual = buildEntranceTlsaRecords({ expectedHostname: "portal.example", certs: [leafA.der, leafB.der] });
  assert.equal(dual.records.length, 2);
  assert.deepEqual(
    dual.records.map((r) => r.certificateAssociationData),
    [leafA.spkiSha256, leafB.spkiSha256].sort(),
  );

  // SAN mismatch and wildcard SAN must be rejected.
  const wrongSan = makeLeafX509Der({ commonName: "other.example", dnsSans: ["other.example"] });
  assert.throws(
    () => validateEntranceLeafCertificate({ cert: wrongSan.der, expectedHostname: "portal.example" }),
    /leaf_cert_san_mismatch/,
  );

  const wildcardSan = makeLeafX509Der({ commonName: "*.example", dnsSans: ["*.example"] });
  assert.throws(
    () => validateEntranceLeafCertificate({ cert: wildcardSan.der, expectedHostname: "portal.example" }),
    /leaf_cert_san_mismatch/,
  );

  // CA certificate must be rejected.
  const caCert = makeLeafX509Der({ commonName: "portal.example", dnsSans: ["portal.example"], isCa: true });
  assert.throws(
    () => validateEntranceLeafCertificate({ cert: caCert.der, expectedHostname: "portal.example" }),
    /leaf_cert_is_ca/,
  );

  // Pin count outside 1..2 must be rejected.
  const leafC = makeLeafX509Der({ commonName: "portal.example", dnsSans: ["portal.example"] });
  assert.throws(
    () => buildEntranceTlsaRecords({ expectedHostname: "portal.example", certs: [] }),
    /invalid_tlsa_pin_count/,
  );
  assert.throws(
    () => buildEntranceTlsaRecords({ expectedHostname: "portal.example", certs: [leafA.der, leafB.der, leafC.der] }),
    /invalid_tlsa_pin_count/,
  );

  // Wrong TLSA parameters (3 0 1 full cert selector, 2 1 1 wrong usage, 3 1 2 wrong matching type) rejected.
  assert.throws(() => validateDaneEeSpkiSha256Tlsa(parseTlsaString(`3 0 1 ${leafA.spkiSha256}`)), /invalid_tlsa_selector/);
  assert.throws(() => validateDaneEeSpkiSha256Tlsa(parseTlsaString(`2 1 1 ${leafA.spkiSha256}`)), /invalid_tlsa_usage/);
  assert.throws(
    () => validateDaneEeSpkiSha256Tlsa(parseTlsaString(`3 1 2 ${leafA.spkiSha256}`)),
    /invalid_tlsa_matching_type/,
  );
});

test("Deterministic entrance reconciler preserves SOA/NS/unrelated records and DS pair, and rejects collisions", async () => {
  const stub = await startPowerDnsStub("stub-pdns-auth");
  const pdns = makePdnsClient(stub.baseUrl, "stub-pdns-auth");
  try {
    const leaf1 = makeLeafX509Der({ commonName: "portal.example", dnsSans: ["portal.example"] });
    const leaf2 = makeLeafX509Der({ commonName: "portal.example", dnsSans: ["portal.example"] });

    // Missing zone must fail closed (requireExistingZone).
    await assert.rejects(
      () =>
        reconcileEntranceRecords(pdns, {
          hostname: "portal.example",
          ipv4Addresses: ["203.0.113.10"],
          ipv6Addresses: [],
          certs: [leaf1.der],
        }),
      /existing_zone_required/,
    );

    // Seed signed zone.
    const seeded = seedSignedZone("example.");
    stub.zones.set("example.", seeded.zone);
    const initialDs = [
      formatDsString(computeDsFromDnskey("example.", seeded.key.dnskey, 2)),
      formatDsString(computeDsFromDnskey("example.", seeded.key.dnskey, 4)),
    ].sort();

    // Single-pin publish.
    const r1 = await reconcileEntranceRecords(pdns, {
      hostname: "portal.example",
      ipv4Addresses: ["203.0.113.10"],
      ipv6Addresses: [],
      certs: [leaf1.der],
      ttl: 300,
    });
    assert.equal(r1.action, "patched");
    assert.equal(r1.changedRrsetCount, 2);
    assert.equal(r1.preservedRrsetCount, 3);
    assert.deepEqual(r1.dsRecords.map(formatDsString).sort(), initialDs);

    // Verify SOA, NS, and unrelated TXT were preserved verbatim.
    const after1 = stub.zones.get("example.")!;
    assert.ok(after1.rrsets.some((r) => r.name === "example." && r.type === "SOA"));
    assert.ok(after1.rrsets.some((r) => r.name === "example." && r.type === "NS"));
    assert.ok(after1.rrsets.some((r) => r.name === "unrelated.example." && r.type === "TXT"));

    // Idempotent repeat -> unchanged.
    const r2 = await reconcileEntranceRecords(pdns, {
      hostname: "portal.example",
      ipv4Addresses: ["203.0.113.10"],
      ipv6Addresses: [],
      certs: [leaf1.der],
      ttl: 300,
    });
    assert.equal(r2.action, "unchanged");
    assert.equal(r2.changedRrsetCount, 0);

    // Dual-pin rotation overlap.
    const r3 = await reconcileEntranceRecords(pdns, {
      hostname: "portal.example",
      ipv4Addresses: ["203.0.113.10"],
      ipv6Addresses: [],
      certs: [leaf1.der, leaf2.der],
      ttl: 300,
    });
    assert.equal(r3.action, "patched");
    assert.equal(r3.changedRrsetCount, 1);
    assert.deepEqual(r3.dsRecords.map(formatDsString).sort(), initialDs);

    // CNAME collision at entrance hostname must be rejected.
    const cnameZone = seedSignedZone("cnamezone.");
    cnameZone.zone.rrsets.push({
      name: "portal.cnamezone.",
      type: "CNAME",
      ttl: 300,
      records: [{ content: "elsewhere.example.", disabled: false }],
    });
    stub.zones.set("cnamezone.", cnameZone.zone);
    const leafCname = makeLeafX509Der({ commonName: "portal.cnamezone", dnsSans: ["portal.cnamezone"] });
    await assert.rejects(
      () =>
        reconcileEntranceRecords(pdns, {
          hostname: "portal.cnamezone",
          ipv4Addresses: ["203.0.113.11"],
          ipv6Addresses: [],
          certs: [leafCname.der],
        }),
      /entrance_cname_collision/,
    );

    // Wildcard collision must be rejected.
    const wildZone = seedSignedZone("wildzone.");
    wildZone.zone.rrsets.push({
      name: "*.wildzone.",
      type: "A",
      ttl: 300,
      records: [{ content: "203.0.113.99", disabled: false }],
    });
    stub.zones.set("wildzone.", wildZone.zone);
    const leafWild = makeLeafX509Der({ commonName: "portal.wildzone", dnsSans: ["portal.wildzone"] });
    await assert.rejects(
      () =>
        reconcileEntranceRecords(pdns, {
          hostname: "portal.wildzone",
          ipv4Addresses: ["203.0.113.12"],
          ipv6Addresses: [],
          certs: [leafWild.der],
        }),
      /entrance_wildcard_collision/,
    );

    // Delegation collision must be rejected.
    const delZone = seedSignedZone("delzone.");
    delZone.zone.rrsets.push({
      name: "portal.delzone.",
      type: "NS",
      ttl: 300,
      records: [{ content: "ns1.other.", disabled: false }],
    });
    stub.zones.set("delzone.", delZone.zone);
    const leafDel = makeLeafX509Der({ commonName: "portal.delzone", dnsSans: ["portal.delzone"] });
    await assert.rejects(
      () =>
        reconcileEntranceRecords(pdns, {
          hostname: "portal.delzone",
          ipv4Addresses: ["203.0.113.13"],
          ipv6Addresses: [],
          certs: [leafDel.der],
        }),
      /entrance_delegation_collision/,
    );

    // SHA-384 DS mismatch in PowerDNS cryptokeys (with valid SHA-256 DS) must be rejected.
    const badSha384Zone = seedSignedZone("bad384.");
    const otherKey = makeDnssecP256Key();
    const goodDs2 = computeDsFromDnskey("bad384.", badSha384Zone.key.dnskey, 2);
    const wrongDs4 = computeDsFromDnskey("bad384.", otherKey.dnskey, 4);
    badSha384Zone.zone.cryptokeys[0]!.ds = [formatDsString(goodDs2), formatDsString(wrongDs4)];
    stub.zones.set("bad384.", badSha384Zone.zone);
    const leafBad384 = makeLeafX509Der({ commonName: "portal.bad384", dnsSans: ["portal.bad384"] });
    await assert.rejects(
      () =>
        reconcileEntranceRecords(pdns, {
          hostname: "portal.bad384",
          ipv4Addresses: ["203.0.113.14"],
          ipv6Addresses: [],
          certs: [leafBad384.der],
        }),
      /pdns_ds_mismatch/,
    );

    // DS mutation during reconcile must fail closed.
    stub.setMutateKeyOnPatch(true);
    await assert.rejects(
      () =>
        reconcileEntranceRecords(pdns, {
          hostname: "portal.example",
          ipv4Addresses: ["203.0.113.10"],
          ipv6Addresses: [],
          certs: [leaf2.der],
        }),
      /key_rotation_invariant_violated/,
    );
  } finally {
    await stub.close();
  }
});

test("UDP + TCP TLSA (52) wire queries, authoritative AA/RA enforcement, and offline RFC 4034/4035 chain verifier", async () => {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const zone = "example.";
  const hostname = "portal.example";
  const fqdn = "portal.example.";
  const tlsaOwner = "_443._tcp.portal.example.";
  const key = makeDnssecP256Key();
  const wrongKey = makeDnssecP256Key();
  const parentDs = [
    computeDsFromDnskey(zone, key.dnskey, 2),
    computeDsFromDnskey(zone, key.dnskey, 4),
  ];
  const wrongParentDs = [
    computeDsFromDnskey(zone, wrongKey.dnskey, 2),
    computeDsFromDnskey(zone, wrongKey.dnskey, 4),
  ];

  const leaf1 = makeLeafX509Der({ commonName: hostname, dnsSans: [hostname] });
  const leaf2 = makeLeafX509Der({ commonName: hostname, dnsSans: [hostname] });

  const rrsets = new Map<string, { name: string; type: number; ttl: number; rdatas: Uint8Array[] }>([
    [`${zone}|${DNS_TYPE_CODES.DNSKEY}`, { name: zone, type: DNS_TYPE_CODES.DNSKEY, ttl: 3600, rdatas: [dnskeyRdataBytes(key.dnskey)] }],
    [`${zone}|${DNS_TYPE_CODES.SOA}`, { name: zone, type: DNS_TYPE_CODES.SOA, ttl: 3600, rdatas: [encodeSoaRdata("ns1.example.", "hostmaster.example.", 42)] }],
    [`${zone}|${DNS_TYPE_CODES.NS}`, { name: zone, type: DNS_TYPE_CODES.NS, ttl: 3600, rdatas: [encodeName("ns1.example.")] }],
    [`${fqdn}|${DNS_TYPE_CODES.A}`, { name: fqdn, type: DNS_TYPE_CODES.A, ttl: 300, rdatas: [encodeA("203.0.113.44")] }],
    [`${tlsaOwner}|${DNS_TYPE_CODES.TLSA}`, { name: tlsaOwner, type: DNS_TYPE_CODES.TLSA, ttl: 300, rdatas: [encodeTlsaRdata(3, 1, 1, leaf1.spkiSha256)] }],
  ]);

  const srv = await startSignedWireServer({ zone, key, nowSeconds, rrsets });
  try {
    // Direct UDP and TCP TLSA (52) wire decode.
    for (const queryFn of [queryDnsUdp, queryDnsTcp]) {
      const res = await queryFn({ host: srv.host, port: srv.port, name: tlsaOwner, type: "TLSA", rd: false, dnssecOk: true });
      assert.equal(res.rcode, "NOERROR");
      assert.equal(res.aa, true);
      assert.equal(res.ra, false);
      const tlsa = res.answers.find((a) => a.type === DNS_TYPE_CODES.TLSA)?.decoded as ParsedTlsa | undefined;
      assert.ok(tlsa);
      assert.equal(tlsa.usage, 3);
      assert.equal(tlsa.selector, 1);
      assert.equal(tlsa.matchingType, 1);
      assert.equal(tlsa.certificateAssociationData, leaf1.spkiSha256);
    }

    // probeAuthoritativeZoneHealth over both UDP and TCP with TLSA payload.
    const health = await probeAuthoritativeZoneHealth({
      host: srv.host,
      port: srv.port,
      zone,
      transports: ["udp", "tcp"],
      requiredPayloads: [
        { name: fqdn, type: "A" },
        { name: tlsaOwner, type: "TLSA" },
      ],
      nowSeconds,
    });
    assert.equal(health.dnssecValid, true);
    assert.deepEqual(health.probedAddresses, ["127.0.0.1"]);

    // Full DS -> DNSKEY -> SOA/NS/A/TLSA verification over UDP and TCP (single pin).
    for (const transport of ["udp", "tcp"] as const) {
      const verified = await probeEntranceDnssecChain({
        host: srv.host,
        port: srv.port,
        transport,
        hostname,
        parentDs,
        expectedSpkiSha256: [leaf1.spkiSha256],
        expectedIpv4: ["203.0.113.44"],
        expectedIpv6: [],
        nowSeconds,
      });
      assert.equal(verified.valid, true, `expected valid chain over ${transport}, got ${verified.errors.join(",")}`);
      assert.equal(verified.matchedDsCount, 2);
      assert.ok(verified.minRrsigExpiration !== null && verified.minRrsigValidToIso !== null);
    }

    // Dual-pin rotation overlap over TCP.
    rrsets.set(`${tlsaOwner}|${DNS_TYPE_CODES.TLSA}`, {
      name: tlsaOwner,
      type: DNS_TYPE_CODES.TLSA,
      ttl: 300,
      rdatas: [
        encodeTlsaRdata(3, 1, 1, leaf1.spkiSha256),
        encodeTlsaRdata(3, 1, 1, leaf2.spkiSha256),
      ],
    });
    const dualVerified = await probeEntranceDnssecChain({
      host: srv.host,
      port: srv.port,
      transport: "tcp",
      hostname,
      parentDs,
      expectedSpkiSha256: [leaf1.spkiSha256, leaf2.spkiSha256],
      expectedIpv4: ["203.0.113.44"],
      expectedIpv6: [],
      nowSeconds,
    });
    assert.equal(dualVerified.valid, true);
    assert.equal(dualVerified.observedTlsa.length, 2);

    // Negative control 1: wrong TLSA selector (3 0 1 instead of 3 1 1).
    rrsets.set(`${tlsaOwner}|${DNS_TYPE_CODES.TLSA}`, {
      name: tlsaOwner,
      type: DNS_TYPE_CODES.TLSA,
      ttl: 300,
      rdatas: [encodeTlsaRdata(3, 0, 1, leaf1.spkiSha256)],
    });
    const badSelector = await probeEntranceDnssecChain({
      host: srv.host,
      port: srv.port,
      transport: "udp",
      hostname,
      parentDs,
      expectedSpkiSha256: [leaf1.spkiSha256],
      expectedIpv4: ["203.0.113.44"],
      expectedIpv6: [],
      nowSeconds,
    });
    assert.equal(badSelector.valid, false);
    assert.ok(badSelector.errors.some((e) => e.includes("invalid_tlsa_selector")));

    // Restore valid 3 1 1 TLSA.
    rrsets.set(`${tlsaOwner}|${DNS_TYPE_CODES.TLSA}`, {
      name: tlsaOwner,
      type: DNS_TYPE_CODES.TLSA,
      ttl: 300,
      rdatas: [encodeTlsaRdata(3, 1, 1, leaf1.spkiSha256)],
    });

    // Negative control 2: wrong TLSA owner.
    srv.faults.overrideTlsaOwner = "_8443._tcp.portal.example.";
    const badOwner = await probeEntranceDnssecChain({
      host: srv.host,
      port: srv.port,
      transport: "udp",
      hostname,
      parentDs,
      expectedSpkiSha256: [leaf1.spkiSha256],
      expectedIpv4: ["203.0.113.44"],
      expectedIpv6: [],
      nowSeconds,
    });
    srv.faults.overrideTlsaOwner = undefined;
    assert.equal(badOwner.valid, false);
    assert.ok(badOwner.errors.some((e) => e.includes("tlsa_wrong_owner")));

    // Negative control 3: expired RRSIG on TLSA.
    srv.faults.expireRrsigType = DNS_TYPE_CODES.TLSA;
    const expiredSig = await probeEntranceDnssecChain({
      host: srv.host,
      port: srv.port,
      transport: "udp",
      hostname,
      parentDs,
      expectedSpkiSha256: [leaf1.spkiSha256],
      expectedIpv4: ["203.0.113.44"],
      expectedIpv6: [],
      nowSeconds,
    });
    srv.faults.expireRrsigType = undefined;
    assert.equal(expiredSig.valid, false);
    assert.ok(expiredSig.errors.some((e) => e.includes("rrsig_expired_or_near_expiry")));

    // Negative control 4: tampered RRSIG on TLSA.
    srv.faults.tamperRrsigType = DNS_TYPE_CODES.TLSA;
    const tamperedSig = await probeEntranceDnssecChain({
      host: srv.host,
      port: srv.port,
      transport: "tcp",
      hostname,
      parentDs,
      expectedSpkiSha256: [leaf1.spkiSha256],
      expectedIpv4: ["203.0.113.44"],
      expectedIpv6: [],
      nowSeconds,
    });
    srv.faults.tamperRrsigType = undefined;
    assert.equal(tamperedSig.valid, false);
    assert.ok(tamperedSig.errors.some((e) => e.includes("cryptographic_signature_invalid")));

    // Negative control 5: wrong parent DS.
    const wrongDsRes = await probeEntranceDnssecChain({
      host: srv.host,
      port: srv.port,
      transport: "udp",
      hostname,
      parentDs: wrongParentDs,
      expectedSpkiSha256: [leaf1.spkiSha256],
      expectedIpv4: ["203.0.113.44"],
      expectedIpv6: [],
      nowSeconds,
    });
    assert.equal(wrongDsRes.valid, false);
    assert.ok(wrongDsRes.errors.some((e) => e.includes("ds_dnskey_mismatch")));

    // Negative control 6: missing AA flag.
    srv.faults.aa = false;
    const missingAaHealth = await probeAuthoritativeZoneHealth({
      host: srv.host,
      port: srv.port,
      zone,
      transports: ["udp"],
      requiredPayloads: [{ name: tlsaOwner, type: "TLSA" }],
      nowSeconds,
    });
    assert.equal(missingAaHealth.dnssecValid, false);
    const missingAaChain = await probeEntranceDnssecChain({
      host: srv.host,
      port: srv.port,
      transport: "udp",
      hostname,
      parentDs,
      expectedSpkiSha256: [leaf1.spkiSha256],
      expectedIpv4: ["203.0.113.44"],
      expectedIpv6: [],
      nowSeconds,
    });
    srv.faults.aa = true;
    assert.equal(missingAaChain.valid, false);
    assert.ok(missingAaChain.errors.some((e) => e.includes("missing_aa_flag")));

    // Negative control 7: unexpected RA flag.
    srv.faults.ra = true;
    const unexpectedRaHealth = await probeAuthoritativeZoneHealth({
      host: srv.host,
      port: srv.port,
      zone,
      transports: ["tcp"],
      requiredPayloads: [{ name: tlsaOwner, type: "TLSA" }],
      nowSeconds,
    });
    assert.equal(unexpectedRaHealth.dnssecValid, false);
    const unexpectedRaChain = await probeEntranceDnssecChain({
      host: srv.host,
      port: srv.port,
      transport: "tcp",
      hostname,
      parentDs,
      expectedSpkiSha256: [leaf1.spkiSha256],
      expectedIpv4: ["203.0.113.44"],
      expectedIpv6: [],
      nowSeconds,
    });
    srv.faults.ra = false;
    assert.equal(unexpectedRaChain.valid, false);
    assert.ok(unexpectedRaChain.errors.some((e) => e.includes("unexpected_ra_flag")));
  } finally {
    await srv.close();
  }
});

test("Zone sync runner config accepts TLSA in authorityProbe.requiredPayloads", () => {
  const [admin, paymentToken, treasury] = [
    `0x${"55".repeat(20)}`,
    `0x${"66".repeat(20)}`,
    `0x${"77".repeat(20)}`,
  ] as const;
  const source = {
    schema: "pirate.shared-registry-source/5" as const,
    protocolVersion: 5 as const,
    sourceCommit: "a".repeat(40),
    sourceSha256: sharedRegistryV4Build.sourceSha256,
    abiSha256: sharedRegistryV4Build.abiSha256,
    chainId: 6343 as const,
    registry: `0x${"11".repeat(20)}`,
    runtimeCodeHash: `0x${"22".repeat(32)}`,
    deployment: {
      blockNumber: "1",
      blockHash: `0x${"33".repeat(32)}`,
      transactionHash: `0x${"44".repeat(32)}`,
    },
    constructor: { admin, paymentToken, treasury, checkers: [admin], threshold: 1 },
  };
  const expectedSourceSha256 = sharedSourceSha256V4(source);
  const parsed = parseZoneSyncConfig({
    mode: "once",
    tld: "example",
    rpcUrl: "http://127.0.0.1:8545",
    source,
    expectedSourceSha256,
    pdns: { apiBaseUrl: "http://127.0.0.1:8081", apiKey: "local-zone-sync-auth" },
    zonePolicy: {
      zone: "example.",
      nameservers: ["ns1.example."],
      glue: [],
      delegations: [],
    },
    authorityProbe: {
      endpoints: [{ host: "127.0.0.1", port: 5353 }],
      requiredPayloads: [{ name: "_443._tcp.portal.example.", type: "TLSA" }],
    },
  });
  assert.deepEqual(parsed.authorityProbe?.requiredPayloads, [
    { name: "_443._tcp.portal.example.", type: "TLSA" },
  ]);
});

test("Post-reconcile readback verification rejects missing, stale, partial, mutated, and unchanged readback failures, and canonicalizes IPv6-only reconciles", async () => {
  const stub = await startPowerDnsStub("stub-pdns-auth");
  const pdns = makePdnsClient(stub.baseUrl, "stub-pdns-auth");
  try {
    const leaf = makeLeafX509Der({ commonName: "portal.readback", dnsSans: ["portal.readback"] });

    // 1. Missing final zone (404 on post-patch readback) must fail closed, never returning old serial.
    stub.zones.set("readback.", seedSignedZone("readback.").zone);
    stub.resetGetZoneCalls();
    stub.setGetZoneHook((_name, _zone, callNum) => (callNum === 2 ? { status: 404 } : undefined));
    await assert.rejects(
      () =>
        reconcileEntranceRecords(pdns, {
          hostname: "portal.readback",
          ipv4Addresses: ["203.0.113.20"],
          ipv6Addresses: [],
          certs: [leaf.der],
          ttl: 300,
        }),
      (err: unknown) => {
        assert.ok(err instanceof EntranceReconcileError);
        assert.equal(err.code, "post_reconcile_readback_missing");
        assert.equal(err.action, "patched");
        assert.equal(err.writeAttempted, true);
        assert.equal(err.beforeSerial, 10);
        assert.equal(err.afterSerial, null);
        return true;
      },
    );
    stub.setGetZoneHook(undefined);

    // 2. Stale serial after patch (serial did not increment).
    stub.zones.set("readback.", seedSignedZone("readback.").zone);
    stub.resetGetZoneCalls();
    stub.setGetZoneHook((_name, zone, callNum) => {
      if (callNum === 2 && zone) {
        return { status: 200, body: { ...structuredClone(zone), serial: zone.serial - 1 } };
      }
      return undefined;
    });
    await assert.rejects(
      () =>
        reconcileEntranceRecords(pdns, {
          hostname: "portal.readback",
          ipv4Addresses: ["203.0.113.20"],
          ipv6Addresses: [],
          certs: [leaf.der],
          ttl: 300,
        }),
      (err: unknown) => {
        assert.ok(err instanceof EntranceReconcileError);
        assert.equal(err.code, "post_reconcile_stale_serial");
        assert.equal(err.action, "patched");
        assert.equal(err.beforeSerial, 10);
        assert.equal(err.afterSerial, 10);
        return true;
      },
    );
    stub.setGetZoneHook(undefined);

    // 3. Stale RRsets after patch (serial incremented, but pre-patch RRsets returned).
    const prePatchSeed = seedSignedZone("readback.");
    const prePatchSnapshot = structuredClone(prePatchSeed.zone);
    stub.zones.set("readback.", prePatchSeed.zone);
    stub.resetGetZoneCalls();
    stub.setGetZoneHook((_name, zone, callNum) => {
      if (callNum === 2 && zone) {
        return { status: 200, body: { ...structuredClone(prePatchSnapshot), serial: zone.serial } };
      }
      return undefined;
    });
    await assert.rejects(
      () =>
        reconcileEntranceRecords(pdns, {
          hostname: "portal.readback",
          ipv4Addresses: ["203.0.113.20"],
          ipv6Addresses: [],
          certs: [leaf.der],
          ttl: 300,
        }),
      /post_reconcile_rrset_mismatch/,
    );
    stub.setGetZoneHook(undefined);

    // 4. Partially applied readback: updated A present, but TLSA missing.
    stub.zones.set("readback.", seedSignedZone("readback.").zone);
    stub.resetGetZoneCalls();
    stub.setGetZoneHook((_name, zone, callNum) => {
      if (callNum === 2 && zone) {
        const copy = structuredClone(zone);
        copy.rrsets = copy.rrsets.filter((r) => r.type !== "TLSA");
        return { status: 200, body: copy };
      }
      return undefined;
    });
    await assert.rejects(
      () =>
        reconcileEntranceRecords(pdns, {
          hostname: "portal.readback",
          ipv4Addresses: ["203.0.113.20"],
          ipv6Addresses: [],
          certs: [leaf.der],
          ttl: 300,
        }),
      /post_reconcile_rrset_mismatch/,
    );
    stub.setGetZoneHook(undefined);

    // 5. Partially applied readback: TTL mismatch on managed A RRset.
    stub.zones.set("readback.", seedSignedZone("readback.").zone);
    stub.resetGetZoneCalls();
    stub.setGetZoneHook((_name, zone, callNum) => {
      if (callNum === 2 && zone) {
        const copy = structuredClone(zone);
        const aRr = copy.rrsets.find((r) => r.name === "portal.readback." && r.type === "A");
        if (aRr) aRr.ttl = 600;
        return { status: 200, body: copy };
      }
      return undefined;
    });
    await assert.rejects(
      () =>
        reconcileEntranceRecords(pdns, {
          hostname: "portal.readback",
          ipv4Addresses: ["203.0.113.20"],
          ipv6Addresses: [],
          certs: [leaf.der],
          ttl: 300,
        }),
      /post_reconcile_rrset_mismatch/,
    );
    stub.setGetZoneHook(undefined);

    // 6. Partially applied readback: leftover deleted A when migrating to IPv6-only.
    const migrateSeed = seedSignedZone("readback.");
    stub.zones.set("readback.", migrateSeed.zone);
    await reconcileEntranceRecords(pdns, {
      hostname: "portal.readback",
      ipv4Addresses: ["203.0.113.20"],
      ipv6Addresses: [],
      certs: [leaf.der],
      ttl: 300,
    });
    stub.resetGetZoneCalls();
    stub.setGetZoneHook((_name, zone, callNum) => {
      if (callNum === 2 && zone) {
        const copy = structuredClone(zone);
        copy.rrsets.push({
          name: "portal.readback.",
          type: "A",
          ttl: 300,
          records: [{ content: "203.0.113.20", disabled: false }],
        });
        return { status: 200, body: copy };
      }
      return undefined;
    });
    await assert.rejects(
      () =>
        reconcileEntranceRecords(pdns, {
          hostname: "portal.readback",
          ipv4Addresses: [],
          ipv6Addresses: ["2001:db8::1"],
          certs: [leaf.der],
          ttl: 300,
        }),
      /post_reconcile_unexpected_managed_rrset/,
    );
    stub.setGetZoneHook(undefined);

    // 7. Unexpectedly changed readback: unrelated TXT mutated (with retries disabled).
    stub.zones.set("readback.", seedSignedZone("readback.").zone);
    stub.resetGetZoneCalls();
    stub.setGetZoneHook((_name, zone, callNum) => {
      if (callNum === 2 && zone) {
        const copy = structuredClone(zone);
        const txt = copy.rrsets.find((r) => r.name === "unrelated.readback." && r.type === "TXT");
        if (txt) txt.records = [{ content: '"mutated"', disabled: false }];
        return { status: 200, body: copy };
      }
      return undefined;
    });
    await assert.rejects(
      () =>
        reconcileEntranceRecords(pdns, {
          hostname: "portal.readback",
          ipv4Addresses: ["203.0.113.20"],
          ipv6Addresses: [],
          certs: [leaf.der],
          ttl: 300,
          maxConcurrentRetries: 0,
        }),
      (err: unknown) => {
        assert.ok(err instanceof EntranceReconcileError);
        assert.equal(err.code, "post_reconcile_preserved_rrset_changed");
        assert.equal(err.retryEvidence.length, 1);
        assert.deepEqual(err.retryEvidence[0]!.changedRecords, [
          {
            name: "unrelated.readback.",
            type: "TXT",
            change: "modified",
            beforeTtl: 300,
            afterTtl: 300,
            beforeRecords: ['"keep-untouched"'],
            afterRecords: ['"mutated"'],
          },
        ]);
        return true;
      },
    );
    stub.setGetZoneHook(undefined);

    // 8. Unexpectedly changed readback: unrelated TXT deleted (with retries disabled).
    stub.zones.set("readback.", seedSignedZone("readback.").zone);
    stub.resetGetZoneCalls();
    stub.setGetZoneHook((_name, zone, callNum) => {
      if (callNum === 2 && zone) {
        const copy = structuredClone(zone);
        copy.rrsets = copy.rrsets.filter((r) => !(r.name === "unrelated.readback." && r.type === "TXT"));
        return { status: 200, body: copy };
      }
      return undefined;
    });
    await assert.rejects(
      () =>
        reconcileEntranceRecords(pdns, {
          hostname: "portal.readback",
          ipv4Addresses: ["203.0.113.20"],
          ipv6Addresses: [],
          certs: [leaf.der],
          ttl: 300,
          maxConcurrentRetries: 0,
        }),
      (err: unknown) => {
        assert.ok(err instanceof EntranceReconcileError);
        assert.equal(err.code, "post_reconcile_preserved_rrset_changed");
        assert.equal(err.retryEvidence.length, 1);
        assert.equal(err.retryEvidence[0]!.changedRecords[0]!.change, "removed");
        return true;
      },
    );
    stub.setGetZoneHook(undefined);

    // 9. Unexpectedly changed readback: unexpected extra unrelated RRset inserted (with retries disabled).
    stub.zones.set("readback.", seedSignedZone("readback.").zone);
    stub.resetGetZoneCalls();
    stub.setGetZoneHook((_name, zone, callNum) => {
      if (callNum === 2 && zone) {
        const copy = structuredClone(zone);
        copy.rrsets.push({
          name: "rogue.readback.",
          type: "TXT",
          ttl: 300,
          records: [{ content: '"injected"', disabled: false }],
        });
        return { status: 200, body: copy };
      }
      return undefined;
    });
    await assert.rejects(
      () =>
        reconcileEntranceRecords(pdns, {
          hostname: "portal.readback",
          ipv4Addresses: ["203.0.113.20"],
          ipv6Addresses: [],
          certs: [leaf.der],
          ttl: 300,
          maxConcurrentRetries: 0,
        }),
      (err: unknown) => {
        assert.ok(err instanceof EntranceReconcileError);
        assert.equal(err.code, "post_reconcile_preserved_rrset_changed");
        assert.equal(err.retryEvidence.length, 1);
        assert.equal(err.retryEvidence[0]!.changedRecords[0]!.name, "rogue.readback.");
        assert.equal(err.retryEvidence[0]!.changedRecords[0]!.change, "added");
        return true;
      },
    );
    stub.setGetZoneHook(undefined);

    // 10. Unexpectedly changed readback: SOA timers altered.
    stub.zones.set("readback.", seedSignedZone("readback.").zone);
    stub.resetGetZoneCalls();
    stub.setGetZoneHook((_name, zone, callNum) => {
      if (callNum === 2 && zone) {
        const copy = structuredClone(zone);
        const soa = copy.rrsets.find((r) => r.name === "readback." && r.type === "SOA");
        if (soa) {
          soa.records = [{ content: `ns1.readback. hostmaster.readback. ${copy.serial} 7200 3600 604800 3600`, disabled: false }];
        }
        return { status: 200, body: copy };
      }
      return undefined;
    });
    await assert.rejects(
      () =>
        reconcileEntranceRecords(pdns, {
          hostname: "portal.readback",
          ipv4Addresses: ["203.0.113.20"],
          ipv6Addresses: [],
          certs: [leaf.der],
          ttl: 300,
        }),
      /post_reconcile_soa_changed/,
    );
    stub.setGetZoneHook(undefined);

    // 11. Unexpectedly changed readback: DNSSEC disabled after patch.
    stub.zones.set("readback.", seedSignedZone("readback.").zone);
    stub.resetGetZoneCalls();
    stub.setGetZoneHook((_name, zone, callNum) => {
      if (callNum === 2 && zone) {
        return { status: 200, body: { ...structuredClone(zone), dnssec: false } };
      }
      return undefined;
    });
    await assert.rejects(
      () =>
        reconcileEntranceRecords(pdns, {
          hostname: "portal.readback",
          ipv4Addresses: ["203.0.113.20"],
          ipv6Addresses: [],
          certs: [leaf.der],
          ttl: 300,
        }),
      /post_reconcile_dnssec_disabled/,
    );
    stub.setGetZoneHook(undefined);

    // 12. Unchanged reconciliation readback failures (missing final zone, mutated unrelated record, serial drift).
    stub.zones.set("readback.", seedSignedZone("readback.").zone);
    const baseline = await reconcileEntranceRecords(pdns, {
      hostname: "portal.readback",
      ipv4Addresses: ["203.0.113.20"],
      ipv6Addresses: [],
      certs: [leaf.der],
      ttl: 300,
    });
    assert.equal(baseline.action, "patched");
    assert.equal(baseline.serial, 11);

    stub.resetGetZoneCalls();
    stub.setGetZoneHook((_name, _zone, callNum) => (callNum === 2 ? { status: 404 } : undefined));
    await assert.rejects(
      () =>
        reconcileEntranceRecords(pdns, {
          hostname: "portal.readback",
          ipv4Addresses: ["203.0.113.20"],
          ipv6Addresses: [],
          certs: [leaf.der],
          ttl: 300,
        }),
      /post_reconcile_readback_missing/,
    );

    stub.resetGetZoneCalls();
    stub.setGetZoneHook((_name, zone, callNum) => {
      if (callNum === 2 && zone) {
        const copy = structuredClone(zone);
        const txt = copy.rrsets.find((r) => r.name === "unrelated.readback." && r.type === "TXT");
        if (txt) txt.records = [{ content: '"drifted"', disabled: false }];
        return { status: 200, body: copy };
      }
      return undefined;
    });
    await assert.rejects(
      () =>
        reconcileEntranceRecords(pdns, {
          hostname: "portal.readback",
          ipv4Addresses: ["203.0.113.20"],
          ipv6Addresses: [],
          certs: [leaf.der],
          ttl: 300,
          maxConcurrentRetries: 0,
        }),
      /post_reconcile_preserved_rrset_changed/,
    );

    stub.resetGetZoneCalls();
    stub.setGetZoneHook((_name, zone, callNum) => {
      if (callNum === 2 && zone) {
        return { status: 200, body: { ...structuredClone(zone), serial: zone.serial + 1 } };
      }
      return undefined;
    });
    await assert.rejects(
      () =>
        reconcileEntranceRecords(pdns, {
          hostname: "portal.readback",
          ipv4Addresses: ["203.0.113.20"],
          ipv6Addresses: [],
          certs: [leaf.der],
          ttl: 300,
          maxConcurrentRetries: 0,
        }),
      /post_reconcile_unexpected_serial_change/,
    );
    stub.setGetZoneHook(undefined);

    // 13. IPv6-only reconciliation with non-canonical input encoding succeeds, canonicalizes, and repeats as unchanged.
    const v6Leaf = makeLeafX509Der({ commonName: "portal.v6only", dnsSans: ["portal.v6only"] });
    stub.zones.set("v6only.", seedSignedZone("v6only.").zone);
    const v6Patch = await reconcileEntranceRecords(pdns, {
      hostname: "portal.v6only",
      ipv4Addresses: [],
      ipv6Addresses: ["2001:0DB8:0000:0000:0000:0000:0000:0001"],
      certs: [v6Leaf.der],
      ttl: 300,
    });
    assert.equal(v6Patch.action, "patched");
    assert.equal(v6Patch.serial, 11);
    assert.equal(v6Patch.preservedRrsetCount, 3);
    assert.deepEqual(
      v6Patch.publishedRrsets.find((r) => r.type === "AAAA")?.records,
      ["2001:db8::1"],
    );

    const v6Repeat = await reconcileEntranceRecords(pdns, {
      hostname: "portal.v6only",
      ipv4Addresses: [],
      ipv6Addresses: ["2001:db8::0001"],
      certs: [v6Leaf.der],
      ttl: 300,
    });
    assert.equal(v6Repeat.action, "unchanged");
    assert.equal(v6Repeat.serial, 11);
    assert.equal(v6Repeat.changedRrsetCount, 0);
    assert.equal(v6Repeat.preservedRrsetCount, 3);
  } finally {
    await stub.close();
  }
});

test("Family-aware DNSSEC probe and verifier: dual-stack, IPv6-only, IPv4-only NODATA, canonical IPv6, and intended-port TLSA", async () => {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const zone = "example.";
  const hostname = "portal.example";
  const fqdn = "portal.example.";
  const tlsa443Owner = "_443._tcp.portal.example.";
  const tlsa8443Owner = "_8443._tcp.portal.example.";
  const key = makeDnssecP256Key();
  const parentDs = [
    computeDsFromDnskey(zone, key.dnskey, 2),
    computeDsFromDnskey(zone, key.dnskey, 4),
  ];
  const leaf = makeLeafX509Der({ commonName: hostname, dnsSans: [hostname] });

  const rrsets = new Map<string, { name: string; type: number; ttl: number; rdatas: Uint8Array[] }>([
    [`${zone}|${DNS_TYPE_CODES.DNSKEY}`, { name: zone, type: DNS_TYPE_CODES.DNSKEY, ttl: 3600, rdatas: [dnskeyRdataBytes(key.dnskey)] }],
    [`${zone}|${DNS_TYPE_CODES.SOA}`, { name: zone, type: DNS_TYPE_CODES.SOA, ttl: 3600, rdatas: [encodeSoaRdata("ns1.example.", "hostmaster.example.", 50)] }],
    [`${zone}|${DNS_TYPE_CODES.NS}`, { name: zone, type: DNS_TYPE_CODES.NS, ttl: 3600, rdatas: [encodeName("ns1.example.")] }],
    [`${fqdn}|${DNS_TYPE_CODES.A}`, { name: fqdn, type: DNS_TYPE_CODES.A, ttl: 300, rdatas: [encodeA("203.0.113.44")] }],
    [`${fqdn}|${DNS_TYPE_CODES.AAAA}`, { name: fqdn, type: DNS_TYPE_CODES.AAAA, ttl: 300, rdatas: [encodeAAAA("2001:db8::1")] }],
    [`${tlsa443Owner}|${DNS_TYPE_CODES.TLSA}`, { name: tlsa443Owner, type: DNS_TYPE_CODES.TLSA, ttl: 300, rdatas: [encodeTlsaRdata(3, 1, 1, leaf.spkiSha256)] }],
    [`${tlsa8443Owner}|${DNS_TYPE_CODES.TLSA}`, { name: tlsa8443Owner, type: DNS_TYPE_CODES.TLSA, ttl: 300, rdatas: [encodeTlsaRdata(3, 1, 1, leaf.spkiSha256)] }],
  ]);

  const srv = await startSignedWireServer({ zone, key, nowSeconds, rrsets });
  try {
    // 1. Dual-stack with includeAaaa OMITTED: succeeds over UDP and TCP, and matches canonical IPv6 encodings.
    for (const transport of ["udp", "tcp"] as const) {
      for (const ipv6Input of [
        "2001:0DB8:0000:0000:0000:0000:0000:0001",
        "2001:db8::0001",
        "2001:db8::1",
      ]) {
        const res = await probeEntranceDnssecChain({
          host: srv.host,
          port: srv.port,
          transport,
          hostname,
          parentDs,
          expectedSpkiSha256: [leaf.spkiSha256],
          expectedIpv4: ["203.0.113.44"],
          expectedIpv6: [ipv6Input],
          nowSeconds,
        });
        assert.equal(res.valid, true, `expected valid dual-stack over ${transport} for ${ipv6Input}, got ${res.errors.join(",")}`);
        assert.deepEqual(res.observedIpv4, ["203.0.113.44"]);
        assert.deepEqual(res.observedIpv6, ["2001:db8::1"]);
      }
    }

    // Wrong IPv6 or wrong IPv4 fails with exact mismatch errors even with includeAaaa omitted.
    const wrongV6 = await probeEntranceDnssecChain({
      host: srv.host,
      port: srv.port,
      transport: "udp",
      hostname,
      parentDs,
      expectedSpkiSha256: [leaf.spkiSha256],
      expectedIpv4: ["203.0.113.44"],
      expectedIpv6: ["2001:db8::2"],
      nowSeconds,
    });
    assert.equal(wrongV6.valid, false);
    assert.ok(wrongV6.errors.includes("aaaa_address_mismatch"));

    const wrongV4 = await probeEntranceDnssecChain({
      host: srv.host,
      port: srv.port,
      transport: "tcp",
      hostname,
      parentDs,
      expectedSpkiSha256: [leaf.spkiSha256],
      expectedIpv4: ["203.0.113.99"],
      expectedIpv6: ["2001:db8::1"],
      nowSeconds,
    });
    assert.equal(wrongV4.valid, false);
    assert.ok(wrongV4.errors.includes("a_address_mismatch"));

    // 2. Dual-stack with includeAaaa OMITTED must FAIL when AAAA is missing on server (NODATA).
    rrsets.delete(`${fqdn}|${DNS_TYPE_CODES.AAAA}`);
    const missingAaaaDual = await probeEntranceDnssecChain({
      host: srv.host,
      port: srv.port,
      transport: "udp",
      hostname,
      parentDs,
      expectedSpkiSha256: [leaf.spkiSha256],
      expectedIpv4: ["203.0.113.44"],
      expectedIpv6: ["2001:db8::1"],
      nowSeconds,
    });
    assert.equal(missingAaaaDual.valid, false);
    assert.ok(missingAaaaDual.errors.includes("aaaa_rrset_missing"));

    // 3. IPv4-only with clean NODATA for absent AAAA (expectedIpv6: [] or includeAaaa: true).
    const v4CleanEmpty = await probeEntranceDnssecChain({
      host: srv.host,
      port: srv.port,
      transport: "udp",
      hostname,
      parentDs,
      expectedSpkiSha256: [leaf.spkiSha256],
      expectedIpv4: ["203.0.113.44"],
      expectedIpv6: [],
      nowSeconds,
    });
    assert.equal(v4CleanEmpty.valid, true, `expected valid IPv4-only NODATA, got ${v4CleanEmpty.errors.join(",")}`);

    const v4CleanIncludeAaaa = await probeEntranceDnssecChain({
      host: srv.host,
      port: srv.port,
      transport: "tcp",
      hostname,
      parentDs,
      expectedSpkiSha256: [leaf.spkiSha256],
      expectedIpv4: ["203.0.113.44"],
      expectedIpv6: [],
      includeAaaa: true,
      nowSeconds,
    });
    assert.equal(v4CleanIncludeAaaa.valid, true, `expected valid IPv4-only includeAaaa NODATA, got ${v4CleanIncludeAaaa.errors.join(",")}`);

    // Unexpected AAAA present on IPv4-only probe must fail.
    rrsets.set(`${fqdn}|${DNS_TYPE_CODES.AAAA}`, {
      name: fqdn,
      type: DNS_TYPE_CODES.AAAA,
      ttl: 300,
      rdatas: [encodeAAAA("2001:db8::1")],
    });
    const unexpectedAaaa = await probeEntranceDnssecChain({
      host: srv.host,
      port: srv.port,
      transport: "udp",
      hostname,
      parentDs,
      expectedSpkiSha256: [leaf.spkiSha256],
      expectedIpv4: ["203.0.113.44"],
      expectedIpv6: [],
      nowSeconds,
    });
    assert.equal(unexpectedAaaa.valid, false);
    assert.ok(unexpectedAaaa.errors.includes("unexpected_aaaa_records"));

    // 4. IPv6-only: server has AAAA + TLSA and NO A. Succeeds over UDP and TCP with explicit expectedIpv4: [].
    rrsets.delete(`${fqdn}|${DNS_TYPE_CODES.A}`);
    for (const transport of ["udp", "tcp"] as const) {
      srv.clearQueried();
      const v6Only = await probeEntranceDnssecChain({
        host: srv.host,
        port: srv.port,
        transport,
        hostname,
        parentDs,
        expectedSpkiSha256: [leaf.spkiSha256],
        expectedIpv4: [],
        expectedIpv6: ["2001:0DB8:0000:0000:0000:0000:0000:0001"],
        includeA: false,
        nowSeconds,
      });
      assert.equal(v6Only.valid, true, `expected valid IPv6-only over ${transport}, got ${v6Only.errors.join(",")}`);
      assert.deepEqual(v6Only.observedIpv6, ["2001:db8::1"]);
      assert.equal(srv.queried.some((q) => q.type === DNS_TYPE_CODES.A), false);
    }

    // IPv6-only with explicit expectedIpv4: [] succeeds on active clean NODATA query.
    const v6CleanNodata = await probeEntranceDnssecChain({
      host: srv.host,
      port: srv.port,
      transport: "udp",
      hostname,
      parentDs,
      expectedSpkiSha256: [leaf.spkiSha256],
      expectedIpv4: [],
      expectedIpv6: ["2001:db8::1"],
      nowSeconds,
    });
    assert.equal(v6CleanNodata.valid, true, `expected valid IPv6-only NODATA, got ${v6CleanNodata.errors.join(",")}`);

    // IPv6-only fails when A is unexpectedly present and expectedIpv4: [] is checked.
    rrsets.set(`${fqdn}|${DNS_TYPE_CODES.A}`, {
      name: fqdn,
      type: DNS_TYPE_CODES.A,
      ttl: 300,
      rdatas: [encodeA("203.0.113.44")],
    });
    for (const opts of [
      { expectedIpv4: [] as readonly string[] },
      { expectedIpv4: [] as readonly string[], includeA: true },
    ]) {
      const unexpectedA = await probeEntranceDnssecChain({
        host: srv.host,
        port: srv.port,
        transport: "tcp",
        hostname,
        parentDs,
        expectedSpkiSha256: [leaf.spkiSha256],
        expectedIpv6: ["2001:db8::1"],
        ...opts,
        nowSeconds,
      });
      assert.equal(unexpectedA.valid, false);
      assert.ok(unexpectedA.errors.includes("unexpected_a_records"));
    }

    // 5. Direct verifyEntranceDnssecChain: omitting required responses.aaaa or responses.a fails closed.
    const [dnskeyRes, soaRes, nsRes, aRes, aaaaRes, tlsaRes, tlsa8443Res] = await Promise.all([
      queryDnsUdp({ host: srv.host, port: srv.port, name: zone, type: "DNSKEY", rd: false, dnssecOk: true }),
      queryDnsUdp({ host: srv.host, port: srv.port, name: zone, type: "SOA", rd: false, dnssecOk: true }),
      queryDnsUdp({ host: srv.host, port: srv.port, name: zone, type: "NS", rd: false, dnssecOk: true }),
      queryDnsUdp({ host: srv.host, port: srv.port, name: fqdn, type: "A", rd: false, dnssecOk: true }),
      queryDnsUdp({ host: srv.host, port: srv.port, name: fqdn, type: "AAAA", rd: false, dnssecOk: true }),
      queryDnsUdp({ host: srv.host, port: srv.port, name: tlsa443Owner, type: "TLSA", rd: false, dnssecOk: true }),
      queryDnsUdp({ host: srv.host, port: srv.port, name: tlsa8443Owner, type: "TLSA", rd: false, dnssecOk: true }),
    ]);

    const missingAaaaResp = verifyEntranceDnssecChain({
      zone,
      hostname,
      parentDs,
      expectedSpkiSha256: [leaf.spkiSha256],
      expectedIpv4: ["203.0.113.44"],
      expectedIpv6: ["2001:db8::1"],
      responses: { dnskey: dnskeyRes, soa: soaRes, ns: nsRes, a: aRes, tlsa: tlsaRes },
      nowSeconds,
    });
    assert.equal(missingAaaaResp.valid, false);
    assert.ok(missingAaaaResp.errors.includes("aaaa_response_missing"));

    const missingAResp = verifyEntranceDnssecChain({
      zone,
      hostname,
      parentDs,
      expectedSpkiSha256: [leaf.spkiSha256],
      expectedIpv4: ["203.0.113.44"],
      expectedIpv6: ["2001:db8::1"],
      responses: { dnskey: dnskeyRes, soa: soaRes, ns: nsRes, aaaa: aaaaRes, tlsa: tlsaRes },
      nowSeconds,
    });
    assert.equal(missingAResp.valid, false);
    assert.ok(missingAResp.errors.includes("a_response_missing"));

    const bothEmpty = verifyEntranceDnssecChain({
      zone,
      hostname,
      parentDs,
      expectedSpkiSha256: [leaf.spkiSha256],
      expectedIpv4: [],
      expectedIpv6: [],
      responses: { dnskey: dnskeyRes, soa: soaRes, ns: nsRes, a: aRes, aaaa: aaaaRes, tlsa: tlsaRes },
      nowSeconds,
    });
    assert.equal(bothEmpty.valid, false);
    assert.ok(bothEmpty.errors.includes("expected_address_required"));

    // 6. Intended-port TLSA verification (port 8443) and mismatch rejection when server answers at _443.
    for (const transport of ["udp", "tcp"] as const) {
      const port8443 = await probeEntranceDnssecChain({
        host: srv.host,
        port: srv.port,
        transport,
        hostname,
        tlsaPort: 8443,
        parentDs,
        expectedSpkiSha256: [leaf.spkiSha256],
        expectedIpv4: ["203.0.113.44"],
        expectedIpv6: ["2001:db8::1"],
        nowSeconds,
      });
      assert.equal(port8443.valid, true, `expected valid port 8443 TLSA over ${transport}, got ${port8443.errors.join(",")}`);
      assert.equal(port8443.tlsaOwner, tlsa8443Owner);
    }

    const directPort8443 = verifyEntranceDnssecChain({
      zone,
      hostname,
      port: 8443,
      parentDs,
      expectedSpkiSha256: [leaf.spkiSha256],
      expectedIpv4: ["203.0.113.44"],
      expectedIpv6: ["2001:db8::1"],
      responses: { dnskey: dnskeyRes, soa: soaRes, ns: nsRes, a: aRes, aaaa: aaaaRes, tlsa: tlsa8443Res },
      nowSeconds,
    });
    assert.equal(directPort8443.valid, true);
    assert.equal(directPort8443.tlsaOwner, tlsa8443Owner);

    srv.faults.overrideTlsaOwner = tlsa443Owner;
    const wrongPortTlsa = await probeEntranceDnssecChain({
      host: srv.host,
      port: srv.port,
      transport: "udp",
      hostname,
      tlsaPort: 8443,
      parentDs,
      expectedSpkiSha256: [leaf.spkiSha256],
      expectedIpv4: ["203.0.113.44"],
      expectedIpv6: ["2001:db8::1"],
      nowSeconds,
    });
    srv.faults.overrideTlsaOwner = undefined;
    assert.equal(wrongPortTlsa.valid, false);
    assert.ok(wrongPortTlsa.errors.some((e) => e.includes("tlsa_wrong_owner")));
  } finally {
    await srv.close();
  }
});

test("G5 pre-use gates: explicit address arrays, concurrent-change retry + exhaustion, and leaf cert validTo margin", async () => {
  const stub = await startPowerDnsStub("stub-pdns-auth");
  const pdns = makePdnsClient(stub.baseUrl, "stub-pdns-auth");
  try {
    const nowMs = Date.now();
    const shortLeaf = makeLeafX509Der({
      commonName: "portal.retry",
      dnsSans: ["portal.retry"],
      notBeforeMs: nowMs - 60_000,
      notAfterMs: nowMs + 1_800_000,
    });

    // 1. Explicit validTo margin refusal vs acceptance.
    const validatedShort = validateEntranceLeafCertificate({
      cert: shortLeaf.der,
      expectedHostname: "portal.retry",
      nowMs,
      minRemainingValidityMs: 600_000,
    });
    assert.ok(validatedShort.validToIso.endsWith("Z"));
    assert.throws(
      () =>
        validateEntranceLeafCertificate({
          cert: shortLeaf.der,
          expectedHostname: "portal.retry",
          nowMs,
          minRemainingValidityMs: 3_600_000,
        }),
      /leaf_cert_validity_margin_too_short/,
    );

    // 2. Explicit IPv4 and IPv6 arrays required at runtime.
    stub.zones.set("retry.", seedSignedZone("retry.").zone);
    await assert.rejects(
      () =>
        reconcileEntranceRecords(pdns, {
          hostname: "portal.retry",
          ipv4Addresses: ["203.0.113.30"],
          ipv6Addresses: undefined as unknown as readonly string[],
          certs: [shortLeaf.der],
          nowMs,
        }),
      /explicit_address_families_required/,
    );

    // 3a. Non-+1 SOA-EDIT-API serial jump (EPOCH / YYYYMMDDnn) with no record drift succeeds on attempt 1.
    const setZoneSerial = (z: { name: string; serial: number; rrsets: Array<{ name: string; type: string; records: Array<{ content: string; disabled: boolean }> }> }, serial: number) => {
      z.serial = serial;
      const soa = z.rrsets.find((r) => r.name === z.name && r.type === "SOA");
      if (soa?.records[0]) {
        const parts = soa.records[0].content.trim().split(/\s+/);
        if (parts.length === 7) {
          parts[2] = String(serial);
          soa.records[0] = { ...soa.records[0], content: parts.join(" ") };
        }
      }
    };
    stub.zones.set("epoch.", seedSignedZone("epoch.").zone);
    const epochLeaf = makeLeafX509Der({
      commonName: "portal.epoch",
      dnsSans: ["portal.epoch"],
      notBeforeMs: nowMs - 60_000,
      notAfterMs: nowMs + 1_800_000,
    });
    stub.resetGetZoneCalls();
    stub.setGetZoneHook((_name, zone, callNum) => {
      if (callNum === 2 && zone) {
        setZoneSerial(zone, 2026121601);
        return { status: 200, body: structuredClone(zone) };
      }
      return undefined;
    });
    const epochOk = await reconcileEntranceRecords(pdns, {
      hostname: "portal.epoch",
      ipv4Addresses: ["203.0.113.31"],
      ipv6Addresses: [],
      certs: [epochLeaf.der],
      ttl: 300,
      nowMs,
      minCertRemainingValidityMs: 600_000,
      maxConcurrentRetries: 2,
    });
    stub.setGetZoneHook(undefined);
    assert.equal(epochOk.action, "patched");
    assert.equal(epochOk.attempts, 1);
    assert.equal(epochOk.serial, 2026121601);
    assert.deepEqual(epochOk.retryEvidence, []);
    assert.deepEqual(epochOk.warnings, []);

    // 3b. Concurrent external zone change with non-+1 EPOCH serial jump retries via record comparison
    // and preserves the exact changed record in retryEvidence.
    let concurrentInjected = false;
    stub.resetGetZoneCalls();
    stub.setGetZoneHook((_name, zone, callNum) => {
      if (callNum === 2 && zone && !concurrentInjected) {
        concurrentInjected = true;
        setZoneSerial(zone, 1_797_399_005);
        zone.rrsets.push({
          name: "concurrent.retry.",
          type: "TXT",
          ttl: 300,
          records: [{ content: '"external-writer"', disabled: false }],
        });
        return { status: 200, body: structuredClone(zone) };
      }
      return undefined;
    });
    const retried = await reconcileEntranceRecords(pdns, {
      hostname: "portal.retry",
      ipv4Addresses: ["203.0.113.30"],
      ipv6Addresses: [],
      certs: [shortLeaf.der],
      ttl: 300,
      nowMs,
      minCertRemainingValidityMs: 600_000,
      maxConcurrentRetries: 2,
    });
    stub.setGetZoneHook(undefined);
    assert.equal(retried.action, "patched");
    assert.equal(retried.attempts, 2);
    assert.equal(retried.serial, 1_797_399_005);
    assert.equal(retried.preservedRrsetCount, 4);
    assert.equal(retried.minCertValidToIso, validatedShort.validToIso);
    assert.equal(retried.retryEvidence.length, 1);
    assert.equal(retried.retryEvidence[0]!.attempt, 1);
    assert.equal(retried.retryEvidence[0]!.action, "patched");
    assert.equal(retried.retryEvidence[0]!.beforeSerial, 10);
    assert.equal(retried.retryEvidence[0]!.afterSerial, 1_797_399_005);
    assert.equal(retried.retryEvidence[0]!.reason, "concurrent_unrelated_rrset_change");
    assert.deepEqual(retried.retryEvidence[0]!.changedRecords, [
      {
        name: "concurrent.retry.",
        type: "TXT",
        change: "added",
        afterTtl: 300,
        afterRecords: ['"external-writer"'],
      },
    ]);
    assert.equal(retried.warnings.length, 1);
    assert.match(
      retried.warnings[0]!,
      /concurrent_zone_change_retried:attempt=1:serial=10->1797399005:reason=concurrent_unrelated_rrset_change:changed=added:concurrent\.retry\.:TXT/,
    );

    // 4. Persistent concurrent change exhausts bounded retries with EntranceReconcileError + retryEvidence.
    stub.resetGetZoneCalls();
    stub.setGetZoneHook((_name, zone, callNum) => {
      if (callNum % 2 === 0 && zone) {
        const copy = structuredClone(zone);
        setZoneSerial(copy, zone.serial + 17);
        const txt = copy.rrsets.find((r) => r.name === "concurrent.retry." && r.type === "TXT");
        if (txt) txt.records = [{ content: `"external-writer-${callNum}"`, disabled: false }];
        return { status: 200, body: copy };
      }
      return undefined;
    });
    await assert.rejects(
      () =>
        reconcileEntranceRecords(pdns, {
          hostname: "portal.retry",
          ipv4Addresses: ["203.0.113.30"],
          ipv6Addresses: [],
          certs: [shortLeaf.der],
          ttl: 300,
          nowMs,
          maxConcurrentRetries: 1,
        }),
      (err: unknown) => {
        assert.ok(err instanceof EntranceReconcileError);
        assert.equal(err.code, "post_reconcile_preserved_rrset_changed");
        assert.equal(err.action, "unchanged");
        assert.equal(err.attempts, 2);
        assert.equal(err.beforeSerial, 1_797_399_005);
        assert.equal(err.afterSerial, 1_797_399_022);
        assert.equal(err.retryEvidence.length, 2);
        assert.equal(err.retryEvidence[0]!.changedRecords[0]!.name, "concurrent.retry.");
        assert.equal(err.retryEvidence[1]!.changedRecords[0]!.afterRecords?.[0], '"external-writer-4"');
        return true;
      },
    );
    stub.setGetZoneHook(undefined);
  } finally {
    await stub.close();
  }
});

// --- Custody challenge publish deadlines over real loopback HTTP stalls ---

const CUSTODY_ROOT = "exampletld";
const CUSTODY_ZONE = `${CUSTODY_ROOT}.`;
const CUSTODY_PUBLISH_ROUTES = [
  "GET config",
  "GET zone",
  "GET cryptokeys",
  "PATCH zone",
  "PUT rectify",
  "GET cryptokeys",
  "GET zone",
];

function custodyChallenge(issuedAtSeconds: number, nonceByte: string) {
  return deriveCustodyChallengeDnskey({ root: CUSTODY_ROOT, issuedAtSeconds, nonceHex: nonceByte.repeat(24) });
}

function isCustodyPdnsTimeout(err: unknown): boolean {
  return err instanceof Error && err.message === "hns_custody_pdns_timeout" && err.cause === undefined;
}

/** "headers" never answers, "body" stops mid-body, "drip" keeps the body alive without ending it. */
function stallResponse(res: ServerResponse, mode: "headers" | "body" | "drip"): void {
  if (mode === "headers") return;
  res.writeHead(200, { "content-type": "application/json" });
  res.write('[{"detail":"stalled-remote-detail"');
  if (mode === "drip") {
    const timer = setInterval(() => res.write(" "), 250);
    res.once("close", () => clearInterval(timer));
  }
}

test("custody challenge publish bounds every PowerDNS call through its body, aborts the socket, and sends nothing after expiry", { timeout: 60_000 }, async (t) => {
  const stallAt = async (callIndex: number, mode: "headers" | "body" | "drip"): Promise<string> => {
    const label = `${callIndex + 1}:${CUSTODY_PUBLISH_ROUTES[callIndex]}:${mode}`;
    const stub = await startPowerDnsStub("stub-pdns-auth");
    stub.zones.set(CUSTODY_ZONE, seedSignedZone(CUSTODY_ZONE).zone);
    const routes: string[] = [];
    const journalEffects: string[] = [];
    let disconnected: Promise<void> | undefined;
    stub.setRequestHook((route, res) => {
      if (route === "PATCH applied") return false;
      routes.push(route);
      if (routes.length !== callIndex + 1) return false;
      disconnected = new Promise((resolve) => res.once("close", () => resolve()));
      stallResponse(res, mode);
      return true;
    });
    try {
      const startedAt = performance.now();
      await assert.rejects(
        () =>
          publishCustodyChallengeToPowerDns(makePdnsClient(stub.baseUrl, "stub-pdns-auth"), {
            expectedZone: CUSTODY_ZONE,
            challenge: custodyChallenge(1_790_300_000, "a1"),
            beforePatch: () => {
              journalEffects.push("beforePatch");
            },
            afterCommit: () => {
              journalEffects.push("afterCommit");
            },
          }),
        isCustodyPdnsTimeout,
        label,
      );
      const elapsedMs = performance.now() - startedAt;
      assert.ok(elapsedMs >= 4_900 && elapsedMs < 8_000, `${label} took ${elapsedMs}ms`);
      // The server sees the connection drop, so the request was aborted rather than abandoned.
      await disconnected;
      await delay(250);
      assert.deepEqual(routes, CUSTODY_PUBLISH_ROUTES.slice(0, callIndex + 1), label);
      assert.deepEqual(journalEffects, callIndex < 3 ? [] : ["beforePatch"], label);
      return label;
    } finally {
      await stub.close();
    }
  };

  // Seven calls of 800ms outlast one deadline in total, so each call must own its own.
  const slowButAnswering = async (): Promise<string> => {
    const stub = await startPowerDnsStub("stub-pdns-auth");
    stub.zones.set(CUSTODY_ZONE, seedSignedZone(CUSTODY_ZONE).zone);
    const routes: string[] = [];
    stub.setRequestHook(async (route) => {
      if (route === "PATCH applied") return false;
      routes.push(route);
      await delay(800);
      return false;
    });
    try {
      const startedAt = performance.now();
      const receipt = await publishCustodyChallengeToPowerDns(makePdnsClient(stub.baseUrl, "stub-pdns-auth"), {
        expectedZone: CUSTODY_ZONE,
        challenge: custodyChallenge(1_790_300_000, "a1"),
      });
      assert.equal(receipt.action, "patched");
      assert.ok(performance.now() - startedAt > 5_000);
      assert.deepEqual(routes, CUSTODY_PUBLISH_ROUTES);
      return "slow-but-answering:patched";
    } finally {
      await stub.close();
    }
  };

  const verified = await Promise.all([
    ...CUSTODY_PUBLISH_ROUTES.flatMap((_route, index) => [stallAt(index, "headers"), stallAt(index, "body")]),
    stallAt(1, "drip"),
    slowButAnswering(),
  ]);
  t.diagnostic(JSON.stringify({ custodyPdnsDeadlines: verified }));
});

test("custody challenge deadlines leave the shared client unbounded and keep caller overrides and cancellation", { timeout: 60_000 }, async () => {
  const sharedClientUnaffected = async (): Promise<void> => {
    const stub = await startPowerDnsStub("stub-pdns-auth");
    stub.zones.set("other.", seedSignedZone("other.").zone);
    stub.setRequestHook(async (route) => {
      if (route === "GET config") return true;
      await delay(5_600);
      return false;
    });
    const pdns = makePdnsClient(stub.baseUrl, "stub-pdns-auth");
    try {
      const [sharedRead] = await Promise.all([
        pdns.getZone("other."),
        assert.rejects(
          () =>
            publishCustodyChallengeToPowerDns(pdns, {
              expectedZone: CUSTODY_ZONE,
              challenge: custodyChallenge(1_790_300_000, "a1"),
            }),
          isCustodyPdnsTimeout,
        ),
      ]);
      assert.equal(sharedRead.status, 200);
      assert.equal(sharedRead.data?.name, "other.");
    } finally {
      await stub.close();
    }
  };

  const overriddenMethod = async (cancel: boolean): Promise<void> => {
    const stub = await startPowerDnsStub("stub-pdns-auth");
    const caller = new AbortController();
    const callerReason = new Error("caller_cancelled");
    const routes: string[] = [];
    let callerHeader: unknown;
    stub.setRequestHook((route, res) => {
      routes.push(route);
      if (route !== "GET zone") return false;
      callerHeader = res.req.headers["x-caller"];
      if (cancel) setTimeout(() => caller.abort(callerReason), 200);
      return true;
    });
    const pdns = makePdnsClient(stub.baseUrl, "stub-pdns-auth");
    pdns.getZone = function (this: PowerDnsClient, zoneName: string) {
      return this.request(`/zones/${encodeURIComponent(zoneName)}`, {
        signal: caller.signal,
        headers: { "x-caller": "kept" },
      });
    };
    try {
      const startedAt = performance.now();
      await assert.rejects(
        () =>
          publishCustodyChallengeToPowerDns(pdns, {
            expectedZone: CUSTODY_ZONE,
            challenge: custodyChallenge(1_790_300_000, "a1"),
          }),
        (err: unknown) => (cancel ? err === callerReason : isCustodyPdnsTimeout(err)),
      );
      const elapsedMs = performance.now() - startedAt;
      assert.ok(cancel ? elapsedMs < 3_000 : elapsedMs >= 4_900 && elapsedMs < 8_000, `took ${elapsedMs}ms`);
      assert.equal(callerHeader, "kept");
      assert.deepEqual(routes, ["GET config", "GET zone"]);
    } finally {
      await stub.close();
    }
  };

  await Promise.all([sharedClientUnaffected(), overriddenMethod(true), overriddenMethod(false)]);
});

test("entrance reconcile bounds every PowerDNS call, sends nothing after expiry, and keeps caller cancellation", { timeout: 60_000 }, async () => {
  const reconcileRoutes = CUSTODY_PUBLISH_ROUTES.slice(1);
  const leaf = makeLeafX509Der({ commonName: "portal.example", dnsSans: ["portal.example"] });
  const reconcile = (pdns: PowerDnsClient) =>
    reconcileEntranceRecords(pdns, {
      hostname: "portal.example",
      ipv4Addresses: ["203.0.113.10"],
      ipv6Addresses: [],
      certs: [leaf.der],
    });

  const stallAt = async (callIndex: number): Promise<void> => {
    const label = `${callIndex + 1}:${reconcileRoutes[callIndex]}`;
    const stub = await startPowerDnsStub("stub-pdns-auth");
    stub.zones.set("example.", seedSignedZone("example.").zone);
    const routes: string[] = [];
    let disconnected: Promise<void> | undefined;
    stub.setRequestHook((route, res) => {
      if (route === "PATCH applied") return false;
      routes.push(route);
      if (routes.length !== callIndex + 1) return false;
      disconnected = new Promise((resolve) => res.once("close", () => resolve()));
      stallResponse(res, "body");
      return true;
    });
    try {
      const startedAt = performance.now();
      await assert.rejects(() => reconcile(makePdnsClient(stub.baseUrl, "stub-pdns-auth")), isCustodyPdnsTimeout, label);
      const elapsedMs = performance.now() - startedAt;
      assert.ok(elapsedMs >= 4_900 && elapsedMs < 8_000, `${label} took ${elapsedMs}ms`);
      await disconnected;
      await delay(250);
      assert.deepEqual(routes, reconcileRoutes.slice(0, callIndex + 1), label);
    } finally {
      await stub.close();
    }
  };

  const callerCancels = async (): Promise<void> => {
    const stub = await startPowerDnsStub("stub-pdns-auth");
    const caller = new AbortController();
    const callerReason = new Error("caller_cancelled");
    const routes: string[] = [];
    stub.setRequestHook((route) => {
      routes.push(route);
      setTimeout(() => caller.abort(callerReason), 200);
      return true;
    });
    const pdns = makePdnsClient(stub.baseUrl, "stub-pdns-auth");
    pdns.getZone = function (this: PowerDnsClient, zoneName: string) {
      return this.request(`/zones/${encodeURIComponent(zoneName)}`, { signal: caller.signal });
    };
    try {
      const startedAt = performance.now();
      await assert.rejects(() => reconcile(pdns), (err: unknown) => err === callerReason);
      assert.ok(performance.now() - startedAt < 3_000);
      assert.deepEqual(routes, ["GET zone"]);
    } finally {
      await stub.close();
    }
  };

  await Promise.all([...reconcileRoutes.map((_route, index) => stallAt(index)), callerCancels()]);
});

test("custody challenge PATCH timeout keeps the write-ahead journal pending so a fresh publisher recovers whether or not the PATCH landed", { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hns-custody-pdns-timeout-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const recoverAfter = async (stallRoute: "PATCH zone" | "PATCH applied"): Promise<void> => {
    const landed = stallRoute === "PATCH applied";
    const journalFile = join(dir, landed ? "landed.json" : "lost.json");
    const stub = await startPowerDnsStub("stub-pdns-auth");
    const { zone, key } = seedSignedZone(CUSTODY_ZONE);
    stub.zones.set(CUSTODY_ZONE, zone);
    let stalled = false;
    stub.setRequestHook((route) => {
      if (stalled || route !== stallRoute) return false;
      stalled = true;
      return true;
    });
    const publishFresh = (challenge: ReturnType<typeof custodyChallenge>) =>
      createPowerDnsCustodyChallengePublisher({
        pdns: makePdnsClient(stub.baseUrl, "stub-pdns-auth"),
        expectedZone: CUSTODY_ZONE,
        ...createFileCustodyChallengeJournal(journalFile, CUSTODY_ZONE),
      })(
        challenge,
        { synced: true, nameState: "CLOSED", resourceSha256: "a".repeat(64) },
        {
          mode: "retain",
          root: CUSTODY_ROOT,
          expectedNsTargets: [`ns1.${CUSTODY_ZONE}`],
          anchoredDs: [
            computeDsFromDnskey(CUSTODY_ZONE, key.dnskey, 2),
            computeDsFromDnskey(CUSTODY_ZONE, key.dnskey, 4),
          ],
        },
      );
    try {
      const first = custodyChallenge(1_790_300_100, "b2");
      await assert.rejects(() => publishFresh(first), isCustodyPdnsTimeout, stallRoute);
      assert.equal(stub.patchCalls(), landed ? 1 : 0, stallRoute);
      assert.equal(stub.rectifyCalls(), 0, stallRoute);
      assert.equal(existsSync(`${journalFile}.lock`), false, stallRoute);
      const interrupted = await readHnsCustodyChallengeJournal(journalFile, CUSTODY_ZONE);
      assert.equal(interrupted?.committed, null, stallRoute);
      assert.deepEqual(
        interrupted?.pending,
        { issuedAtSeconds: first.issuedAtSeconds, nonceHex: first.nonceHex },
        stallRoute,
      );

      const second = custodyChallenge(1_790_300_200, "c3");
      await publishFresh(second);
      assert.deepEqual(
        zone.rrsets
          .filter((rr) => rr.type === "DNSKEY" || rr.name === `_custody.${CUSTODY_ZONE}`)
          .map((rr) => rr.records.map((record) => record.content)),
        [[second.dnskeyString], [`"${second.nonceHex}"`]],
        stallRoute,
      );
      assert.equal(stub.rectifyCalls(), 1, stallRoute);
      const recovered = await readHnsCustodyChallengeJournal(journalFile, CUSTODY_ZONE);
      assert.equal(recovered?.pending, null, stallRoute);
      assert.deepEqual(
        recovered?.committed,
        { issuedAtSeconds: second.issuedAtSeconds, nonceHex: second.nonceHex },
        stallRoute,
      );
    } finally {
      await stub.close();
    }
  };

  await Promise.all([recoverAfter("PATCH zone"), recoverAfter("PATCH applied")]);
});

// The parent RPC and independent observer are synthetic. Use the real DNS wire
// servers, TLS sockets, hosted publisher proof and controller commitment.
test("registrar Handshake readback requires fresh independent delegation and the challenged TLS peers", async (t) => {
  const { createServer } = await import("node:https");
  const { connect } = await import("node:tls");
  const { readFile } = await import("node:fs/promises");
  const { sharedLeaf } = await import("./fixtures/shared-ingress.ts");
  const { hostedFixture } = await import("./fixtures/hosted-community-enrollment.ts");
  const { verifyHostedInstallation } = await import("../services/hosted-community-enrollment.ts");
  const { createHnsInstallationReader } = await import("../deploy/linux/hns-installation-reader.ts");

  const f = await hostedFixture();
  t.after(() => f.close());
  const { e, registrationAuth } = await f.prepare(await f.invite());
  const verify = (readInstallation: typeof fetch, commitment = registrationAuth.installationCommitment) =>
    verifyHostedInstallation({ ...f.runtime, readInstallation }, e, commitment);
  const site = f.runtime.readInstallation!;
  await verify(site);

  const hostname = "community.example", zone = "example.", ns = "ns1.example.";
  const dir = mkdtempSync(join(tmpdir(), "registrar-reader-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const leaf = await sharedLeaf(dir, "DNS:" + hostname, hostname);
  const cert = await readFile(leaf.tlsCertFile), key = await readFile(leaf.tlsKeyFile);
  const pin = leaf.allowedSpkiSha256[0]!;
  const ports = new Map<string, number>();
  const requests: string[] = [];
  let conflict = false, replay = false, saved = "", cached = false, redirect = false;
  for (const address of ["127.0.0.1", "::1"]) {
    const server = createServer({ cert, key }, async (req, res) => {
      const url = new URL(req.url!, e.plan.config.app.origin);
      assert.equal(req.method, "GET");
      assert.equal(req.headers.host, hostname);
      assert.equal(req.headers.accept, "application/json");
      assert.equal(req.headers["cache-control"], "no-store");
      assert.equal(url.pathname, "/.well-known/pirate-community.json");
      assert.equal(url.searchParams.get("enrollmentId"), e.id);
      assert.equal(url.searchParams.get("communityId"), e.plan.profile.communityId);
      assert.equal(url.searchParams.get("installationId"), e.plan.profile.installationId);
      assert.match(url.searchParams.get("nonce")!, /^0x[a-f0-9]{64}$/);
      requests.push(url.href);
      const response = await site(url.href);
      const body = await response.text();
      if (!saved) saved = body;
      if (cached) res.setHeader("Age", "1");
      if (redirect) res.setHeader("Location", "/other");
      res.writeHead(redirect ? 302 : response.status, Object.fromEntries(response.headers));
      res.end(replay ? saved : conflict && address === "::1" ? "{}" : body);
    });
    server.listen(0, address);
    await once(server, "listening");
    t.after(() => { server.closeAllConnections(); server.close(); });
    const bound = server.address();
    assert.ok(bound && typeof bound === "object");
    ports.set(address, bound.port);
  }

  const signing = makeDnssecP256Key();
  const ds = computeDsFromDnskey(zone, signing.dnskey, 2);
  const records: import("../packages/community-names/hns-custody-verifier.ts").HsdResource["records"] = [
    { type: "NS", ns }, { type: "DS", ...ds },
  ];
  const rrsets = new Map<string, { name: string; type: number; ttl: number; rdatas: Uint8Array[] }>();
  function put(name: string, type: number, data: Uint8Array) {
    rrsets.set(name + "|" + type, { name, type, ttl: 300, rdatas: [data] });
  }
  const types = DNS_TYPE_CODES;
  put(zone, types.DNSKEY, dnskeyRdataBytes(signing.dnskey));
  put(zone, types.NS, encodeName(ns));
  put(zone, types.SOA, encodeSoaRdata(ns, "hostmaster.example.", 42));
  put(hostname + ".", types.A, encodeA("127.0.0.1"));
  put(hostname + ".", types.AAAA, encodeAAAA("::1"));
  const owner = "_443._tcp." + hostname + ".";
  put(owner, types.TLSA, encodeTlsaRdata(3, 1, 1, pin));
  const nowSeconds = Math.floor(Date.now() / 1000);
  const aaaaDenial: { owner: string; nsec?: Uint8Array } = { owner: hostname + "." };
  const zoneOptions = { zone, key: signing, nowSeconds, rrsets, aaaaDenial };
  const dns = await startSignedWireServer(zoneOptions);
  t.after(dns.close);
  const hash = "a".repeat(64);
  let time = nowSeconds;
  const height = 100;
  let tip = hash;
  const input: Parameters<typeof createHnsInstallationReader>[0] = {
    hostname, ipv4: "127.0.0.1", ipv6: "::1", spkiSha256: pin,
    authorities: [{ ns, host: dns.host, port: dns.port }],
    candidateLeafPem: cert.toString(),
    nodeUrl: "https://node.invalid", maxHeaderAgeSeconds: 600,
    async rpc(_url, init) {
      const { method, params } = JSON.parse(String(init?.body));
      if (method === "getnameinfo" || method === "getnameresource") assert.deepEqual(params, ["example", true]);
      const results: Record<string, unknown> = {
        getblockchaininfo: { chain: "main", blocks: height, bestblockhash: tip, verificationprogress: 1 },
        getblockheader: { height, hash: tip, time },
        getnameinfo: { info: { state: "CLOSED" } },
        getnameresource: { records },
      };
      assert.ok(Object.hasOwn(results, method));
      return Response.json({ result: results[method] });
    },
    async readIndependent(request) {
      return {
        request, hostname, observedAtMs: Date.now(), chainHeight: 100, bestBlockHash: hash,
        blockTimeSeconds: time, resource: { records: structuredClone(records) },
      };
    },
    connectTls(options) {
      assert.equal(options.servername, hostname);
      assert.equal(options.port, 443);
      assert.ok(ports.has(options.host));
      return connect({ ...options, port: ports.get(options.host)! });
    },
  };
  const reader = createHnsInstallationReader(input);
  const refused = (read = reader) => assert.rejects(verify(read), /installation_https_unavailable/);
  await refused(createHnsInstallationReader({ ...input, readIndependent: async () => undefined }));
  for (const changed of [
    { hostname: "other.example" }, { chainHeight: 99 }, { bestBlockHash: "b".repeat(64) },
    { observedAtMs: nowSeconds * 1000 - 1000 }, { observedAtMs: Date.now() + 60_000 },
    { resource: { records: [] } },
  ]) {
    await refused(createHnsInstallationReader({ ...input, async readIndependent(request) {
      return { ...(await input.readIndependent(request))!, ...changed };
    } }));
  }
  await refused(createHnsInstallationReader({ ...input, async readIndependent(request) {
    return input.readIndependent({ ...request });
  } }));
  time -= 601;
  await refused();
  time = nowSeconds;

  records[1] = { type: "DS", ...ds, digest: "0".repeat(64) };
  await refused();
  records[1] = { type: "DS", ...ds };
  dns.faults.tamperRrsigType = types.A;
  await refused();
  delete dns.faults.tamperRrsigType;
  dns.faults.expireRrsigType = types.TLSA;
  await refused();
  delete dns.faults.expireRrsigType;
  rrsets.delete(hostname + ".|" + types.AAAA);
  await refused();
  put(hostname + ".", types.AAAA, encodeAAAA("::1"));
  put(hostname + ".", types.A, encodeA("127.0.0.2"));
  await refused();
  put(hostname + ".", types.A, encodeA("127.0.0.1"));
  const wrongPin = "c".repeat(64);
  put(owner, types.TLSA, encodeTlsaRdata(3, 1, 1, wrongPin));
  // Even a TLS connector that accepts the peer cannot substitute a different key.
  await refused(createHnsInstallationReader({ ...input, candidateLeafPem: undefined, spkiSha256: wrongPin,
    connectTls(options) {
      return input.connectTls({ ...options, ca: cert.toString() });
    },
  }));
  put(owner, types.TLSA, encodeTlsaRdata(3, 1, 1, pin));
  assert.equal(requests.length, 0);

  await verify(reader);
  assert.equal(requests.length, 2);
  assert.equal(requests[0], requests[1]);
  await t.test("the same IPv6 peer may use expanded notation, a different address cannot", async () => {
    const expanded = "0:0:0:0:0:0:0:1";
    ports.set(expanded, ports.get("::1")!);
    await verify(createHnsInstallationReader({ ...input, ipv6: expanded }));
    assert.equal(requests.length, 4);
    put(hostname + ".", types.AAAA, encodeAAAA("::2"));
    try {
      // Deliver the same valid certificate from ::1 when ::2 was required.
      ports.set("::2", ports.get("::1")!);
      await refused(createHnsInstallationReader({ ...input, ipv6: "::2", connectTls(options) {
        return input.connectTls({ ...options, host: options.host === "::2" ? "::1" : options.host });
      } }));
    } finally {
      put(hostname + ".", types.AAAA, encodeAAAA("::1"));
    }
  });

  for (const failure of ["caller cancellation", "one malformed TCP answer", "reader deadline"]) {
    await t.test(failure + " closes all outstanding DNS sockets", async (t) => {
      const open = new Set<import("node:net").Socket>();
      const udpPorts = new Set<number>();
      dns.faults.stall = { open, udpPorts };
      t.after(() => {
        delete dns.faults.stall;
        for (const socket of open) socket.destroy();
      });
      const pending = createHnsInstallationReader(input);
      const stop = new AbortController();
      const start = Date.now();
      const result = refused((url, init) => pending(url, { ...init, signal: stop.signal }));
      const until = Date.now() + 2000;
      while ((open.size < 6 || udpPorts.size < 6) && Date.now() < until) await delay(10);
      assert.equal(open.size, 6);
      assert.equal(udpPorts.size, 6);
      if (failure === "caller cancellation") stop.abort();
      if (failure === "one malformed TCP answer") [...open][0]!.write(Buffer.alloc(2));
      await result;
      if (failure === "reader deadline") {
        assert.ok(Date.now() - start >= 9900 && Date.now() - start < 12000);
        assert.equal(stop.signal.aborted, false);
      }
      const end = Date.now() + 1000;
      while (open.size && Date.now() < end) await delay(10);
      assert.equal(open.size, 0);
      // A silent UDP peer sees no FIN. Reclaim each query's local port.
      for (const port of udpPorts) {
        const probe = dgram.createSocket("udp4");
        probe.bind(port);
        await once(probe, "listening");
        probe.close();
      }
      if (failure === "reader deadline") {
        delete dns.faults.stall;
        await verify(pending);
      }
    });
  }
  await refused(createHnsInstallationReader({ ...input, connectTls(options) {
    tip = "b".repeat(64);
    return input.connectTls(options);
  } }));
  tip = hash;
  cached = true;
  await refused();
  cached = false;
  redirect = true;
  await refused();
  redirect = false;
  replay = true;
  await assert.rejects(verify(reader), /installation_proof_invalid/);
  replay = false;
  conflict = true;
  await refused();
  conflict = false;
  await assert.rejects(verify(reader, { ...registrationAuth.installationCommitment, generation: 2 }),
    /installation_plan_commitment_mismatch/);
  const controller = new AbortController();
  const stalled = createHnsInstallationReader({ ...input, readIndependent: () => {
    controller.abort();
    return new Promise<never>(() => {});
  } });
  await refused((url, init) => stalled(url, { ...init, signal: controller.signal }));
  // Glue describes the authority. Only the signed denial permits IPv4-only HTTPS.
  records[0] = { type: "GLUE4", ns: "NS1.Example", address: dns.host };
  const single = createHnsInstallationReader({ ...input, ipv6: undefined });
  const before = requests.length;
  await refused(single);
  rrsets.delete(hostname + ".|" + types.AAAA);
  await refused(single);
  // The TLSA owner follows the host in this minimal signed zone.
  const bitmap = Buffer.from([0, 6, 0x40, 0, 0, 0, 0, 3]);
  const denial = Buffer.concat([encodeName(owner), bitmap]);
  aaaaDenial.nsec = Buffer.concat([encodeName("_443._tcp.community.invalid."), bitmap]);
  await refused(single);
  const contradictory = Buffer.from(denial);
  contradictory[contradictory.length - 3] = 8; // signed bitmap includes AAAA
  aaaaDenial.nsec = contradictory;
  await refused(single);
  aaaaDenial.nsec = denial;
  dns.faults.tamperRrsigType = 47;
  await refused(single);
  delete dns.faults.tamperRrsigType;
  put(zone, types.NS, encodeName("other.example."));
  await refused(single);
  put(zone, types.NS, encodeName(ns));
  assert.equal(requests.length, before);
  await refused(createHnsInstallationReader({ ...input, ipv6: undefined, candidateLeafPem: undefined }));
  assert.equal(requests.length, before);
  await verify(single);
  assert.equal(requests.length, before + 1);

  records[0] = { type: "GLUE4", ns, address: "127.0.0.2" };
  dns.clearQueried();
  await refused(single);
  assert.equal(dns.queried.length, 0);
  records[0] = { type: "GLUE4", ns, address: dns.host };

  // Both authorities must agree even though the site has only an A record.
  const dns6 = await startSignedWireServer({ ...zoneOptions, ipv6: true });
  t.after(dns6.close);
  records.push({ type: "GLUE6", ns, address: "::1" });
  await refused(single);
  const both = createHnsInstallationReader({ ...input, ipv6: undefined,
    authorities: [...input.authorities, { ns, host: dns6.host, port: dns6.port }],
  });
  await verify(both);
  assert.equal(requests.length, before + 2);
  dns6.faults.tamperRrsigType = types.NS;
  await refused(both);
  assert.equal(requests.length, before + 2);
  assert.equal(f.state.registrarSignatures, 0);
  assert.equal(f.state.sendCount, 0);

  // Extend the named registration control from 21abd83cf with two HTTP
  // listeners. Neither endpoint is part of the site's startup configuration.
  await t.test("hosted redeem refuses a differing or unavailable second observation before registering once", async (t) => {
    const { createHostedEnrollmentService } = await import("../services/hosted-community-enrollment.ts");
    const { allOperations, loadEnrollment } = await import("../packages/community/hosted-enrollment-store.ts");
    const { createRegistrarHnsReader } = await import("../deploy/linux/hns-installation-reader.ts");
    const { ingressFixture } = await import("./fixtures/linux-web2-installation.ts");
    const { retainPublicIngress, startPublicIngress } = await import("../deploy/linux/public-ingress.ts");
    delete dns6.faults.tamperRrsigType;
    const faults: string[] = [];
    const older = nowSeconds - 1200;
    const lag = "b".repeat(64);
    const gate = Promise.withResolvers<void>();
    const serviceGate = Promise.withResolvers<void>();
    async function source(address: string) {
      const credential = randomBytes(24).toString("hex");
      const expected = "Basic " + Buffer.from("x:" + credential).toString("base64");
      const state = {
        tip: hash, time: older as number | undefined, records: structuredClone(records),
        calls: 0, tipCalls: 0, mode: "ok", stalled: false, closed: false,
      };
      const server = createHttpServer(async (req, res) => {
        state.calls++;
        let body = "";
        for await (const chunk of req) body += chunk;
        if (req.method !== "POST" || req.url !== "/rpc" || req.headers.authorization !== expected ||
          req.headers["content-type"] !== "application/json" || !/no-cache|no-store/.test(req.headers["cache-control"] ?? "")) {
          faults.push("unexpected request");
          res.writeHead(403).end();
          return;
        }
        if (state.mode === "hold") await gate.promise;
        if (state.mode === "service hold") await serviceGate.promise;
        if (state.mode === "redirect") return res.writeHead(307, { Location: "/other" }).end();
        if (state.mode === "down") return res.writeHead(503).end("unavailable");
        if (state.mode === "stall") {
          state.stalled = true;
          res.on("close", () => { state.closed = true; });
          return;
        }
        const tip = state.mode === "catch-up" && state.tipCalls < 2 ? lag : state.tip;
        const transcript = [
          ["getblockchaininfo", [], { chain: "main", blocks: height, bestblockhash: tip, verificationprogress: 1 }],
          ["getblockheader", [tip, true], { height, hash: tip, time: state.time }],
          ["getnameinfo", ["example", true], { info: state.mode === "absent" ? null : { state: "CLOSED" } }],
          ["getnameresource", ["example", true], { records: state.records }],
        ] as const;
        const entry = transcript.find(([method, params]) => body === JSON.stringify({ method, params }));
        if (!entry) faults.push("unexpected RPC body");
        if (entry?.[0] === "getblockchaininfo") state.tipCalls++;
        res.end(JSON.stringify({ result: entry?.[2], error: null }));
      });
      server.listen(0, address);
      await once(server, "listening");
      t.after(() => { server.closeAllConnections(); server.close(); });
      const bound = server.address();
      assert.ok(bound && typeof bound === "object");
      const nodeUrl = "http://" + (address === "::1" ? "[::1]" : address) + ":" + bound.port + "/rpc";
      return { config: { nodeUrl, credential }, state };
    }
    const a = await source("127.0.0.1"), b = await source("::1");
    const options = {
      hostname, ipv4: input.ipv4, spkiSha256: pin, candidateLeafPem: input.candidateLeafPem,
      authorities: [...input.authorities, { ns, host: dns6.host, port: dns6.port }],
      connectTls: input.connectTls, primary: a.config, secondary: b.config,
    };
    const readInstallation = createRegistrarHnsReader(options);
    for (const secondary of [
      { ...b.config, nodeUrl: a.config.nodeUrl },
      { ...b.config, nodeUrl: a.config.nodeUrl + "/other" },
      { ...b.config, nodeUrl: "https://127.0.0.1:443/" },
      { ...b.config, nodeUrl: "https://community.example./" },
      { ...b.config, credential: " " + a.config.credential + "\n" },
      { ...b.config, credential: " " },
    ]) assert.throws(() => createRegistrarHnsReader({ ...options, secondary }), /^Error: hns_reader_config_invalid$/);
    assert.throws(() => createRegistrarHnsReader({ ...options, maxHeaderAgeSeconds: 0 }), /hns_reader_config_invalid/);

    let handler = createHostedEnrollmentService({ ...f.runtime, readInstallation });
    const redeem = () => f.post("/redeem", registrationAuth, handler);
    const calls = () => a.state.calls + b.state.calls;
    const siteCalls = requests.length;
    const savedPlan = await loadEnrollment(f.db, e.id);
    const web = await ingressFixture();
    let edge: Awaited<ReturnType<typeof startPublicIngress>> | undefined;
    t.after(async () => { try { await edge?.stop(); } finally { await web.close(); } });
    web.setCommunityResponse(200, e.plan.profile.communityId);
    b.state.mode = "down";
    await retainPublicIngress(web.ingress, web.lease);
    edge = await startPublicIngress(web.ingress, web.lease, () => web.lease.assertHeld());
    await web.ready();
    const serving = async () => {
      const response = await web.call("/api/public/community");
      assert.equal(response.status, 200);
      assert.equal(JSON.parse(response.body).communityId, e.plan.profile.communityId);
    };
    await serving();
    assert.equal(calls(), 0);
    const unavailable = async () => {
      const count = b.state.calls;
      assert.deepEqual(await redeem(), { status: 503, body: { error: "installation_https_unavailable" } });
      assert.ok(b.state.calls > count);
      assert.equal(requests.length, siteCalls);
      assert.equal(f.state.registrarSignatures, 0);
      assert.equal(f.state.sendCount, 0);
      assert.deepEqual(await allOperations(f.db, e.id), []);
      // Redemption itself precedes the gate. The saved plan must survive it.
      assert.deepEqual(await loadEnrollment(f.db, e.id), savedPlan);
      const before = calls();
      await serving();
      assert.equal(calls(), before);
    };
    await unavailable();
    b.state.mode = "redirect";
    await unavailable();
    b.state.mode = "ok";
    b.state.time = undefined;
    await unavailable();
    b.state.time = nowSeconds - 7200;
    await unavailable();
    b.state.time = older;
    await refused(createRegistrarHnsReader({ ...options, maxHeaderAgeSeconds: 600 }));
    b.state.records.reverse();
    await unavailable();
    b.state.records.reverse();
    b.state.tip = lag;
    const skew = b.state.tipCalls;
    await unavailable();
    assert.ok(b.state.tipCalls >= skew + 4);
    b.state.tip = hash;
    b.state.mode = "stall";
    const stop = new AbortController();
    const stopped = refused((url, init) => readInstallation(url, { ...init, signal: stop.signal }));
    const until = Date.now() + 2000;
    while (!b.state.closed && Date.now() < until) {
      await delay(20);
      if (b.state.stalled) stop.abort();
    }
    stop.abort();
    await stopped;
    assert.ok(b.state.closed);
    assert.equal(requests.length, siteCalls);
    assert.deepEqual(faults, []);

    const { verifierWire } = await import("./fixtures/hns-verifier.ts");
    const challenge = requests.at(-1)!;
    b.state.mode = "ok";
    await t.test("unfinished bodies leave authenticated check slots free and time out separately", async t => {
      const wire = await verifierWire(t, dir, options, challenge);
      const first = await wire.partial(), second = await wire.partial();
      assert.equal(await wire.send(), 200);
      assert.ok(!first.destroyed && !second.destroyed);
      const third = await wire.partial(), fourth = await wire.partial();
      const count = calls();
      assert.equal(await wire.send(), 503);
      assert.equal(calls(), count);
      const waiting = [first, second, third, fourth];
      const until = Date.now() + 3500;
      while (waiting.some(req => !req.destroyed) && Date.now() < until) await delay(20);
      assert.ok(waiting.every(req => req.destroyed));
      assert.equal(await wire.send(), 200);
    });

    await t.test("two active checks refuse a third without consuming its ID, then recover", async t => {
      const wire = await verifierWire(t, dir, options, challenge);
      const before = b.state.calls;
      b.state.mode = "hold";
      const pair = Promise.all([wire.send(), wire.send()]);
      const issuedAt = Date.now(), id = randomBytes(32).toString("hex");
      try {
        const until = Date.now() + 2000;
        while (b.state.calls < before + 2 && Date.now() < until) await delay(10);
        assert.equal(b.state.calls, before + 2);
        assert.equal(await wire.send(issuedAt, id), 503);
        assert.equal(b.state.calls, before + 2);
      } finally {
        b.state.mode = "ok";
        gate.resolve();
        assert.deepEqual(await pair, [200, 200]);
      }
      assert.equal(await wire.send(issuedAt, id), 200);
    });

    await t.test("one second of clock offset either way, bounded admission and replay retention", async t => {
      const wire = await verifierWire(t, dir, options, challenge);
      const now = Date.now();
      t.mock.timers.enable({ apis: ["Date"], now });
      const id = randomBytes(32).toString("hex");
      assert.equal(await wire.send(now - 1000), 200);
      assert.equal(await wire.send(now + 1000, id), 200);
      const before = calls();
      assert.equal(await wire.send(now + 1001), 403);
      assert.equal(await wire.send(now - 11000), 403);
      t.mock.timers.tick(11500);
      assert.equal(await wire.send(now + 1000, id), 403);
      assert.equal(await wire.send(Date.now(), id), 403);
      assert.equal(calls(), before);
      t.mock.timers.tick(500);
      assert.equal(await wire.send(now + 1000, id), 403);
      assert.equal(await wire.send(Date.now(), id), 200);
    });

    await t.test("full ID table keeps earlier refusals until expiry and admits fresh checks afterward", async t => {
      const wire = await verifierWire(t, dir, options, challenge);
      const now = Date.now();
      t.mock.timers.enable({ apis: ["Date"], now });
      const first = randomBytes(32).toString("hex"), last = randomBytes(32).toString("hex");
      // Failed reads consume IDs too. Keep both validators offline while filling.
      a.state.mode = b.state.mode = "down";
      try {
        assert.equal(await wire.send(now, first), 503);
        for (let i = 1; i < 1023; i++) assert.equal(await wire.send(), 503);
        assert.equal(await wire.send(now, last), 503);
      } finally {
        a.state.mode = b.state.mode = "ok";
      }
      assert.equal(await wire.send(now, first), 403);
      assert.equal(await wire.send(now, last), 403);
      assert.equal(await wire.send(), 503);
      t.mock.timers.tick(11000);
      assert.equal(await wire.send(now, first), 403);
      assert.equal(await wire.send(Date.now(), first), 200);
    });

    await t.test("restart loses duplicate IDs but an unexpired repeat must read the site again", async t => {
      const wire = await verifierWire(t, dir, options, challenge);
      const now = Date.now(), id = randomBytes(32).toString("hex");
      const before = requests.length;
      assert.equal(await wire.send(now, id), 200);
      assert.equal(await wire.send(now, id), 403);
      assert.equal(requests.length, before + 1);
      await wire.restart();
      assert.equal(await wire.send(now, id), 200);
      assert.equal(requests.length, before + 2);
      assert.equal(await wire.send(now, id), 403);
    });

    await t.test("private verifier admits only the registrar under public load and bounds each site and the machine", async t => {
      const { privateVerifier } = await import("./fixtures/private-verifier.ts");
      const service = await privateVerifier(t, dir, options, challenge);
      await t.test("the private reply authenticates the actual challenge peer and leaf", async () => {
        const { observedPeer } = await import("../services/hns-verifier-client.ts");
        const reply = await service.read(challenge, { method: "GET", cache: "no-store", redirect: "manual",
          signal: AbortSignal.timeout(10000) });
        assert.deepEqual(observedPeer(reply), { ipv4: "127.0.0.1", ipv6: null, spkiSha256: pin });
        assert.equal(observedPeer(new Response(await reply.text(), { headers: reply.headers })), undefined);
      });
      const start = requests.length;
      const initial = calls();
      await t.test("an ordinary origin needs no table row and keeps the exact direct challenge", async () => {
        let sent = 0;
        const ordinary: typeof fetch = (url, init) => {
          sent++;
          assert.equal(String(url).split("&nonce=")[0], challenge.split("&nonce=")[0]);
          assert.deepEqual(init, { method: "GET", cache: "no-store", redirect: "manual",
            headers: { accept: "application/json" }, signal: init?.signal });
          return site(url, init);
        };
        await verify(service.empty(ordinary));
        await verify(service.unlisted(ordinary));
        assert.equal(sent, 2);
        assert.equal(calls(), initial);
      });
      await t.test("an unlisted Handshake-only installation still fails ordinary public resolution", async () => {
        let attempted = 0;
        // Simulate an origin published only in Handshake, absent from public DNS.
        const unresolved: typeof fetch = async () => { attempted++; throw new TypeError("fetch failed"); };
        const noRoute = createHostedEnrollmentService({ ...f.runtime, readInstallation: service.unlisted(unresolved) });
        assert.deepEqual(await f.post("/redeem", registrationAuth, noRoute),
          { status: 503, body: { error: "installation_https_unavailable" } });
        assert.equal(attempted, 1);
        assert.equal(calls(), initial);
        assert.equal(f.state.registrarSignatures, 0);
        assert.equal(f.state.sendCount, 0);
        assert.deepEqual(await allOperations(f.db, e.id), []);
      });
      await service.refuseStrangers();
      assert.equal(calls(), initial);
      await verify(service.worker);
      assert.equal(requests.length, start + 1);
      service.checkPublicLoad();

      const retry = (readInstallation: typeof fetch) => f.post("/redeem", registrationAuth,
        createHostedEnrollmentService({ ...f.runtime, readInstallation }));
      const refusal = async (error: string, transport = service.read) => {
        assert.deepEqual(await retry(transport), { status: 503, body: { error } });
        assert.equal(f.state.registrarSignatures, 0);
        assert.equal(f.state.sendCount, 0);
        assert.equal(requests.length, start + 1);
        assert.deepEqual(await allOperations(f.db, e.id), []);
      };
      const prior = calls();
      for (const missing of service.missing) await refusal("hns_verifier_unavailable", missing);
      assert.equal(service.directCalls(), 0);
      assert.equal(calls(), prior);
      b.state.mode = "down";
      await refusal("hns_verifier_unavailable");
      b.state.mode = "ok";
      b.state.records.reverse();
      try { await refusal("hns_sources_disagree"); }
      finally { b.state.records.reverse(); }
      b.state.mode = "absent";
      await refusal("hns_sources_disagree");
      a.state.mode = "absent";
      await refusal("hns_name_missing");
      a.state.mode = "ok";
      b.state.mode = "service hold";
      const blocked = b.state.calls;
      const pending = [service.check(), service.check()];
      const arrived = async (n: number) => {
        const end = Date.now() + 2500;
        while (b.state.calls < blocked + n && Date.now() < end) await delay(10);
        assert.equal(b.state.calls, blocked + n);
      };
      try {
        await arrived(2);
        await refusal("hns_verifier_busy");
        pending.push(service.checkOther());
        await arrived(3);
        assert.equal(await service.checkOther(), "hns_verifier_busy");
        assert.equal(b.state.calls, blocked + 3);
      } finally {
        b.state.mode = "ok";
        serviceGate.resolve();
        await Promise.allSettled(pending);
      }
      // The second name has no records on these authorities.
      assert.deepEqual(await Promise.all(pending), ["ok", "ok", "hns_name_missing"]);
      await verify(service.read);
      assert.equal(requests.length, start + 4);
      // An origin row selects transport only. A valid reply for the site
      // cannot authorize a different installation commitment.
      await assert.rejects(verify(service.read, { ...registrationAuth.installationCommitment, generation: 2 }),
        /installation_plan_commitment_mismatch/);
      assert.equal(f.state.registrarSignatures, 0);
      assert.equal(f.state.sendCount, 0);
      assert.deepEqual(faults, []);
    });

    await t.test("workerd checks a fresh authenticated answer before the existing approval gate", async () => {
      const { verifierFixture } = await import("./fixtures/hns-verifier.ts");
      const { state, read, installationTransport } = await verifierFixture(t, dir, options);
      b.state.mode = "ok";
      const direct: typeof fetch = (url, init) => {
        assert.equal(String(url).split("&nonce=")[0],
          e.plan.config.app.origin + "/.well-known/pirate-community.json?enrollmentId=" + e.id +
          "&communityId=" + e.plan.profile.communityId + "&installationId=" + e.plan.profile.installationId);
        assert.deepEqual(init, { method: "GET", cache: "no-store", redirect: "manual",
          headers: { accept: "application/json" }, signal: init?.signal });
        return site(url, init);
      };
      const web2 = installationTransport({ kind: "web2" }, direct);
      assert.equal(web2, direct);
      await verify(web2);
      assert.equal(state.requests, 0);

      const throughWorker = createHostedEnrollmentService({ ...f.runtime, readInstallation: read });
      const retry = () => f.post("/redeem", registrationAuth, throughWorker);
      const count = calls();
      state.mode = "away";
      assert.deepEqual(await retry(), { status: 503, body: { error: "installation_https_unavailable" } });
      assert.equal(state.requests, 1);
      state.mode = "alter request";
      await refused(read);
      assert.equal(state.status, 403);
      assert.equal(calls(), count);
      assert.deepEqual(await allOperations(f.db, e.id), []);
      assert.deepEqual(await loadEnrollment(f.db, e.id), savedPlan);

      state.mode = "save";
      await verify(read);
      const same = requests.at(-1)!;
      state.mode = "repeat";
      assert.equal((await read(same)).status, 503);
      await refused(read);
      state.mode = "ok";
      const n = state.requests;
      assert.equal((await read(same.replace(hostname, "other.example"))).status, 503);
      assert.equal(state.requests, n);
      for (state.mode of ["alter answer", "foreign", "late"]) {
        await refused(read);
        assert.equal(state.status, 200);
      }
      state.mode = "ok";
      replay = true;
      try { await assert.rejects(verify(read), /installation_proof_invalid/); }
      finally { replay = false; }
      await assert.rejects(verify(read, { ...registrationAuth.installationCommitment, generation: 2 }),
        /installation_plan_commitment_mismatch/);
      assert.equal(f.state.registrarSignatures, 0);
      assert.equal(f.state.sendCount, 0);
      assert.equal(state.unexpected, 0);
      handler = throughWorker;
    });

    const beforeRetry = requests.length;
    b.state.mode = "catch-up";
    a.state.tipCalls = b.state.tipCalls = 0;
    assert.equal((await redeem()).status, 200);
    assert.equal(b.state.tipCalls, 4);
    assert.equal(a.state.tipCalls, 6);
    assert.deepEqual(faults, []);
    assert.equal(requests.length, beforeRetry + 1);
    assert.equal(f.state.registrarSignatures, 1);
    assert.equal(f.state.sendCount, 1);
    await f.mine();
    assert.equal((await redeem()).status, 200);
    assert.equal(f.state.registrarSignatures, 1);
    assert.equal(f.state.sendCount, 1);
    const operations = await allOperations(f.db, e.id);
    assert.deepEqual(operations.map(op => [op.kind, op.state]), [["registration", "consumed"]]);
  });
});
