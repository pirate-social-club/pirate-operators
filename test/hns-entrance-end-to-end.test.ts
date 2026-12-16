// Real end-to-end Handshake entrance join tests:
// pinned Caddy 2.11.9 + loopback PowerDNS API synced live into a loopback
// UDP+TCP DNSSEC-signed wire server + live loopback HTTPS destination origin.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  generateKeyPairSync,
  sign as cryptoSign,
  X509Certificate,
  type KeyObject,
} from "node:crypto";
import dgram from "node:dgram";
import { once } from "node:events";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  writeFile,
} from "node:fs/promises";
import {
  createServer as createHttpServer,
  type Server as HttpServer,
} from "node:http";
import { createServer as createHttpsServer } from "node:https";
import {
  createConnection,
  createServer as createTcpServer,
  Server as TcpServer,
} from "node:net";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { Hex } from "viem";
import {
  acquireOperation,
  hash,
  processIdentity,
} from "../deploy/linux/backend-state.ts";
import {
  assertEntrancePortAvailable,
  HNS_ENTRANCE_E2E_RECEIPT_SCHEMA,
  HnsEntranceJoinError,
  reconcileAndVerifyHnsEntrance,
  startAndVerifyHnsEntrance,
  stopAndVerifyHnsEntranceReleased,
  verifyCustodyEvidenceForParentDs,
  verifyJoinedHnsEntrance,
} from "../deploy/linux/hns-entrance-join.ts";
import {
  spkiSha256OfCertificate,
  type HnsRedirectEntrance,
} from "../deploy/linux/hns-redirect-entrance.ts";
import {
  HNS_ENTRANCE_PLAN_SCHEMA,
  parseHnsEntrancePlan,
  runHnsEntranceCli,
} from "../harness/hns-entrance-cli.ts";
import {
  deriveCustodyChallengeDnskey,
  verifyNonExportCustodyProof,
  type CommittedUpdateDiffInput,
  type CustodyRrsigInput,
  type HsdResource,
  type VerifyCustodyProofInput,
} from "../packages/community-names/hns-custody-verifier.ts";
import {
  buildRrsigSignedData,
  computeDnskeyTag,
  computeDsFromDnskey,
  dnskeyRdataBytes,
  formatDsString,
  type DnskeyRecord,
  type DsRecord,
} from "../packages/community-names/hns-ds-lifecycle.ts";
import { parseTlsaString } from "../packages/community-names/hns-entrance-records.ts";
import { DNS_TYPE_CODES } from "../packages/community-names/hns-regtest-dns.ts";
import {
  PowerDnsClient,
  type PowerDnsCryptokey,
} from "../packages/community-names/pirate-zone-publisher.ts";
import {
  encodeA,
  encodeAAAA,
  encodeName,
} from "../packages/community-names/v4-codec.ts";
import { allocateDistinctLoopbackPorts } from "./fixtures/distinct-loopback-ports.ts";

const execute = promisify(execFile);

function makePdnsClient(apiBaseUrl: string, authValue: string): PowerDnsClient {
  return new PowerDnsClient({ apiBaseUrl, apiKey: authValue });
}

function makeTempBase(): Promise<string> {
  const parent = process.env.TMPDIR;
  assert(parent, "explicit_owned_TMPDIR_required");
  return realpath(parent).then((resolved) =>
    mkdtemp(join(resolved, "hns-e2e-join-")),
  );
}

async function generateLeafCert(
  dir: string,
  name: string,
  hostname: string,
) {
  const leafKeyFile = join(dir, `${name}-leaf.key`);
  const leafCertFile = join(dir, `${name}-leaf.pem`);
  await execute(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-days",
      "1",
      "-subj",
      `/CN=${hostname}`,
      "-addext",
      `subjectAltName=DNS:${hostname}`,
      "-addext",
      "basicConstraints=critical,CA:FALSE",
      "-addext",
      "keyUsage=critical,digitalSignature",
      "-addext",
      "extendedKeyUsage=serverAuth",
      "-keyout",
      leafKeyFile,
      "-out",
      leafCertFile,
    ],
    { timeout: 10000, maxBuffer: 65536 },
  );
  await chmod(leafKeyFile, 0o600);
  const key = await readFile(leafKeyFile);
  const cert = await readFile(leafCertFile);
  const x509 = new X509Certificate(cert);
  return {
    leafKeyFile,
    leafCertFile,
    key,
    cert,
    certSha256: hash(cert),
    spkiSha256: spkiSha256OfCertificate(x509),
  };
}

// --- Dynamic P-256 DNSSEC + Live PowerDNS-synced UDP+TCP wire server ---

function makeDnssecP256Key(): {
  dnskey: DnskeyRecord;
  keyTag: number;
  signingKey: KeyObject;
} {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = pair.publicKey.export({ format: "jwk" }) as {
    x: string;
    y: string;
  };
  const raw = Buffer.concat([
    Buffer.from(jwk.x, "base64url"),
    Buffer.from(jwk.y, "base64url"),
  ]);
  const dnskey: DnskeyRecord = {
    flags: 257,
    protocol: 3,
    algorithm: 13,
    publicKeyBase64: raw.toString("base64"),
  };
  return { dnskey, keyTag: computeDnskeyTag(dnskey), signingKey: pair.privateKey };
}

function encodeSoaContent(content: string): Uint8Array {
  const parts = content.trim().split(/\s+/);
  assert.equal(parts.length, 7, "invalid_stub_soa_content");
  const m = encodeName(parts[0]!);
  const r = encodeName(parts[1]!);
  const timers = new Uint8Array(20);
  const view = new DataView(timers.buffer);
  view.setUint32(0, Number(parts[2]!));
  view.setUint32(4, Number(parts[3]!));
  view.setUint32(8, Number(parts[4]!));
  view.setUint32(12, Number(parts[5]!));
  view.setUint32(16, Number(parts[6]!));
  return new Uint8Array(Buffer.concat([m, r, timers]));
}

function encodeTlsaContent(content: string): Uint8Array {
  const parsed = parseTlsaString(content);
  const digest = Buffer.from(parsed.certificateAssociationData, "hex");
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([parsed.usage, parsed.selector, parsed.matchingType]),
      digest,
    ]),
  );
}

