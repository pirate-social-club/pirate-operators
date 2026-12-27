// Private registrar-side transport for verifyHostedInstallation only. No site
// input configures the readers, expected endpoints, pin or network policy.
import { peerResponse } from "../../packages/community/hns-verifier-exchange.ts";
import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { TLSSocket } from "node:tls";
import { canonicalizeIpAddress, verifyRrsetRrsig, type DnskeyRecord } from "../../packages/community-names/hns-ds-lifecycle.ts";
import { normalizeFqdn } from "../../packages/community-names/pirate-zone-publisher.ts";
import { encodeName } from "../../packages/community-names/v4-codec.ts";
import type { HsdResource, HsdDsRecord } from "../../packages/community-names/hns-custody-verifier.ts";
import {
  parseEntranceHostname, validateEntranceLeafCertificate, verifyEntranceDnssecChain,
  type ParsedEntranceHostname,
} from "../../packages/community-names/hns-entrance-records.ts";
import {
  DNS_TYPE_CODES, isValidDnsHostname, queryDnsTcp, queryDnsUdp, type DnsQueryResult, type QueryDnsType,
} from "../../packages/community-names/hns-regtest-dns.ts";
import { HnsNameAbsent, parseTrustedHsdNodeUrl, readTrustedHsdAnchor } from "./hns-custody-gather.ts";
import type { HnsEntranceDnsAuthority } from "./hns-entrance-join.ts";

// This diagnostic stays inside the Linux service. Only authenticated
// exchanges carry it back to the registrar.
export class ObservationFailure extends Error {
  readonly reason: "hns_name_missing" | "hns_sources_disagree";
  constructor(reason: "hns_name_missing" | "hns_sources_disagree") {
    super("hns_installation_unavailable");
    this.reason = reason;
  }
}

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
  ipv6?: string;
  candidateLeafPem?: string;
  spkiSha256: string;
  authorities: readonly (HnsEntranceDnsAuthority & { ns: string })[];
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
    rejectUnauthorized: true; signal: AbortSignal; ca?: string;
  }): TLSSocket;
}

type Source = { nodeUrl: string; credential: string };
type ParentClient = Pick<ReaderOptions, "nodeUrl" | "rpc" | "maxHeaderAgeSeconds">;

// Registrar configuration only. Distinct hosts and credentials cannot prove
// independent operators or validators. Verify both separately from the site.
type RegistrarOptions = Omit<ReaderOptions, keyof ParentClient | "readIndependent"> & {
  primary: Source;
  secondary: Source;
  // With random blocks every 600 s on average, 12 intervals reject about
  // exp(-7200 / 600) = 0.000614% of healthy reads due to block gaps alone.
  maxHeaderAgeSeconds?: number;
};

function endpoint(source: Source) {
  const url = parseTrustedHsdNodeUrl(source.nodeUrl);
  const credential = source.credential.trim();
  assert(credential.length > 0 && credential.length <= 512 && !/[\r\n\0]/.test(credential));
  return {
    host: url.hostname.replace(/\.+$/, ""), nodeUrl: url.href,
    authorization: "Basic " + Buffer.from("x:" + credential).toString("base64"),
  };
}

function client({ nodeUrl, authorization }: ReturnType<typeof endpoint>, maxHeaderAgeSeconds: number): ParentClient {
  return {
    nodeUrl, maxHeaderAgeSeconds,
    rpc(url, init) {
      assert(url === nodeUrl && init?.method === "POST" && init.signal);
      const headers = new Headers(init.headers);
      headers.set("authorization", authorization);
      return fetch(nodeUrl, { ...init, headers, cache: "no-store", redirect: "error" });
    },
  };
}

