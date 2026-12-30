import { DatabaseSync } from "node:sqlite";
import { toFunctionSelector, zeroAddress, type Address, type Hex } from "viem";
import { formatHnsBindingRecordV5, parseHnsBindingRecordsV5 } from "./hns-binding.ts";
import { computeDsFromDnskey, formatDsString, parseDnskeyString } from "./hns-ds-lifecycle.ts";
import type { HsdRpcClient, HnsNameBindingObservation } from "./hns-regtest-dns.ts";
import { V5_GRACE_PERIOD_SECONDS } from "./holdings-indexer.ts";
import { parseNameLabel } from "./name-label.ts";
import { normalizeFqdn, type PowerDnsClient, type StaticZonePolicy } from "./pirate-zone-publisher.ts";
import { openReadOnlyClaimsDb, type StoredTldRecord } from "./tld-store.ts";
import type { AuthorityStateV4, ScopeStateV4 } from "./v4-claims.ts";
import { decodeA, decodeAAAA, encodeA, encodeAAAA, requireV4, sharedNamespaceIdFor, V4RegistryError } from "./v4-codec.ts";
import { parseSharedRegistrySourceV4, verifySharedSourceV4, type SharedV4SourceOptions } from "./v4-source.ts";

export interface OperatorTldReadOptions {
  claimsDbPath: string;
  communityId: Hex;
  sourceOptions: SharedV4SourceOptions;
  hsd: Pick<HsdRpcClient, "observeNameBinding">;
  pdns: Pick<PowerDnsClient, "getZone" | "getCryptokeys">;
  // The operator's saved setup intent. Never infer the expected nonce or server from observed records.
  expected(tld: string): (Pick<StaticZonePolicy, "nameservers" | "glue"> & {
    network: "regtest" | "main";
    controller: Address;
    holder: string;
    nonce: string;
  }) | null;
}

type Status = "ok" | "wrong" | "missing" | "unknown";
interface RecordCheck {
  type: "TXT" | "NS" | "GLUE4" | "GLUE6" | "DS";
  expected: string | null;
  found: string[] | null;
  status: Status;
}

async function available<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof V4RegistryError && error.code === "indexer_scope_mismatch") throw error;
    return null;
  }
}

async function signedDs(pdns: OperatorTldReadOptions["pdns"], tld: string) {
  const zone = normalizeFqdn(tld);
  const { data } = await pdns.getZone(zone);
  if (!data?.dnssec || normalizeFqdn(data.name) !== zone) return [];
  const keys = await pdns.getCryptokeys(zone);
  return keys
    .filter((key) => key.active && key.published !== false && (key.flags === 257 || ["ksk", "csk"].includes(key.keytype)))
    .map((key) => formatDsString(computeDsFromDnskey(zone, parseDnskeyString(key.dnskey), 2)));
}

function glueValue(type: "GLUE4" | "GLUE6", ns: string, address: string) {
  const ip = type === "GLUE4" ? decodeA(encodeA(address)) : decodeAAAA(encodeAAAA(address));
  return normalizeFqdn(ns) + " " + ip;
}

function observedRecords(obs: HnsNameBindingObservation) {
  // GLUE implies an ordinary nameserver. Issuance counts every standalone _evm NS,
  // so keep even identical delegations for the operator to correct.
  const standalone = obs.nsTargets.map(normalizeFqdn);
  const isEvm = (ns: string) => ns === "_evm." || ns.endsWith("._evm.");
  const glue = [...obs.glue4, ...obs.glue6].map(g => normalizeFqdn(g.ns));
  const servers = new Set([...standalone, ...glue].filter(ns => !isEvm(ns)));
  return {
    confirmations: obs.confirmations,
    txtRecords: obs.txtRecords,
    NS: [...servers, ...standalone.filter(isEvm)],
    GLUE4: obs.glue4.map(g => glueValue("GLUE4", g.ns, g.address)),
    GLUE6: obs.glue6.map(g => glueValue("GLUE6", g.ns, g.address)),
    DS: obs.dsRecords.map(formatDsString),
  };
}