function encodeTxtWire(strings: readonly string[]): Uint8Array {
  const parts = strings.map((s) => {
    const buf = Buffer.from(s, "utf8");
    return Uint8Array.from([buf.length, ...buf]);
  });
  const total = parts.reduce((acc, p) => acc + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function makeCustodyRrsigInput(options: {
  ownerName: string;
  rrtype: number;
  labels: number;
  rdatas: readonly Uint8Array[];
  zone: string;
  key: { keyTag: number; signingKey: KeyObject };
  inception: number;
  expiration: number;
  originalTtl?: number;
}): CustodyRrsigInput {
  const meta = {
    typeCovered: options.rrtype,
    algorithm: 13,
    labels: options.labels,
    originalTtl: options.originalTtl ?? 300,
    expiration: options.expiration,
    inception: options.inception,
    keyTag: options.key.keyTag,
    signerName: options.zone,
  };
  const signedData = buildRrsigSignedData({
    ownerName: options.ownerName,
    rrtype: options.rrtype,
    rrsetCanonicalRdatas: options.rdatas,
    rrsig: meta,
  });
  const sig = cryptoSign("sha256", signedData, {
    key: options.key.signingKey,
    dsaEncoding: "ieee-p1363",
  });
  return {
    ...meta,
    signatureBase64: sig.toString("base64"),
  };
}

function buildRawCustodyProofInput(options: {
  root: string;
  mode: "retain" | "replace";
  activeKey: { dnskey: DnskeyRecord; keyTag: number; signingKey: KeyObject };
  anchoredKey?: { dnskey: DnskeyRecord; keyTag: number; signingKey: KeyObject };
  issuedAtSeconds: number;
  nowSeconds: number;
  nonceHex?: string;
}): VerifyCustodyProofInput {
  const zone = `${options.root}.`;
  const anchored = options.anchoredKey ?? options.activeKey;
  const ds2 = computeDsFromDnskey(zone, anchored.dnskey, 2);
  const ds4 = computeDsFromDnskey(zone, anchored.dnskey, 4);
  const nonceHex = options.nonceHex ?? "ab".repeat(24);
  const marker = deriveCustodyChallengeDnskey({
    root: options.root,
    issuedAtSeconds: options.issuedAtSeconds,
    nonceHex,
  });
  const dnskeys = [marker.dnskey, options.activeKey.dnskey];
  const inception = options.nowSeconds - 3600;
  const expiration = inception + 14 * 86_400;
  const before: HsdResource = {
    records: [
      { type: "NS", ns: `ns1.${zone}` },
      {
        type: "DS",
        keyTag: ds2.keyTag,
        algorithm: ds2.algorithm,
        digestType: ds2.digestType,
        digest: ds2.digest,
      },
      {
        type: "DS",
        keyTag: ds4.keyTag,
        algorithm: ds4.algorithm,
        digestType: ds4.digestType,
        digest: ds4.digest,
      },
    ],
  };
  return {
    mode: options.mode,
    root: options.root,
    issuedAtSeconds: options.issuedAtSeconds,
    nowSeconds: options.nowSeconds,
    nonceHex,
    expectedNsTargets: [`ns1.${zone}`],
    before,
    dnskeys,
    dnskeyRrsigs: [
      makeCustodyRrsigInput({
        ownerName: zone,
        rrtype: DNS_TYPE_CODES.DNSKEY,
        labels: 1,
        rdatas: dnskeys.map((k) => dnskeyRdataBytes(k)),
        zone,
        key: options.activeKey,
        inception,
        expiration,
      }),
    ],
    custodyTxtRecords: [[marker.txtValue]],
    custodyTxtRrsigs: [
      makeCustodyRrsigInput({
        ownerName: marker.txtOwner,
        rrtype: DNS_TYPE_CODES.TXT,
        labels: 2,
        rdatas: [encodeTxtWire([marker.txtValue])],
        zone,
        key: options.activeKey,
        inception,
        expiration,
      }),
    ],
    ...(options.mode === "replace" ? { replacementDnskey: options.activeKey.dnskey } : {}),
  };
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
}): Uint8Array {
  const labels = options.ownerName
    .toLowerCase()
    .replace(/\.$/, "")
    .split(".").length;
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
    cryptoSign("sha256", signedData, {
      key: options.signingKey,
      dsaEncoding: "ieee-p1363",
    }),
  );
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

function encodeWireRr(
  name: string,
  type: number,
  ttl: number,
  rdata: Uint8Array,
): Buffer {
  const ownerWire = Buffer.from(encodeName(name));
  const hdr = Buffer.alloc(10);
  hdr.writeUInt16BE(type, 0);
  hdr.writeUInt16BE(1, 2);
  hdr.writeUInt32BE(ttl, 4);
  hdr.writeUInt16BE(rdata.length, 8);
  return Buffer.concat([ownerWire, hdr, Buffer.from(rdata)]);
}

function parseQueryPacket(buf: Buffer): {
  id: number;
  rd: boolean;
  qname: string;
  qtype: number;
  questionBytes: Buffer;
} {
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

interface StubZoneState {
  name: string;
  serial: number;
  dnssec: boolean;
  rrsets: Array<{
    name: string;
    type: string;
    ttl: number;
    records: Array<{ content: string; disabled: boolean }>;
  }>;
  cryptokeys: PowerDnsCryptokey[];
}

interface LiveWireFaults {
  overrideTlsaDigests?: string[];
}

async function startLivePowerDnsAndSignedWireServer(options: {
  zoneName: string;
  authHeaderValue: string;
}) {
  const key = makeDnssecP256Key();
  const ds2: DsRecord = computeDsFromDnskey(options.zoneName, key.dnskey, 2);
  const ds4: DsRecord = computeDsFromDnskey(options.zoneName, key.dnskey, 4);
  const zone: StubZoneState = {
    name: options.zoneName,
    serial: 10,
    dnssec: true,
    rrsets: [
      {
        name: options.zoneName,
        type: "SOA",
        ttl: 3600,
        records: [
          {
            content: `ns1.${options.zoneName} hostmaster.${options.zoneName} 10 10800 3600 604800 3600`,
            disabled: false,
          },
        ],
      },
      {
        name: options.zoneName,
        type: "NS",
        ttl: 3600,
        records: [{ content: `ns1.${options.zoneName}`, disabled: false }],
      },
      {
        name: `unrelated.${options.zoneName}`,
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

  let patchCalls = 0;
  let rectifyCalls = 0;
  const faults: LiveWireFaults = {};

  const pdnsServer: HttpServer = createHttpServer(async (req, res) => {
    if (req.headers["x-api-key"] !== options.authHeaderValue) {
      res.writeHead(401).end("unauthorized");
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const url = req.url ?? "/";
    const match =
      /^\/api\/v1\/servers\/localhost\/zones\/([^/]+)(\/(cryptokeys|rectify))?$/.exec(
        url,
      );
    if (!match) {
      res.writeHead(404).end("not found");
      return;
    }
    const requestedZone = decodeURIComponent(match[1]!);
    const sub = match[3];
    if (requestedZone !== zone.name) {
      res.writeHead(404).end("zone not found");
      return;
    }
    if (!sub && req.method === "GET") {
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify(zone));
      return;
    }
    if (sub === "cryptokeys" && req.method === "GET") {
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify(zone.cryptokeys));
      return;
    }
    if (sub === "rectify" && req.method === "PUT") {
      rectifyCalls += 1;
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ result: "Rectified" }));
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
        zone.rrsets = zone.rrsets.filter(
          (r) => !(r.name === change.name && r.type === change.type),
        );
        if (change.changetype === "REPLACE") {
          zone.rrsets.push({
            name: change.name,
            type: change.type,
            ttl: change.ttl ?? 300,
            records: change.records,
          });
        }
      }
      zone.serial += 1;
      const soaRr = zone.rrsets.find(
        (r) => r.name === zone.name && r.type === "SOA",
      );
      if (soaRr && soaRr.records[0]) {
        const parts = soaRr.records[0].content.trim().split(/\s+/);
        if (parts.length === 7) {
          parts[2] = String(zone.serial);
          soaRr.records[0] = { ...soaRr.records[0], content: parts.join(" ") };
        }
      }
      res.writeHead(204).end();
      return;
    }
    res.writeHead(405).end();
  });

  await new Promise<void>((resolve) =>
    pdnsServer.listen(0, "127.0.0.1", () => resolve()),
  );
  const pdnsAddr = pdnsServer.address();
  assert(pdnsAddr && typeof pdnsAddr !== "string");

  const lookupLiveRrset = (
    qname: string,
    qtype: number,
  ): { ttl: number; rdatas: Uint8Array[] } | undefined => {
    if (qname === zone.name && qtype === DNS_TYPE_CODES.DNSKEY) {
      return { ttl: 3600, rdatas: [dnskeyRdataBytes(key.dnskey)] };
    }
    if (qtype === DNS_TYPE_CODES.TLSA && faults.overrideTlsaDigests) {
      return {
        ttl: 300,
        rdatas: faults.overrideTlsaDigests.map((digest) =>
          encodeTlsaContent(`3 1 1 ${digest}`),
        ),
      };
    }
    const typeName =
      qtype === DNS_TYPE_CODES.SOA
        ? "SOA"
        : qtype === DNS_TYPE_CODES.NS
          ? "NS"
          : qtype === DNS_TYPE_CODES.A
            ? "A"
            : qtype === DNS_TYPE_CODES.AAAA
              ? "AAAA"
              : qtype === DNS_TYPE_CODES.TLSA
                ? "TLSA"
                : undefined;
    if (!typeName) return undefined;
    const match = zone.rrsets.find(
      (r) => r.name.toLowerCase() === qname && r.type.toUpperCase() === typeName,
    );
    if (!match) return undefined;
    const active = match.records.filter((r) => !r.disabled);
    if (active.length === 0) return undefined;
    const rdatas = active.map((r) => {
      if (typeName === "SOA") return encodeSoaContent(r.content);
      if (typeName === "NS") return encodeName(r.content);
      if (typeName === "A") return encodeA(r.content);
      if (typeName === "AAAA") return encodeAAAA(r.content);
      return encodeTlsaContent(r.content);
    });
    return { ttl: match.ttl, rdatas };
  };

  // Sign each reply against one validity window for this fixture. A new
  // expiration on every query changes the receipt when a second rolls over.
  const nowSeconds = Math.floor(Date.now() / 1000);
  const buildReply = (queryBuf: Buffer): Buffer => {
    const q = parseQueryPacket(queryBuf);
    const entry = lookupLiveRrset(q.qname, q.qtype);
    const header = Buffer.alloc(12);
    header.writeUInt16BE(q.id, 0);
    const ownerExists =
      q.qname === zone.name ||
      zone.rrsets.some((r) => r.name.toLowerCase() === q.qname);
    const rcode = entry || ownerExists ? 0 : 3;
    const respFlags = 0x8000 | 0x0400 | (q.rd ? 0x0100 : 0) | rcode;
    header.writeUInt16BE(respFlags, 2);
    header.writeUInt16BE(1, 4);
    if (!entry) {
      header.writeUInt16BE(0, 6);
      return Buffer.concat([header, q.questionBytes]);
    }
    const rrsigRdata = signRrset({
      ownerName: q.qname,
      rrtype: q.qtype,
      ttl: entry.ttl,
      rdatas: entry.rdatas,
      zone: zone.name,
      keyTag: key.keyTag,
      signingKey: key.signingKey,
      inception: nowSeconds - 7200,
      expiration: nowSeconds + 86_400 * 7,
    });
    const answerParts = [
      ...entry.rdatas.map((rd) =>
        encodeWireRr(q.qname, q.qtype, entry.ttl, rd),
      ),
      encodeWireRr(q.qname, DNS_TYPE_CODES.RRSIG, entry.ttl, rrsigRdata),
    ];
    header.writeUInt16BE(answerParts.length, 6);
    return Buffer.concat([header, q.questionBytes, ...answerParts]);
  };

  let tcpServer!: TcpServer;
  let udpSocket!: dgram.Socket;
  let dnsPort = 0;

  for (let attempt = 0; attempt < 5; attempt++) {
    tcpServer = createTcpServer((socket) => {
      let buf: Buffer = Buffer.alloc(0);
      socket.on("data", (chunk: Buffer) => {
        buf =
          buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([buf, chunk]);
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

    await new Promise<void>((resolve) =>
      tcpServer.listen(0, "127.0.0.1", () => resolve()),
    );
    const addr = tcpServer.address();
    assert(addr && typeof addr !== "string");
    dnsPort = addr.port;

    udpSocket = dgram.createSocket("udp4");
    const bound = await new Promise<boolean>((resolve) => {
      udpSocket.once("error", () => resolve(false));
      udpSocket.bind(dnsPort, "127.0.0.1", () => resolve(true));
    });
    if (bound) {
      udpSocket.on("message", (msg, rinfo) => {
        const reply = buildReply(msg);
        udpSocket.send(reply, rinfo.port, rinfo.address);
      });
      break;
    }
    udpSocket.close();
    await new Promise<void>((resolve) => tcpServer.close(() => resolve()));
  }

  return {
    pdnsBaseUrl: `http://127.0.0.1:${pdnsAddr.port}`,
    dnsAuthority: { host: "127.0.0.1", port: dnsPort },
    parentDs: [ds2, ds4] as readonly DsRecord[],
    key,
    keyTag: key.keyTag,
    faults,
    patchCalls: () => patchCalls,
    rectifyCalls: () => rectifyCalls,
    close: async () => {
      await new Promise<void>((resolve) => udpSocket.close(() => resolve()));
      await new Promise<void>((resolve, reject) =>
        tcpServer.close((err) => (err ? reject(err) : resolve())),
      );
      await new Promise<void>((resolve, reject) =>
        pdnsServer.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}

// --- End-to-End Test Suite ---

test(
  "Handshake entrance end-to-end join: single-pin, dual-pin overlap, CLI receipt, and fail-closed controls",
  { timeout: 60000 },
  async (t) => {
    const executableInput = process.env.PIRATE_CADDY_BINARY;
    const expectedCaddySha = process.env.PIRATE_CADDY_SHA256;
    assert(
      executableInput && expectedCaddySha,
      "explicit_pinned_Caddy_required",
    );
    const executable = await realpath(executableInput);
    assert.equal(
      hash(await readFile(executable)),
      expectedCaddySha,
      "fixture_Caddy_pin_changed",
    );

    const root = await makeTempBase();
    for (const dir of ["control", "data1", "data2", "config", "tls", "plans"]) {
      await mkdir(join(root, dir), { mode: 0o700 });
    }
    const tlsDir = join(root, "tls");
    const hnsHostname = "club.hns-test";
    const leaf1 = await generateLeafCert(tlsDir, "club-1", hnsHostname);
    const leaf2 = await generateLeafCert(tlsDir, "club-2", hnsHostname);
    const otherLeaf = await generateLeafCert(tlsDir, "club-other", hnsHostname);
    const destTls = await generateLeafCert(
      tlsDir,
      "canonical",
      "canonical.example",
    );

    const communityId = ("0x" + "7a".repeat(32)) as Hex;
    const wrongCommunityId = ("0x" + "7b".repeat(32)) as Hex;
    let servedClientConfig: Record<string, unknown> = {};
    let registered = true;
    let readbacks = 0;
    let mismatchAfterPatch: number | undefined;

    const destination = createHttpsServer(
      { key: destTls.key, cert: destTls.cert },
      (req, res) => {
        if (req.url === "/.well-known/pirate-client.json") {
          readbacks += 1;
          if (!registered) {
            res.writeHead(404).end();
            return;
          }
          const changed = mismatchAfterPatch !== undefined && liveDns.patchCalls() > mismatchAfterPatch;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(changed ? { ...servedClientConfig, communityId: wrongCommunityId } : servedClientConfig));
          return;
        }
        res.writeHead(404).end();
      },
    );
    destination.listen(0, "127.0.0.1");
    await once(destination, "listening");

    const pdnsAuth = "e2e-pdns-auth-value";
    const liveDns = await startLivePowerDnsAndSignedWireServer({
      zoneName: "hns-test.",
      authHeaderValue: pdnsAuth,
    });
    const pdns = makePdnsClient(liveDns.pdnsBaseUrl, pdnsAuth);

    try {
      const destAddr = destination.address();
      assert(destAddr && typeof destAddr !== "string");
      const [httpsPort] = await allocateDistinctLoopbackPorts(1, [
        destAddr.port,
        liveDns.dnsAuthority.port,
      ]);
      assert(httpsPort);

      const canonicalOrigin = `https://canonical.example:${destAddr.port}`;
      servedClientConfig = {
        schema: "pirate.community-client-config/1",
        communityId,
        canonicalOrigin,
        apiBase: "/api",
        protocolVersions: [1],
        defaultLanguage: "en",
        supportedLanguages: ["en"],
        mirrors: [],
      };

      const selfProc = await processIdentity(process.pid);
      assert(selfProc);
      const lease = await acquireOperation(
        join(root, "control"),
        "hns-entrance-e2e",
        "hns-entrance-e2e-fixture",
        { purpose: "end-to-end Handshake entrance join verification" },
        selfProc.pidNamespace,
      );

      const verifyOptions = {
        destinationCa: destTls.cert,
        destinationConnectHost: "127.0.0.1",
      };

      const makeEntrance = (
        id: string,
        leaf: typeof leaf1,
        allowedSpkiSha256: readonly string[],
        configName: string,
        dataDir: string,
      ): HnsRedirectEntrance => ({
        schema: "pirate.hns-redirect-entrance/1",
        installationId: id,
        communityId,
        canonicalOrigin,
        hnsHostname,
        tlsCertFile: leaf.leafCertFile,
        tlsKeyFile: leaf.leafKeyFile,
        tlsCertSha256: leaf.certSha256,
        allowedSpkiSha256,
        executable,
        executableSha256: expectedCaddySha,
        configurationFile: join(root, "config", configName),
        dataDirectory: join(root, dataDir),
        httpsPort,
        bindAddress: "127.0.0.1",
      });

      // Raw Handshake custody proof input verified in-process via G3.
      // Single-run 300s challenge zero-race proof: challenge was issued 600s ago
      // and observed 120s after issuance (within 300s), while live entrance DNSSEC
      // and Caddy verification runs at current wall-clock time (600s after issuance).
      const liveNowSeconds = Math.floor(Date.now() / 1000);
      const custodyIssuedAtSeconds = liveNowSeconds - 600;
      const custodyEvidence = buildRawCustodyProofInput({
        root: "hns-test",
        mode: "retain",
        activeKey: liveDns.key,
        issuedAtSeconds: custodyIssuedAtSeconds,
        nowSeconds: custodyIssuedAtSeconds + 120,
      });
      const custodyEvidenceFile = join(root, "plans", "custody-evidence.json");
      await writeFile(custodyEvidenceFile, JSON.stringify(custodyEvidence), { mode: 0o600 });

      const joinOptions = {
        pdns,
        ipv4Addresses: ["127.0.0.1"],
        ipv6Addresses: [],
        expectedIpv4: ["127.0.0.1"],
        expectedIpv6: [],
        ttl: 300,
        dnsAuthority: liveDns.dnsAuthority,
        custodyEvidence,
        verifyOptions,
      };

      async function checkUnavailableCommunity(
        entrance: HnsRedirectEntrance,
        path: "start" | "running",
        fault: "unregistered" | "wrong-origin",
      ) {
        const patches = liveDns.patchCalls();
        const rectifies = liveDns.rectifyCalls();
        const reads = readbacks;
        let custodyReads = 0;
        let publications = 0;
        let starts = 0;
        const { custodyEvidence: raw, ...common } = joinOptions;
        const options = {
          ...common,
          entrance,
          // The changed address requires a PATCH even on a populated zone.
          ipv4Addresses: ["127.0.0.2"],
          expectedIpv4: ["127.0.0.2"],
          ...(fault === "unregistered" ? { custodyEvidence: raw } : {
            anchoredCustody: {
              mode: "retain" as const,
              expectedNsTargets: ["ns1.hns-test."],
              hsdNode: {
                expectedNetwork: "regtest" as const,
                nodeUrl: liveDns.pdnsBaseUrl,
                fetcher: async () => { custodyReads += 1; throw new Error("unexpected_custody_read"); },
              },
              publishChallenge: async () => { publications += 1; },
            },
          }),
          lease,
          assertCurrent: async () => {
            starts += 1;
            await lease.assertHeld();
          },
        };
        registered = fault !== "unregistered";
        if (registered) servedClientConfig.canonicalOrigin = "https://other.example";
        try {
          await assert.rejects(
            async () => {
              if (path === "start") await startAndVerifyHnsEntrance(options);
              else await reconcileAndVerifyHnsEntrance(options);
            },
            (err: unknown) => {
              assert.ok(err instanceof HnsEntranceJoinError);
              assert.equal(err.code, fault === "unregistered"
                ? "hns_destination_readback_unavailable" : "hns_destination_origin_mismatch");
              assert.equal(err.reconcile, null);
              assert.equal(err.listenerStatus, undefined);
              return true;
            },
          );
          assert.equal(readbacks, reads + 1);
          assert.equal(starts, 0);
          assert.equal(custodyReads, 0);
          assert.equal(publications, 0);
          assert.equal(liveDns.patchCalls(), patches);
          assert.equal(liveDns.rectifyCalls(), rectifies);
        } finally {
          registered = true;
          servedClientConfig.canonicalOrigin = canonicalOrigin;
        }
      }

      for (const fault of ["unregistered", "wrong-origin"] as const) {
        await t.test(fault + " community prevents listener start and all zone writes", async () => {
          const entrance = makeEntrance(
            "install-hns-unregistered", leaf1, [leaf1.spkiSha256], "Caddyfile.unregistered", "data1",
          );
          await checkUnavailableCommunity(entrance, "start", fault);
          await assertEntrancePortAvailable("127.0.0.1", httpsPort);
        });
      }

      await t.test("invalid custody keeps the original refusal after listener cleanup", async () => {
        const entrance = makeEntrance(
          "install-hns-custody", leaf1, [leaf1.spkiSha256], "Caddyfile.custody", "data1",
        );
        const patches = liveDns.patchCalls();
        await assert.rejects(
          () => startAndVerifyHnsEntrance({
            ...joinOptions, entrance, lease,
            custodyEvidence: { ...custodyEvidence, nowSeconds: custodyIssuedAtSeconds + 301 },
          }),
          (err: unknown) => {
            assert.ok(err instanceof HnsEntranceJoinError);
            assert.equal(err.code, "hns_entrance_custody_proof_failed");
            assert.ok(err.cause instanceof Error);
            assert.match(err.cause.message, /challenge_expired/);
            assert.equal(err.listenerStatus, "hns_entrance_listener_stopped");
            return true;
          },
        );
        assert.equal(liveDns.patchCalls(), patches);
        await assertEntrancePortAvailable("127.0.0.1", httpsPort);
      });

      await t.test("a failed write keeps its cause and reports the verified listener release", async () => {
        const entrance = makeEntrance(
          "install-hns-write-failure", leaf1, [leaf1.spkiSha256], "Caddyfile.write-failure", "data1",
        );
        const failingPdns = makePdnsClient(liveDns.pdnsBaseUrl, pdnsAuth);
        const failure = new Error("hns_custody_pdns_timeout");
        const reads = readbacks;
        let attempts = 0;
        failingPdns.patchZone = async () => {
          attempts += 1;
          assert.equal(readbacks, reads + 2); // Before start and through the verified redirect.
          throw failure;
        };
        await assert.rejects(
          () => startAndVerifyHnsEntrance({ ...joinOptions, entrance, lease, pdns: failingPdns }),
          (err: unknown) => {
            assert.ok(err instanceof HnsEntranceJoinError);
            assert.equal(err.cause, failure);
            assert.equal(err.code, "hns_custody_pdns_timeout");
            assert.equal(err.listenerStatus, "hns_entrance_listener_stopped");
            assert.match(err.message, /hns_entrance_listener_stopped/);
            return true;
          },
        );
        assert.equal(attempts, 1);
        await assertEntrancePortAvailable("127.0.0.1", httpsPort);
      });

      await t.test("a failed release probe keeps both causes and never reports a stopped listener", async (t) => {
        const entrance = makeEntrance(
          "install-hns-release-probe", leaf1, [leaf1.spkiSha256], "Caddyfile.release-probe", "data1",
        );
        const failingPdns = makePdnsClient(liveDns.pdnsBaseUrl, pdnsAuth);
        const failure = new Error("PowerDNS API error with provider text");
        const probeFailure = new Error("release_probe_failed");
        failingPdns.patchZone = async () => {
          // Only the release probe is left to bind. Fail it without racing another listener.
          t.mock.method(TcpServer.prototype, "listen", () => { throw probeFailure; }, { times: 1 });
          throw failure;
        };
        await assert.rejects(
          () => startAndVerifyHnsEntrance({ ...joinOptions, entrance, lease, pdns: failingPdns }),
          (err: unknown) => {
            assert.ok(err instanceof HnsEntranceJoinError);
            assert.equal(err.listenerStatus, "hns_entrance_listener_stop_unconfirmed");
            assert.doesNotMatch(err.message, /hns_entrance_listener_stopped|provider text/);
            assert.ok(err.cause instanceof AggregateError);
            assert.deepEqual(err.cause.errors, [failure, probeFailure]);
            return true;
          },
        );
        t.mock.restoreAll();
        await assertEntrancePortAvailable("127.0.0.1", httpsPort);
      });

      // 1. Positive E2E single-pin flow + CLI verify + deterministic receipt + clean port release.
      await t.test("single-pin E2E flow, CLI receipt parity, and clean port release", async (t) => {
        const entrance = makeEntrance(
          "install-hns-e2e-1",
          leaf1,
          [leaf1.spkiSha256],
          "Caddyfile.single",
          "data1",
        );

        const started = await startAndVerifyHnsEntrance({ ...joinOptions, entrance, lease });

        try {
          for (const fault of ["unregistered", "wrong-origin"] as const) {
            await t.test(fault + " community prevents all zone writes with a running listener", async () => {
              await checkUnavailableCommunity(entrance, "running", fault);
            });
          }
          const { receipt } = started;
          assert.equal(receipt.schema, HNS_ENTRANCE_E2E_RECEIPT_SCHEMA);
          assert(Object.isFrozen(receipt));
          assert(Object.isFrozen(receipt.dnssec));
          assert.equal(receipt.hnsHostname, hnsHostname);
          assert.equal(receipt.httpsPort, httpsPort);
          assert.equal(receipt.parentDsSource.mode, "operator_supplied_proof");
          assert.equal(receipt.parentDsSource.branch, "retain");
          assert.equal(receipt.parentDsSource.root, "hns-test.");
          assert.equal(receipt.parentDsSource.verifiedKskKeyTag, liveDns.keyTag);
          assert.equal(receipt.parentDsSource.challengeWindowSeconds, 120);
          assert.equal(receipt.reconcile?.action, "patched");
          assert.equal(receipt.reconcile?.attempts, 1);
          assert.deepEqual(receipt.reconcile?.retryEvidence, []);
          assert.deepEqual(receipt.reconcile?.warnings, []);
          assert.equal(
            receipt.reconcile?.tlsaOwner,
            `_${httpsPort}._tcp.${hnsHostname}.`,
          );
          assert.deepEqual(receipt.dnssec.udp.observedTlsa, [leaf1.spkiSha256]);
          assert.deepEqual(receipt.dnssec.tcp.observedTlsa, [leaf1.spkiSha256]);
          assert.deepEqual(receipt.dnssec.udp.observedIpv4, ["127.0.0.1"]);
          assert.deepEqual(receipt.dnssec.tcp.observedIpv4, ["127.0.0.1"]);
          assert.ok(receipt.dnssec.udp.minRrsigValidTo?.endsWith("Z"));
          assert.ok(receipt.dnssec.tcp.minRrsigValidTo?.endsWith("Z"));
          assert.equal(receipt.entrance.tlsProtocol, "TLSv1.3");
          assert.equal(receipt.entrance.peerSpkiSha256, leaf1.spkiSha256);
          assert.ok(receipt.entrance.certValidTo.endsWith("Z"));
          assert.ok(receipt.entrance.minPinnedCertValidTo.endsWith("Z"));
          assert.ok(receipt.validTo.endsWith("Z"));
          assert.equal(receipt.entrance.redirectStatus, 302);
          assert.equal(receipt.entrance.redirectLocation, `${canonicalOrigin}/`);
          assert.equal(receipt.entrance.destination.communityId, communityId);
          assert.match(receipt.receiptSha256, /^[0-9a-f]{64}$/);

          // Read-only verifyJoinedHnsEntrance and CLI --mode verify produce identical deterministic receipts.
          const directVerify = await verifyJoinedHnsEntrance({
            entrance,
            dnsAuthority: liveDns.dnsAuthority,
            custodyEvidence,
            expectedIpv4: ["127.0.0.1"],
            expectedIpv6: [],
            verifyOptions,
          });
          assert.equal(directVerify.reconcile, null);

          const verifyPlanPath = join(root, "plans", "verify-plan.json");
          await writeFile(
            verifyPlanPath,
            JSON.stringify({
              schema: HNS_ENTRANCE_PLAN_SCHEMA,
              entrance,
              dnsAuthority: liveDns.dnsAuthority,
              custodyEvidenceFile,
              expectedIpv4: ["127.0.0.1"],
              expectedIpv6: [],
              verifyOptions: {
                destinationCaFile: destTls.leafCertFile,
                destinationConnectHost: "127.0.0.1",
              },
            }),
            { mode: 0o600 },
          );
          const cliVerify = await runHnsEntranceCli([
            "--mode",
            "verify",
            "--plan",
            verifyPlanPath,
          ]);
          assert.equal(cliVerify.exitCode, 0);
          assert.equal(cliVerify.stderr, "");
          const parsedCliReceipt = JSON.parse(cliVerify.stdout) as {
            schema: string;
            receiptSha256: string;
            validTo: string;
          };
          assert.equal(parsedCliReceipt.schema, HNS_ENTRANCE_E2E_RECEIPT_SCHEMA);
          assert.equal(
            parsedCliReceipt.receiptSha256,
            directVerify.receiptSha256,
          );
          assert.equal(parsedCliReceipt.validTo, directVerify.validTo);

          // CLI --mode reconcile-and-verify reads credential strictly from authEnvVar.
          const reconcilePlanPath = join(root, "plans", "reconcile-plan.json");
          await writeFile(
            reconcilePlanPath,
            JSON.stringify({
              schema: HNS_ENTRANCE_PLAN_SCHEMA,
              entrance,
              pdns: {
                apiBaseUrl: liveDns.pdnsBaseUrl,
                authEnvVar: "HNS_E2E_PDNS_AUTH",
              },
              dnsAuthority: liveDns.dnsAuthority,
              custodyEvidenceFile,
              expectedIpv4: ["127.0.0.1"],
              expectedIpv6: [],
              ttl: 300,
              verifyOptions: {
                destinationCaFile: destTls.leafCertFile,
                destinationConnectHost: "127.0.0.1",
              },
            }),
            { mode: 0o600 },
          );

          const missingEnvRes = await runHnsEntranceCli(
            ["--mode", "reconcile-and-verify", "--plan", reconcilePlanPath],
            {},
          );
          assert.equal(missingEnvRes.exitCode, 1);
          assert.equal(missingEnvRes.stdout, "");
          assert.match(missingEnvRes.stderr, /hns_entrance_pdns_env_missing/);

          const cliReconcile = await runHnsEntranceCli(
            ["--mode", "reconcile-and-verify", "--plan", reconcilePlanPath],
            { HNS_E2E_PDNS_AUTH: pdnsAuth },
          );
          assert.equal(cliReconcile.exitCode, 0);
          assert.equal(cliReconcile.stderr, "");
          assert.equal(cliReconcile.receipt?.reconcile?.action, "unchanged");

          // Short-remaining-validity leaf refusal (minCertRemainingValidityMs > 1 day).
          await assert.rejects(
            () =>
              verifyJoinedHnsEntrance({
                entrance,
                dnsAuthority: liveDns.dnsAuthority,
                custodyEvidence,
                expectedIpv4: ["127.0.0.1"],
                expectedIpv6: [],
                minCertRemainingValidityMs: 7 * 86_400_000,
                verifyOptions,
              }),
            /leaf_cert_validity_margin_too_short/,
          );
        } finally {
          await stopAndVerifyHnsEntranceReleased(
            started.handle,
            "127.0.0.1",
            httpsPort,
          );
        }
      });

      // 2. Dual-pin leaf rotation overlap E2E.
      await t.test("dual-pin leaf rotation overlap E2E swaps leaf1 -> leaf2 against same signed TLSA RRset", async () => {
        const dualPins = [leaf1.spkiSha256, leaf2.spkiSha256].sort();
        const entranceLeaf1 = makeEntrance(
          "install-hns-rot-1",
          leaf1,
          dualPins,
          "Caddyfile.rot1",
          "data1",
        );

        const run1 = await startAndVerifyHnsEntrance({
          entrance: entranceLeaf1,
          rotationCertFiles: [leaf2.leafCertFile],
          lease,
          pdns,
          ipv4Addresses: ["127.0.0.1"],
          ipv6Addresses: [],
          expectedIpv4: ["127.0.0.1"],
          expectedIpv6: [],
          ttl: 300,
          dnsAuthority: liveDns.dnsAuthority,
          custodyEvidence,
          verifyOptions,
        });
        try {
          assert.equal(run1.receipt.reconcile?.action, "patched");
          assert.deepEqual(run1.receipt.dnssec.udp.observedTlsa, dualPins);
          assert.deepEqual(run1.receipt.dnssec.tcp.observedTlsa, dualPins);
          assert.equal(run1.receipt.entrance.peerSpkiSha256, leaf1.spkiSha256);
        } finally {
          await stopAndVerifyHnsEntranceReleased(
            run1.handle,
            "127.0.0.1",
            httpsPort,
          );
        }

        // Swap Caddy to leaf2 against the exact same signed dual-pin TLSA RRset.
        const entranceLeaf2 = makeEntrance(
          "install-hns-rot-2",
          leaf2,
          dualPins,
          "Caddyfile.rot2",
          "data2",
        );
        const run2 = await startAndVerifyHnsEntrance({
          entrance: entranceLeaf2,
          rotationCertFiles: [leaf1.leafCertFile],
          lease,
          pdns,
          ipv4Addresses: ["127.0.0.1"],
          ipv6Addresses: [],
          expectedIpv4: ["127.0.0.1"],
          expectedIpv6: [],
          ttl: 300,
          dnsAuthority: liveDns.dnsAuthority,
          custodyEvidence,
          verifyOptions,
        });
        try {
          assert.equal(run2.receipt.reconcile?.action, "unchanged");
          assert.deepEqual(run2.receipt.dnssec.udp.observedTlsa, dualPins);
          assert.deepEqual(run2.receipt.dnssec.tcp.observedTlsa, dualPins);
          assert.equal(run2.receipt.entrance.peerSpkiSha256, leaf2.spkiSha256);
        } finally {
          await stopAndVerifyHnsEntranceReleased(
            run2.handle,
            "127.0.0.1",
            httpsPort,
          );
        }
      });

      // 3. Negative control: port already occupied (Hold G-3 simulation).
      await t.test("port-in-use refusal fails before spawn and leaves occupant undisturbed", async () => {
        const occupant = createTcpServer((socket) => {
          socket.end("occupant-alive");
        });
        occupant.listen(httpsPort, "127.0.0.1");
        await once(occupant, "listening");

        try {
          const patchCallsBefore = liveDns.patchCalls();
          const entrance = makeEntrance(
            "install-hns-occupied",
            leaf1,
            [leaf1.spkiSha256],
            "Caddyfile.occupied",
            "data1",
          );
          await assert.rejects(
            () =>
              startAndVerifyHnsEntrance({
                entrance,
                lease,
                pdns,
                ipv4Addresses: ["127.0.0.1"],
                ipv6Addresses: [],
                expectedIpv4: ["127.0.0.1"],
                expectedIpv6: [],
                dnsAuthority: liveDns.dnsAuthority,
                custodyEvidence,
                verifyOptions,
              }),
            new RegExp(`hns_entrance_port_in_use:127\\.0\\.0\\.1:${httpsPort}`),
          );
          assert.equal(liveDns.patchCalls(), patchCallsBefore);

          // Confirm the existing occupant listener is still alive and serving.
          const greeting = await new Promise<string>((resolve, reject) => {
            const client = createConnection(
              { host: "127.0.0.1", port: httpsPort },
              () => {},
            );
            let data = "";
            client.on("data", (chunk) => {
              data += String(chunk);
            });
            client.once("end", () => resolve(data));
            client.once("error", reject);
          });
          assert.equal(greeting, "occupant-alive");
        } finally {
          await new Promise<void>((resolve, reject) =>
            occupant.close((err) => (err ? reject(err) : resolve())),
          );
        }
        await assertEntrancePortAvailable("127.0.0.1", httpsPort);
      });

      // 4. Negative control: DNSSEC TLSA vs live Caddy leaf SPKI mismatch.
      await t.test("DNSSEC TLSA vs live Caddy SPKI mismatch fails closed and releases port", async () => {
        const entrance = makeEntrance(
          "install-hns-tlsa-mismatch",
          leaf1,
          [leaf1.spkiSha256],
          "Caddyfile.tlsa-mismatch",
          "data1",
        );

        liveDns.faults.overrideTlsaDigests = [otherLeaf.spkiSha256];
        try {
          // 4a: DNSSEC probe fails closed on TLSA SPKI mismatch.
          await assert.rejects(
            () =>
              startAndVerifyHnsEntrance({
                entrance,
                lease,
                dnsAuthority: liveDns.dnsAuthority,
                custodyEvidence,
                expectedIpv4: ["127.0.0.1"],
                expectedIpv6: [],
                verifyOptions,
              }),
            /hns_entrance_dnssec_udp_failed:tlsa_spki_mismatch/,
          );
          await assertEntrancePortAvailable("127.0.0.1", httpsPort);

          // 4b: Even if DNSSEC expected SPKI matched the signed TLSA, the
          // live Caddy peer SPKI parity assertion still fails closed.
          await assert.rejects(
            () =>
              startAndVerifyHnsEntrance({
                entrance,
                lease,
                dnsAuthority: liveDns.dnsAuthority,
                custodyEvidence,
                expectedIpv4: ["127.0.0.1"],
                expectedIpv6: [],
                dnssecExpectedSpkiSha256: [otherLeaf.spkiSha256],
                verifyOptions,
              }),
            /hns_entrance_dnssec_tlsa_peer_spki_mismatch/,
          );
          await assertEntrancePortAvailable("127.0.0.1", httpsPort);
        } finally {
          liveDns.faults.overrideTlsaDigests = undefined;
        }
      });

      // 5. Negative control: destination communityId mismatch fails closed, exposes post-write action+serial, and releases port.
      await t.test("destination communityId mismatch fails closed with visible post-write action and serial", async () => {
        const entrance = makeEntrance(
          "install-hns-dest-mismatch",
          leaf1,
          [leaf1.spkiSha256],
          "Caddyfile.dest-mismatch",
          "data1",
        );
        // Change the destination only after the write, so the final check must catch it.
        mismatchAfterPatch = liveDns.patchCalls();
        try {
          await assert.rejects(
            () =>
              startAndVerifyHnsEntrance({
                entrance,
                lease,
                pdns,
                ipv4Addresses: ["127.0.0.1"],
                ipv6Addresses: [],
                expectedIpv4: ["127.0.0.1"],
                expectedIpv6: [],
                ttl: 300,
                dnsAuthority: liveDns.dnsAuthority,
                custodyEvidence,
                verifyOptions,
              }),
            (err: unknown) => {
              assert.ok(err instanceof HnsEntranceJoinError);
              assert.equal(err.code, "hns_destination_community_mismatch");
              assert.equal(err.listenerStatus, "hns_entrance_listener_stopped");
              assert.ok(err.reconcile !== null);
              assert.equal(err.reconcile.action, "patched");
              assert.ok(err.reconcile.serial > 10);
              assert.match(err.message, /reconcileAction=patched, serial=/);
              return true;
            },
          );
          await assertEntrancePortAvailable("127.0.0.1", httpsPort);
        } finally {
          mismatchAfterPatch = undefined;
        }
      });
    } finally {
      await liveDns.close();
      destination.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        destination.close((err) => (err ? reject(err) : resolve())),
      );
    }
  },
);

test("parseHnsEntrancePlan and verifyCustodyEvidenceForParentDs enforce in-process custody proof, explicit IPv4/IPv6 arrays, and URL hygiene", () => {
  const communityId = ("0x" + "7c".repeat(32)) as Hex;
  const spkiPin = hash("pdns-plan-spki");
  const basePlan = {
    schema: HNS_ENTRANCE_PLAN_SCHEMA,
    entrance: {
      schema: "pirate.hns-redirect-entrance/1",
      installationId: "install-hns-plan-1",
      communityId,
      canonicalOrigin: "https://canonical.example",
      hnsHostname: "club.hns-test",
      tlsCertFile: "/state/tls/leaf.pem",
      tlsKeyFile: "/state/tls/leaf.key",
      tlsCertSha256: hash("pdns-plan-cert"),
      allowedSpkiSha256: [spkiPin],
      executable: "/tools/caddy",
      executableSha256: hash("pdns-plan-caddy"),
      configurationFile: "/state/config/Caddyfile",
      dataDirectory: "/state/data",
      httpsPort: 443,
    },
    dnsAuthority: { host: "127.0.0.1", port: 5353 },
    custodyEvidenceFile: "/state/custody/raw-proof-input.json",
    expectedIpv4: ["203.0.113.10"],
    expectedIpv6: [],
  };

  for (const allowedUrl of [
    "https://pdns.example",
    "https://pdns.example:8443",
    "http://127.0.0.1:8081",
    "http://localhost:8081",
    "http://[::1]:8081",
  ]) {
    const parsed = parseHnsEntrancePlan({
      ...basePlan,
      pdns: { apiBaseUrl: allowedUrl, authEnvVar: "HNS_PDNS_AUTH" },
    });
    assert.equal(parsed.pdns?.apiBaseUrl, allowedUrl);
  }

  for (const rejectedUrl of [
    "http://pdns.example:8081",
    "http://192.0.2.10:8081",
    "https://user:pass@pdns.example",
    "http://user@127.0.0.1:8081",
    "https://pdns.example?query=1",
    "http://127.0.0.1:8081/?",
    "https://pdns.example#fragment",
    "http://127.0.0.1:8081/#",
  ]) {
    assert.throws(
      () =>
        parseHnsEntrancePlan({
          ...basePlan,
          pdns: { apiBaseUrl: rejectedUrl, authEnvVar: "HNS_PDNS_AUTH" },
        }),
      /hns_entrance_plan_pdns_url_invalid/,
    );
  }

  // Raw hand-typed parentDs or pre-computed custodyOutputFile is refused by plan parser.
  assert.throws(() => {
    const { custodyEvidenceFile: _omit, ...withoutCustody } = basePlan;
    parseHnsEntrancePlan({ ...withoutCustody, custodyOutputFile: "/state/custody/result.json" });
  });
  assert.throws(() => {
    const { custodyEvidenceFile: _omit, ...withoutCustody } = basePlan;
    parseHnsEntrancePlan({ ...withoutCustody, parentDs: [] });
  });

  // Omitting either expectedIpv4 or expectedIpv6 or passing both empty is refused.
  assert.throws(() => {
    const { expectedIpv6: _omitV6, ...missingV6 } = basePlan;
    parseHnsEntrancePlan(missingV6);
  });
  assert.throws(
    () => parseHnsEntrancePlan({ ...basePlan, expectedIpv4: [], expectedIpv6: [] }),
    /hns_entrance_plan_address_required/,
  );

  // In-process cryptographic custody proof verification (operator_supplied_proof; no ready-made ok results trusted).
  const keyA = makeDnssecP256Key();
  let keyB = makeDnssecP256Key();
  while (keyB.keyTag === keyA.keyTag) keyB = makeDnssecP256Key();
  const issuedAt = 1_760_000_000;
  const retainInput = buildRawCustodyProofInput({
    root: "hns-test",
    mode: "retain",
    activeKey: keyA,
    issuedAtSeconds: issuedAt,
    nowSeconds: issuedAt + 60,
  });

  // 1. Pre-computed { ok: true, anchoredDs: [...] } result is strictly refused.
  const precomputedOk = verifyNonExportCustodyProof(retainInput);
  assert.equal(precomputedOk.ok, true);
  assert.throws(
    () => verifyCustodyEvidenceForParentDs(precomputedOk, "hns-test."),
    /hns_entrance_custody_raw_input_required/,
  );
  assert.throws(
    () => verifyCustodyEvidenceForParentDs({ custody: precomputedOk }, "hns-test."),
    /hns_entrance_custody_raw_input_required/,
  );

  // 2. Raw retain input verified in-process succeeds with explicit operator_supplied_proof label.
  const retainVerified = verifyCustodyEvidenceForParentDs(retainInput, "hns-test.");
  assert.equal(retainVerified.parentDs.length, 2);
  assert.equal(retainVerified.source.mode, "operator_supplied_proof");
  assert.equal(retainVerified.source.branch, "retain");
  assert.equal(retainVerified.source.verifiedKskKeyTag, keyA.keyTag);
  assert.equal(retainVerified.source.challengeWindowSeconds, 60);

  // 3. Tampered custody TXT RRSIG in raw input fails in-process verification.
  const tamperedSigInput: VerifyCustodyProofInput = {
    ...retainInput,
    custodyTxtRrsigs: [
      {
        ...retainInput.custodyTxtRrsigs[0]!,
        signatureBase64: Buffer.alloc(64, 0xaa).toString("base64"),
      },
    ],
  };
  assert.throws(
    () => verifyCustodyEvidenceForParentDs(tamperedSigInput, "hns-test."),
    /hns_entrance_custody_proof_failed/,
  );

  // 4. Expired >300s challenge window fails in-process verification.
  const expiredWindowInput = buildRawCustodyProofInput({
    root: "hns-test",
    mode: "retain",
    activeKey: keyA,
    issuedAtSeconds: issuedAt,
    nowSeconds: issuedAt + 301,
  });
  assert.throws(
    () => verifyCustodyEvidenceForParentDs(expiredWindowInput, "hns-test."),
    /hns_entrance_custody_proof_failed/,
  );

  // 5. Wrong zone fails closed.
  assert.throws(
    () => verifyCustodyEvidenceForParentDs(retainInput, "other-root."),
    /hns_entrance_custody_zone_mismatch/,
  );

  // 6. Replace branch requiring HSD UPDATE refuses missing commitDiffInput, succeeds when raw commitDiffInput verifies in-process.
  const replaceInput = buildRawCustodyProofInput({
    root: "hns-test",
    mode: "replace",
    anchoredKey: keyA,
    activeKey: keyB,
    issuedAtSeconds: issuedAt,
    nowSeconds: issuedAt + 90,
  });
  assert.throws(
    () => verifyCustodyEvidenceForParentDs(replaceInput, "hns-test."),
    /hns_entrance_custody_update_uncommitted/,
  );
  const replaceProofPreview = verifyNonExportCustodyProof(replaceInput);
  assert.equal(replaceProofPreview.ok, true);
  assert.ok(replaceProofPreview.candidateResource);
  const siblingResource: HsdResource = {
    records: [{ type: "NS", ns: "ns1.sibling.example." }],
  };
  const commitDiffInput: CommittedUpdateDiffInput = {
    before: replaceInput.before,
    candidate: replaceProofPreview.candidateResource,
    after: replaceProofPreview.candidateResource,
    siblingBefore: siblingResource,
    siblingAfter: siblingResource,
    expectedNsTargets: replaceInput.expectedNsTargets,
  };
  const replaceVerified = verifyCustodyEvidenceForParentDs(
    { proofInput: replaceInput, commitDiffInput },
    "hns-test.",
  );
  assert.equal(replaceVerified.source.mode, "operator_supplied_proof");
  assert.equal(replaceVerified.source.branch, "replace");
  assert.equal(replaceVerified.source.verifiedKskKeyTag, keyB.keyTag);
  assert.deepEqual(replaceVerified.source.keyTags, [keyB.keyTag]);
});