export function createRegistrarHnsReader(options: RegistrarOptions): typeof fetch {
  try {
    const { primary, secondary, maxHeaderAgeSeconds = 7200, ...site } = options;
    assert(Number.isSafeInteger(maxHeaderAgeSeconds) && maxHeaderAgeSeconds >= 1 && maxHeaderAgeSeconds <= 86400);
    const first = endpoint(primary), second = endpoint(secondary);
    assert(first.host !== second.host && first.authorization !== second.authorization);
    assert(first.host !== site.hostname && second.host !== site.hostname);
    const independent = client(second, maxHeaderAgeSeconds);
    return createHnsInstallationReader({
      ...site, ...client(first, maxHeaderAgeSeconds),
      async readIndependent(request) {
        const { anchor, resource } = await readParent(independent, request);
        return {
          request, hostname: request.hostname, observedAtMs: current(request), resource,
          chainHeight: anchor.chainHeight, bestBlockHash: anchor.bestBlockHash, blockTimeSeconds: anchor.blockTimeSeconds,
        };
      },
    });
  } catch {
    throw new Error("hns_reader_config_invalid");
  }
}

function current(req: ParentRequest) {
  req.signal.throwIfAborted();
  const now = Date.now();
  assert(now >= req.issuedAtMs && now < req.deadlineMs);
  return now;
}

async function readParent(opts: ParentClient, req: ParentRequest) {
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
  // A block can reach the two validators at different times. Discard both
  // observations on skew and leave time for DNS and HTTPS on the same clock.
  for (const wait of [0, 250, 750, 1500]) {
    if (wait) await delay(wait, undefined, { signal: req.signal });
    current(req);
    const snapshot = await observePair(opts, req);
    if (snapshot) return snapshot;
  }
  throw new ObservationFailure("hns_sources_disagree");
}

async function observePair(opts: ReaderOptions, req: ParentRequest) {
  const absent = (error: unknown) => {
    if (error instanceof HnsNameAbsent) return null;
    throw error;
  };
  const [snapshot, other] = await Promise.all([
    readParent(opts, req).catch(absent),
    opts.readIndependent(req).then(reply => {
      const now = current(req);
      assert(reply && reply.request === req && reply.hostname === req.hostname);
      assert(Number.isSafeInteger(reply.observedAtMs) &&
        reply.observedAtMs >= req.issuedAtMs && reply.observedAtMs <= now);
      const { request: _, ...evidence } = reply;
      return structuredClone(evidence);
    }).catch(absent),
  ]);
  if (!snapshot || !other)
    throw new ObservationFailure(!snapshot && !other ? "hns_name_missing" : "hns_sources_disagree");
  const { anchor, resource } = snapshot;
  if (other.chainHeight !== anchor.chainHeight || other.bestBlockHash !== anchor.bestBlockHash) return undefined;
  if (other.blockTimeSeconds !== anchor.blockTimeSeconds || !isDeepStrictEqual(other.resource, resource))
    throw new ObservationFailure("hns_sources_disagree");
  assert(other.blockTimeSeconds * 1000 <= other.observedAtMs);
  return snapshot;
}

function nameserver(raw: unknown) {
  assert(typeof raw === "string" && isValidDnsHostname(raw));
  return normalizeFqdn(raw);
}

// Parent data can veto configured destinations, never add one. Every inline
// glue address and every separate NS must be represented on the allowlist.
function delegationRecords(opts: ReaderOptions, resource: HsdResource) {
  const parentDs: HsdDsRecord[] = [];
  const targets = new Set<string>();
  for (const record of resource.records) {
    if (record.type === "DS") {
      parentDs.push(record as HsdDsRecord);
      continue;
    }
    assert(record.type === "NS" || record.type === "GLUE4" || record.type === "GLUE6");
    assert("ns" in record);
    const ns = nameserver(record.ns);
    targets.add(ns);
    if (record.type !== "NS") {
      assert("address" in record);
      const address = record.address;
      assert(typeof address === "string" && !address.includes("%") &&
        isIP(address) === (record.type === "GLUE4" ? 4 : 6));
      assert(opts.authorities.some(a => a.ns === ns &&
        canonicalizeIpAddress(a.host) === canonicalizeIpAddress(address)));
    }
  }
  assert(parentDs.length && targets.size);
  assert(isDeepStrictEqual(new Set(opts.authorities.map(a => a.ns)), targets));
  return { parentDs, targets: [...targets].sort() };
}

