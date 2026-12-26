// Unwired registrar-side transport for verifyHostedInstallation only. No site
// input configures the readers, expected endpoints, pin or network policy.
import assert from "node:assert/strict";
import { once } from "node:events";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { isIP } from "node:net";
import type { TLSSocket } from "node:tls";
import type { HsdResource, HsdDsRecord } from "../../packages/community-names/hns-custody-verifier.ts";
import {
  parseEntranceHostname, validateEntranceLeafCertificate, verifyEntranceDnssecChain,
  type ParsedEntranceHostname,
} from "../../packages/community-names/hns-entrance-records.ts";
import {
  DNS_TYPE_CODES, queryDnsTcp, queryDnsUdp, type QueryDnsType,
} from "../../packages/community-names/hns-regtest-dns.ts";
import { readTrustedHsdAnchor } from "./hns-custody-gather.ts";
import type { HnsEntranceDnsAuthority } from "./hns-entrance-join.ts";

type ParentRequest = Readonly<{
  hostname: string;
  tld: string;
  issuedAtMs: number;
  deadlineMs: number;
  signal: AbortSignal;
}>;

interface ReaderOptions {
  hostname: string;
  ipv4: string;
  ipv6: string;
  spkiSha256: string;
  authority: HnsEntranceDnsAuthority;
  nodeUrl: string;
  maxHeaderAgeSeconds: number;
  rpc: typeof fetch;
  // A separate registrar source must independently establish the current
  // committed resource at a synced main-chain tip for this exact request.
  // A recursive answer, AD flag or cached sync indication cannot fill this.
  readIndependent(request: ParentRequest): Promise<{
    request: ParentRequest;
    hostname: string;
    observedAtMs: number;
    chainHeight: number;
    bestBlockHash: string;
    blockTimeSeconds: number;
    resource: HsdResource;
  } | undefined>;
  // Registrar-owned TLS connector, with the semantics of node:tls.connect.
  connectTls(options: {
    host: string; port: 443; servername: string; minVersion: "TLSv1.3";
    rejectUnauthorized: true; signal: AbortSignal;
  }): TLSSocket;
}

function current(req: ParentRequest) {
  req.signal.throwIfAborted();
  const now = Date.now();
  assert(now >= req.issuedAtMs && now < req.deadlineMs);
  return now;
}

async function readParent(opts: ReaderOptions, req: ParentRequest) {
  const { anchor, resource } = await readTrustedHsdAnchor({
    nodeUrl: opts.nodeUrl, expectedNetwork: "main", useSafeTree: true,
    maxBlockHeaderAgeSeconds: opts.maxHeaderAgeSeconds,
    fetcher(url, init) {
      current(req);
      return opts.rpc(url, { ...init, cache: "no-store", signal: req.signal });
    },
  }, req.tld);
  const now = current(req);
  assert(anchor.blockTimeSeconds * 1000 <= now &&
    now < (anchor.blockTimeSeconds + opts.maxHeaderAgeSeconds) * 1000);
  assert(/^[0-9a-f]{64}$/.test(anchor.bestBlockHash) && anchor.bestBlockHash !== "0".repeat(64));
  return { anchor, resource };
}

async function delegation(opts: ReaderOptions, req: ParentRequest) {
  const [snapshot, other] = await Promise.all([
    readParent(opts, req),
    opts.readIndependent(req).then(reply => {
      const now = current(req);
      assert(reply && reply.request === req && reply.hostname === req.hostname);
      assert(Number.isSafeInteger(reply.observedAtMs) &&
        reply.observedAtMs >= req.issuedAtMs && reply.observedAtMs <= now);
      const { request: _, ...evidence } = reply;
      return structuredClone(evidence);
    }),
  ]);
  const { anchor, resource } = snapshot;
  assert(other.chainHeight === anchor.chainHeight && other.bestBlockHash === anchor.bestBlockHash &&
    other.blockTimeSeconds === anchor.blockTimeSeconds && other.blockTimeSeconds * 1000 <= other.observedAtMs);
  assert.deepEqual(other.resource, resource);
  return snapshot;
}