function matchRecords(
  type: Exclude<RecordCheck["type"], "TXT">,
  expected: string[],
  observed: string[] | undefined,
): RecordCheck[] {
  const remaining = [...(observed ?? [])];
  // Reserve all exact matches before pairing replacements, even when several
  // addresses belong to the same server or two keys overlap during rollover.
  const rows = expected.map((value): RecordCheck => {
    const index = remaining.indexOf(value);
    if (index >= 0) return { type, expected: value, status: "ok", found: remaining.splice(index, 1) };
    return { type, expected: value, status: observed ? "missing" : "unknown", found: observed ? [] : null };
  });
  for (const row of rows) {
    if (row.status !== "missing") continue;
    const index = remaining.findIndex(value =>
      !type.startsWith("GLUE") || value.split(" ")[0] === row.expected!.split(" ")[0]);
    if (index >= 0) {
      row.status = "wrong";
      row.found = remaining.splice(index, 1);
    }
  }
  for (const value of remaining) rows.push({ type, expected: null, found: [value], status: "wrong" });
  return rows;
}

async function inspectRecords(options: OperatorTldReadOptions, tld: string, chainId: number, registry: Address) {
  const plan = options.expected(tld);
  if (!plan) return null;
  const binding = formatHnsBindingRecordV5({
    chainId, registry, controller: plan.controller, holder: plan.holder, nonce: plan.nonce, expectedNetwork: plan.network,
  });
  const [observed, ds] = await Promise.all([
    available(async () => {
      const obs = await options.hsd.observeNameBinding(tld);
      if (!obs.synced || obs.tld !== tld || obs.network !== plan.network) return null;
      return observedRecords(obs);
    }),
    available(() => signedDs(options.pdns, tld)),
  ]);
  const servers = plan.nameservers.map(normalizeFqdn);
  const txt: RecordCheck = { type: "TXT", expected: binding, found: null, status: "unknown" };
  if (observed) {
    const parsed = parseHnsBindingRecordsV5(observed.txtRecords, plan.network, { chainId, registry });
    txt.status = parsed.status === "missing" ? "missing"
      : parsed.status === "valid" && parsed.record.raw === binding ? "ok" : "wrong";
    txt.found = observed.txtRecords.map(rr => rr.join("")).filter(value => /names-v5=/i.test(value));
  }
  const nameservers = matchRecords("NS", servers, observed?.NS);
  const records = [txt, ...nameservers];
  for (const type of ["GLUE4", "GLUE6"] as const) {
    const expected = plan.glue.filter(g => g.type === (type === "GLUE4" ? "A" : "AAAA"))
      .map(g => glueValue(type, g.name, g.address));
    records.push(...matchRecords(type, expected, observed?.[type]));
  }
  if (ds?.length) records.push(...matchRecords("DS", ds, observed?.DS));
  else records.push({ type: "DS", expected: null, found: observed?.DS ?? null, status: "unknown" });
  const recordsStatus = (["wrong", "missing", "unknown", "ok"] as const)
    .find(status => records.some(row => row.status === status))!;
  return {
    records, recordsStatus, confirmations: observed?.confirmations ?? null,
    needsSwitch: observed ? nameservers.some(row => row.status === "wrong") : null,
  };
}

type VerifiedSource = Awaited<ReturnType<typeof verifySharedSourceV4>>;
const unknownNamespace = toFunctionSelector("NamespaceUnknown()");
const unknownChain = {
  authorityStatus: "unknown", authorityValidUntil: null, issuanceEnabled: null, salesEnabled: null,
  authority: null, saleConfig: null, policy: null, scope: null, successor: null,
};

async function readNamespace(v: VerifiedSource, row: StoredTldRecord, communityId: Hex) {
  const read = (method: string, ...args: Hex[]) => v.reader.read(v.source.registry, v.abi, method, [row.namespaceId, ...args]);
  let authority: AuthorityStateV4;
  try {
    authority = await read("authority") as AuthorityStateV4;
  } catch (error) {
    if (error instanceof V4RegistryError && error.code === "rpc_error" && error.message.includes(unknownNamespace)) {
      return { ...unknownChain, authorityStatus: "unopened" };
    }
    throw error;
  }
  // opened tracks the first activation of issuance. Configuration can precede it.
  if (!authority.tld || authority.revision === 0n) return { ...unknownChain, authorityStatus: "unopened" };
  const [saleConfig, policy, scope, successor] = await Promise.all([
    read("saleConfig") as Promise<{ salesEnabled: boolean; operator: Address; payee: Address; pirateFeeBps: number; royaltyBps: number }>,
    read("policy") as Promise<{ totalClaimLimit: bigint; totalClaims: bigint; revision: bigint; minFreeLabelLength: number; configured: boolean }>,
    read("scope", communityId) as Promise<ScopeStateV4>,
    read("successor") as Promise<{ active: Address; pending: Address; activateAfter: bigint }>,
  ]);
  return {
    authorityStatus: authority.paused ? "paused" : authority.validUntil <= v.checkTime() ? "expired" : "open",
    authorityValidUntil: authority.validUntil, issuanceEnabled: authority.issuanceEnabled, salesEnabled: saleConfig.salesEnabled,
    authority, saleConfig, policy, scope, successor,
  };
}