// Narrow NSEC profile for an exact A-only owner. Require the complete window
// zero bitmap for A, RRSIG and NSEC. No wildcard, NSEC3 or inferred absence.
// Use only keys from the DS-authenticated DNSKEY RRset just verified below.
function signedNoAaaa(req: ParentRequest, name: ParsedEntranceHostname,
  dnskey: DnsQueryResult, aaaa: DnsQueryResult) {
  const nsec = 47;
  assert(aaaa.answers.length === 0 && aaaa.authorities.every(r =>
    r.type === nsec || r.type === DNS_TYPE_CODES.RRSIG || r.type === DNS_TYPE_CODES.SOA));
  const records = aaaa.authorities.filter(r => r.type === nsec);
  assert(records.length === 1 && records[0]!.name === name.fqdn);
  const rr = records[0]!;
  const bitmap = Buffer.from([0, 6, 0x40, 0, 0, 0, 0, 3]);
  const data = Buffer.from(rr.canonicalRdata);
  // Only the minimal zone ordering is supported. This DNS owner is part
  // of the signed NSEC RDATA, never a hostname to connect to.
  assert(data.equals(Buffer.concat([encodeName(name.tlsaOwner), bitmap])));
  const keys = dnskey.answers.filter(r => r.type === DNS_TYPE_CODES.DNSKEY)
    .map(r => r.decoded as DnskeyRecord);
  const signed = aaaa.authorities.some(r => {
    const sig = r.decoded;
    return r.name === name.fqdn && r.type === DNS_TYPE_CODES.RRSIG &&
      sig && typeof sig === "object" && "typeCovered" in sig && sig.typeCovered === nsec &&
      sig.labels === 2 && sig.originalTtl >= rr.ttl &&
      req.issuedAtMs + Math.min(rr.ttl, r.ttl) * 1000 > req.deadlineMs &&
      verifyRrsetRrsig({
        ownerName: name.fqdn, rrtype: nsec, rrsetCanonicalRdatas: [data],
        rrsig: sig, dnskeys: keys, expectedSignerZone: name.zone,
        nowSeconds: Math.floor(current(req) / 1000), minMarginSeconds: 3600,
      }).valid;
  });
  assert(signed);
  return data.toString("hex");
}

async function readZone(opts: ReaderOptions, req: ParentRequest, name: ParsedEntranceHostname,
  delegation: ReturnType<typeof delegationRecords>, authority: HnsEntranceDnsAuthority,
  query: typeof queryDnsUdp) {
  const { parentDs, targets } = delegation;
  const read = async (owner: string, type: QueryDnsType) => {
    const answer = await query({
      host: authority.host, port: authority.port, name: owner, type, rd: false, dnssecOk: true,
      timeoutMs: req.deadlineMs - current(req), signal: req.signal,
    });
    // A required owner (including TLSA) was reported absent. This
    // diagnostic cannot authenticate a negative answer or admit the site.
    if (!answer.tc && answer.aa && answer.rcodeNum === 3)
      throw new ObservationFailure("hns_name_missing");
    assert(answer.rcodeNum === 0 && !answer.tc && (answer.answers.length || (type === "AAAA" && opts.ipv6 === undefined)));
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
    expectedIpv4: [opts.ipv4], expectedIpv6: opts.ipv6 ? [opts.ipv6] : [], expectedSpkiSha256: [opts.spkiSha256],
    nowSeconds: Math.floor(current(req) / 1000),
  });
  if (!proof.valid) throw new ObservationFailure("hns_sources_disagree");
  assert.deepEqual(ns.answers.filter(rr => rr.type === DNS_TYPE_CODES.NS)
    .map(rr => nameserver(rr.decoded)).sort(), targets);
  const denial = opts.ipv6 === undefined ? signedNoAaaa(req, name, dnskey, aaaa) : undefined;
  // Compare signed contents across transports, allowing wire order and
  // signature bytes to differ.
  const contents = Object.values(responses).map(answer => answer.answers
    .filter(rr => rr.type !== DNS_TYPE_CODES.RRSIG)
    .map(rr => Buffer.from(rr.canonicalRdata).toString("hex")).sort());
  return { contents, denial };
}