// Keep only positive, exact-owner dual-stack delegations. The shared verifier
// does not authenticate NODATA. Never treat an empty family as signed absence.
async function readZone(opts: ReaderOptions, req: ParentRequest, name: ParsedEntranceHostname,
  resource: HsdResource, query: typeof queryDnsUdp) {
  const parentDs: HsdDsRecord[] = [];
  const nameservers: string[] = [];
  for (const record of resource.records) {
    if (record.type === "DS") parentDs.push(record as HsdDsRecord);
    else if (record.type === "NS" && typeof record.ns === "string") nameservers.push(record.ns.toLowerCase());
    else assert.fail("unsupported_parent_record");
  }
  assert(parentDs.length && nameservers.length);
  const read = async (owner: string, type: QueryDnsType) => {
    const answer = await query({
      ...opts.authority, name: owner, type, rd: false, dnssecOk: true,
      timeoutMs: req.deadlineMs - current(req),
    });
    assert(!answer.tc && answer.answers.length);
    for (const rr of answer.answers) {
      assert(rr.name === owner && req.issuedAtMs + rr.ttl * 1000 > req.deadlineMs);
      if (rr.type === DNS_TYPE_CODES.RRSIG) {
        const sig = rr.decoded;
        assert(sig && typeof sig === "object" && "typeCovered" in sig &&
          sig.typeCovered === DNS_TYPE_CODES[type] && sig.labels === owner.split(".").length - 1 &&
          sig.originalTtl >= rr.ttl);
      } else assert(rr.type === DNS_TYPE_CODES[type]);
    }
    return answer;
  };
  const [dnskey, soa, ns, a, aaaa, tlsa] = await Promise.all([
    read(name.zone, "DNSKEY"), read(name.zone, "SOA"), read(name.zone, "NS"),
    read(name.fqdn, "A"), read(name.fqdn, "AAAA"), read(name.tlsaOwner, "TLSA"),
  ]);
  const responses = { dnskey, soa, ns, a, aaaa, tlsa };
  const proof = verifyEntranceDnssecChain({
    hostname: name.hostname, zone: name.zone, parentDs, responses,
    expectedIpv4: [opts.ipv4], expectedIpv6: [opts.ipv6], expectedSpkiSha256: [opts.spkiSha256],
    nowSeconds: Math.floor(current(req) / 1000),
  });
  assert(proof.valid);
  assert.deepEqual(ns.answers.filter(rr => rr.type === DNS_TYPE_CODES.NS).map(rr => rr.decoded).sort(),
    nameservers.sort());
  // Compare signed contents across transports, allowing wire order and
  // signature bytes to differ.
  return Object.values(responses).map(answer => answer.answers
    .filter(rr => rr.type !== DNS_TYPE_CODES.RRSIG)
    .map(rr => Buffer.from(rr.canonicalRdata).toString("hex")).sort());
}