// The claims handle exposes labels only. Pin a read transaction for the cursor and
// token totals while checking scope and listing TLDs in the rollback-journal DB.
// Release both handles before waiting for any network reads.
function readLocal(options: OperatorTldReadOptions, tld: string | undefined, recordsOnly: boolean) {
  const source = parseSharedRegistrySourceV4(options.sourceOptions.source);
  const scope = {
    communityId: options.communityId, chainId: source.chainId,
    registry: source.registry, deploymentBlock: source.deployment.blockNumber,
  };
  requireV4(/^0x[0-9a-f]{64}$/i.test(scope.communityId) && source.chainId !== 4326, "invalid_config");
  const claims = openReadOnlyClaimsDb(options.claimsDbPath);
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(options.claimsDbPath.trim(), { readOnly: true });
    db.exec("BEGIN");
    const tip = db.prepare("SELECT block_number, block_hash FROM pirate_v5_indexed_blocks ORDER BY block_number DESC LIMIT 1").get();
    requireV4(claims.assertScopeMatches(scope), "indexer_scope_mismatch");
    const indexedBlockNumber = tip ? BigInt(String(tip.block_number)) : null;
    const counts = db.prepare(`SELECT
      count(*) FILTER (WHERE expires_at > ?) AS activeCount,
      count(*) FILTER (WHERE expires_at <= ? AND expires_at > ?) AS graceCount
      FROM pirate_v5_tokens WHERE namespace_id = ? AND exported = 0 AND superseded = 0 AND owner != ?`);
    const now = options.sourceOptions.now?.() ?? BigInt(Math.floor(Date.now() / 1000));
    const rows = claims.listTlds({ includeRetired: true }).filter(row => !tld || row.tld === tld);
    const totals = rows.map(row => {
      requireV4(row.namespaceId === sharedNamespaceIdFor(row.tld), "indexer_scope_mismatch");
      if (recordsOnly || indexedBlockNumber === null || row.backfilledBlock === null ||
          row.backfilledBlock < indexedBlockNumber) return null;
      return counts.get(now, now, now - V5_GRACE_PERIOD_SECONDS, row.namespaceId, zeroAddress);
    });
    return { source, rows, indexedBlockNumber, indexedHash: tip?.block_hash, totals };
  } finally {
    db?.close();
    claims.close();
  }
}

export async function readOperatorTlds(options: OperatorTldReadOptions, tld?: string, recordsOnly = false) {
  const { source, rows, indexedBlockNumber, indexedHash, totals } = readLocal(options, tld, recordsOnly);
  if (!rows.length) return [];
  const inspections = Promise.all(rows.map(async ({ tld }) => {
    const inspection = await available(() => inspectRecords(options, tld, source.chainId, source.registry));
    return {
      tld, displayTld: parseNameLabel(tld)?.display ?? tld,
      ...(inspection ?? { records: [], recordsStatus: "unknown", needsSwitch: null, confirmations: null }),
    };
  }));
  if (recordsOnly) return inspections;
  const [checks, chain] = await Promise.all([inspections, available(async () => {
    const v = await verifySharedSourceV4({ ...options.sourceOptions, cacheVerifiedDeployment: true });
    const states = await Promise.all(rows.map(row => available(() => readNamespace(v, row, options.communityId))));
    await v.finish();
    return { safe: v.reader.block, states };
  })]);
  const current = chain && chain.safe.number === indexedBlockNumber && chain.safe.hash.toLowerCase() === indexedHash;
  return rows.map(({ tld, namespaceId, claimsEnabled, retired, backfilledBlock }, i) => {
    const total = current ? totals[i] : null;
    const { displayTld, recordsStatus, needsSwitch, confirmations } = checks[i];
    return {
      tld, displayTld, namespaceId, claimsEnabled, retired, ...(chain?.states[i] ?? unknownChain),
      indexUpToDate: !!total, indexedBlockNumber, backfilledBlock, countsKnown: !!total,
      activeCount: total?.activeCount ?? null, graceCount: total?.graceCount ?? null,
      recordsStatus, needsSwitch, confirmations,
    };
  });
}