async function challenge(opts: ReaderOptions, req: ParentRequest, host: string, path: string) {
  // For a non-public leaf, use only the single certificate whose SPKI
  // matches the verified TLSA and local pin. Never install a CA bundle or
  // disable TLS verification. Check the actual peer again before any GET.
  const candidate = opts.candidateLeafPem === undefined ? undefined : new X509Certificate(opts.candidateLeafPem);
  if (candidate) {
    const nowMs = current(req);
    const leaf = validateEntranceLeafCertificate({
      cert: candidate, expectedHostname: req.hostname, nowMs, minRemainingValidityMs: req.deadlineMs - nowMs,
    });
    assert(leaf.spkiSha256 === opts.spkiSha256);
  }
  current(req);
  const socket = opts.connectTls({
    ...(candidate ? { ca: candidate.toString() } : {}),
    host, port: 443, servername: req.hostname, minVersion: "TLSv1.3",
    rejectUnauthorized: true, signal: req.signal,
  });
  try {
    await once(socket, "secureConnect");
    const peer = socket.remoteAddress;
    assert(socket.authorized && socket.getProtocol() === "TLSv1.3");
    if (!peer || peer.includes("%") || isIP(peer) !== isIP(host) ||
      canonicalizeIpAddress(peer) !== canonicalizeIpAddress(host)) throw new ObservationFailure("hns_sources_disagree");
    const cert = socket.getPeerX509Certificate();
    if (!cert || candidate && !cert.raw.equals(candidate.raw)) throw new ObservationFailure("hns_sources_disagree");
    const nowMs = current(req);
    const leaf = validateEntranceLeafCertificate({
      cert, expectedHostname: req.hostname, nowMs, minRemainingValidityMs: req.deadlineMs - nowMs,
    });
    if (leaf.spkiSha256 !== opts.spkiSha256) throw new ObservationFailure("hns_sources_disagree");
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
    return { headers, bytes: Buffer.concat(chunks), spkiSha256: leaf.spkiSha256,
      peer: isIP(peer) === 6 ? new URL("https://[" + peer + "]").hostname.slice(1, -1) : peer };
  } finally {
    socket.destroy();
  }
}

async function read(opts: ReaderOptions, name: ParsedEntranceHostname, req: ParentRequest, path: string) {
  const before = await delegation(opts, req);
  const records = delegationRecords(opts, before.resource);
  const views = await Promise.all(opts.authorities.flatMap(authority => [
    readZone(opts, req, name, records, authority, queryDnsUdp),
    readZone(opts, req, name, records, authority, queryDnsTcp),
  ]));
  for (const view of views)
    if (!isDeepStrictEqual(view, views[0])) throw new ObservationFailure("hns_sources_disagree");
  const addresses = opts.ipv6 ? [opts.ipv4, opts.ipv6] : [opts.ipv4];
  const [v4, v6] = await Promise.all(addresses.map(host => challenge(opts, req, host, path)));
  if (v6) assert(v4.bytes.equals(v6.bytes) && v4.spkiSha256 === v6.spkiSha256);
  assert(isDeepStrictEqual(await readParent(opts, req), before));
  current(req);
  // The existing registrar owns all configuration, proof, nonce, commitment
  // and application-chain checks. This transport never issues a verdict.
  return peerResponse(new Response(new Uint8Array(v4.bytes), { headers: v4.headers }),
    { ipv4: v4.peer, ipv6: v6?.peer ?? null, spkiSha256: v4.spkiSha256 });
}

export function createHnsInstallationReader(options: ReaderOptions): typeof fetch {
  const authorities = options.authorities.map(({ ns, host, port }) => {
    assert(isIP(host) && !host.includes("%"));
    return { ns: nameserver(ns), host, port };
  });
  const opts = { ...options, authorities };
  const name = parseEntranceHostname(opts.hostname);
  assert(name.hostname === opts.hostname && authorities.length > 0);
  assert(new URL(opts.nodeUrl).hostname.replace(/\.$/, "") !== name.hostname);
  assert(/^[0-9a-f]{64}$/.test(opts.spkiSha256));
  assert(isIP(opts.ipv4) === 4 && (opts.ipv6 === undefined || (isIP(opts.ipv6) === 6 && !opts.ipv6.includes("%"))));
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
    } catch (error) {
      if (error instanceof ObservationFailure) throw error;
      throw new Error("hns_installation_unavailable");
    } finally {
      stop.abort();
    }
  };
}