async function challenge(opts: ReaderOptions, req: ParentRequest, host: string, path: string) {
  current(req);
  const socket = opts.connectTls({
    host, port: 443, servername: req.hostname, minVersion: "TLSv1.3",
    rejectUnauthorized: true, signal: req.signal,
  });
  try {
    await once(socket, "secureConnect");
    assert(socket.authorized && socket.getProtocol() === "TLSv1.3" && socket.remoteAddress === host);
    const cert = socket.getPeerX509Certificate();
    assert(cert);
    const nowMs = current(req);
    const leaf = validateEntranceLeafCertificate({
      cert, expectedHostname: req.hostname, nowMs, minRemainingValidityMs: req.deadlineMs - nowMs,
    });
    assert(leaf.spkiSha256 === opts.spkiSha256);
    // HTTP framing on this already verified TLS socket. No pool, new lookup,
    // redirect or second connection between the peer check and the GET.
    current(req);
    const request = httpRequest({
      createConnection: () => socket, method: "GET", path, signal: req.signal,
      headers: { Host: req.hostname, Accept: "application/json", "Cache-Control": "no-store", Connection: "close" },
    });
    const response = new Promise<IncomingMessage>((resolve, reject) => {
      request.once("response", resolve);
      request.on("error", reject);
    });
    request.end();
    const message = await response;
    assert(message.statusCode === 200 && !message.headers["content-encoding"]);
    const headers = new Headers();
    for (const field of ["age", "content-type", "cache-control"]) {
      const values = message.headersDistinct[field];
      if (values) {
        assert(values.length === 1);
        headers.set(field, values[0]!);
      }
    }
    assert(headers.get("cache-control")?.split(",").some(v => v.trim().toLowerCase() === "no-store"));
    assert(!headers.has("age") || headers.get("age") === "0");
    assert(headers.get("content-type")?.split(";")[0] === "application/json");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of message) {
      size += chunk.length;
      assert(size <= 128 * 1024);
      chunks.push(chunk);
    }
    assert(message.complete);
    current(req);
    return { headers, bytes: Buffer.concat(chunks) };
  } finally {
    socket.destroy();
  }
}

async function read(opts: ReaderOptions, name: ParsedEntranceHostname, req: ParentRequest, path: string) {
  const before = await delegation(opts, req);
  const [udp, tcp] = await Promise.all([
    readZone(opts, req, name, before.resource, queryDnsUdp),
    readZone(opts, req, name, before.resource, queryDnsTcp),
  ]);
  assert.deepEqual(udp, tcp);
  const [v4, v6] = await Promise.all([
    challenge(opts, req, opts.ipv4, path), challenge(opts, req, opts.ipv6, path),
  ]);
  assert(v4.bytes.equals(v6.bytes));
  assert.deepEqual(await readParent(opts, req), before);
  current(req);
  // The existing registrar owns all configuration, proof, nonce, commitment
  // and application-chain checks. This transport never issues a verdict.
  return new Response(new Uint8Array(v4.bytes), { headers: v4.headers });
}

export function createHnsInstallationReader(options: ReaderOptions): typeof fetch {
  const opts = { ...options, authority: { ...options.authority } };
  const name = parseEntranceHostname(opts.hostname);
  assert(name.hostname === opts.hostname && isIP(opts.authority.host));
  assert(/^[0-9a-f]{64}$/.test(opts.spkiSha256));
  assert(isIP(opts.ipv4) === 4 && isIP(opts.ipv6) === 6 && !opts.ipv6.includes("%"));
  return async (input, init) => {
    assert(typeof input === "string" && init?.method === "GET" && init.cache === "no-store" &&
      init.redirect === "manual" && init.signal && !init.body);
    const url = new URL(input);
    assert(url.origin === "https://" + name.hostname && !url.username && !url.password && !url.hash &&
      url.pathname === "/.well-known/pirate-community.json" && url.searchParams.size === 4);
    for (const key of ["communityId", "installationId", "enrollmentId", "nonce"]) {
      assert(/^0x[0-9a-f]{64}$/.test(url.searchParams.get(key) ?? ""));
    }
    const issuedAtMs = Date.now();
    const stop = new AbortController();
    const signal = AbortSignal.any([init.signal, stop.signal, AbortSignal.timeout(10_000)]);
    const req = Object.freeze({
      hostname: name.hostname, tld: name.tld, issuedAtMs, deadlineMs: issuedAtMs + 10_000, signal,
    });
    try {
      current(req);
      const cancelled = new Promise<never>((_, reject) => {
        signal.addEventListener("abort", () => reject(new Error("read_aborted")), { once: true });
      });
      return await Promise.race([read(opts, name, req, url.pathname + url.search), cancelled]);
    } catch {
      throw new Error("hns_installation_unavailable");
    } finally {
      stop.abort();
    }
  };
}
