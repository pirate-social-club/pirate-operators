import { existsSync } from "node:fs";
import { isIP } from "node:net";
import type { DatabaseSync } from "node:sqlite";
import { hashTypedData, type Hex } from "viem";
import { computeHnsAuthorizationHashV5, formatHnsBindingRecordV5 } from "../packages/community-names/hns-binding.ts";
import { HsdRpcClient } from "../packages/community-names/hns-regtest-dns.ts";
import { parseNameLabel, parseTldLabel } from "../packages/community-names/name-label.ts";
import type { OperatorTldReadOptions } from "../packages/community-names/operator-tld-read.ts";
import { normalizeFqdn } from "../packages/community-names/pirate-zone-publisher.ts";
import { openReadOnlyClaimsDb } from "../packages/community-names/tld-store.ts";
import { scopeAuthorizationTypedDataV4, type ScopeAuthorizationV4 } from "../packages/community-names/v4-claims.ts";
import {
  decodeAAAA, encodeAAAA, isCanonicalTldLabel, parseEvmDelegation, requireNonzeroAddress, requireV4, sharedNamespaceIdFor,
} from "../packages/community-names/v4-codec.ts";
import { sharedRegistryV4Abi } from "../packages/community-names/v4-source.ts";
import type { HsdProofConfig, PirateClaimServerConfig } from "./pirate-name-claim-server.ts";

type Records = NonNullable<ReturnType<OperatorTldReadOptions["expected"]>>;
interface Setup {
  scopeAuthorizationHash: Hex;
  enrollmentEpoch: number;
  entranceLabel: string | null;
  records?: Records;
}

export interface OperatorReadConfig {
  expectedSourceSha256: string;
  expected: Record<string, Setup>;
}

function check(ok: unknown, field: string): asserts ok {
  requireV4(ok, "invalid_config", "operatorNamesRead " + field);
}

function object(raw: unknown, keys?: string[]): Record<string, unknown> {
  check(raw && typeof raw === "object" && !Array.isArray(raw), "requires an object");
  if (keys) check(Object.keys(raw).every(k => keys.includes(k)), "contains unsupported fields");
  return raw as Record<string, unknown>;
}

// The binding hash covers neither the registry deployment nor the community installation.
// Pin the source separately and use the registry's scope digest for the complete authorization.
function scopeHash(config: PirateClaimServerConfig, auth: ScopeAuthorizationV4) {
  return hashTypedData(scopeAuthorizationTypedDataV4(sharedRegistryV4Abi, {
    ...config.source, schema: "pirate.shared-registry-v5-preparation/1",
  }, auth));
}

function nameserver(value: unknown) {
  check(typeof value === "string" && value === value.trim() && value.length > 0, "invalid nameserver");
  const name = normalizeFqdn(value);
  if (name.endsWith("._evm.")) return parseEvmDelegation([name]).record;
  check(name.length <= 254 && name.slice(0, -1).split(".").every(isCanonicalTldLabel), "invalid nameserver");
  return name;
}

export function canonicalGlueAddress(value: unknown, family?: number) {
  check(typeof value === "string" && !value.includes("%") && isIP(value) === (family ?? (value.includes(":") ? 6 : 4)),
    "invalid glue address");
  return value.includes(":") ? decodeAAAA(encodeAAAA(value)) : value;
}

function glueEntry(value: unknown) {
  const item = object(value, ["name", "type", "address", "ttl"]);
  const type = item.type;
  check(type === "A" || type === "AAAA", "invalid glue type");
  return { name: nameserver(item.name), type, address: canonicalGlueAddress(item.address, type === "A" ? 4 : 6) } as const;
}

function sameValues(a: string[], b: string[]) {
  const values = new Set(a);
  return values.size === a.length && a.length === b.length && new Set(b).size === b.length && b.every(v => values.has(v));
}

function parseRecords(raw: unknown, tld: string, auth: ScopeAuthorizationV4, hsd: HsdProofConfig,
  config: PirateClaimServerConfig): Records {
  const data = object(raw, ["network", "controller", "holder", "nonce", "nameservers", "glue"]);
  const { network, holder, nonce } = data;
  const controller = requireNonzeroAddress(data.controller, "invalid_config");
  check(network === hsd.expectedNetwork && controller === auth.controller, "network or controller mismatch");
  check(typeof holder === "string" && typeof nonce === "string" &&
    (!hsd.expectedHolderAddress || hsd.expectedHolderAddress === holder), "holder or nonce mismatch");
  const binding = { network: hsd.expectedNetwork, holder, controller, nonce };
  const { chainId, registry } = config.source;
  formatHnsBindingRecordV5({ ...binding, chainId, registry, expectedNetwork: hsd.expectedNetwork });
  check(computeHnsAuthorizationHashV5({ tld, ...binding }) === auth.namespaceAuthorizationHash.toLowerCase(),
    "binding does not match enrollment");
  check(Array.isArray(data.nameservers) && data.nameservers.length && Array.isArray(data.glue), "incomplete DNS plan");
  const nameservers = data.nameservers.map(nameserver);
  if (hsd.requireEvmDelegation || nameservers.some(name => name.endsWith("._evm."))) {
    const delegation = parseEvmDelegation(nameservers);
    check(delegation.registry === registry && delegation.chainId === BigInt(chainId), "delegation mismatch");
  }
  const glue = data.glue.map(glueEntry);
  const local = (name: string) => name === tld + "." || name.endsWith("." + tld + ".");
  check(new Set(nameservers).size === nameservers.length &&
    new Set(glue.map(g => g.name + " " + g.address)).size === glue.length &&
    glue.every(g => local(g.name) && nameservers.includes(g.name)) &&
    nameservers.every(ns => !local(ns) || glue.some(g => g.name === ns)), "inconsistent nameservers and glue");
  if (hsd.expectedGlueAddresses) {
    check(sameValues([...new Set(glue.map(g => g.address))], hsd.expectedGlueAddresses),
      "glue differs from enrollment");
  }
  return { ...binding, nameservers, glue };
}

export function parseOperatorReadConfig(raw: unknown, config: PirateClaimServerConfig): OperatorReadConfig {
  const input = object(raw, ["expectedSourceSha256", "expected"]);
  check(config.source.chainId !== 4326 && input.expectedSourceSha256 === config.expectedSourceSha256, "source mismatch");
  const plans = object(input.expected);
  const entries = config.tlds ?? [config];
  const expected: Record<string, Setup> = Object.create(null);
  check(Object.keys(plans).length === entries.length, "expected one setup per configured TLD");
  for (const { tld, authorization, hsd = config.hsd } of entries) {
    check(hsd && Object.hasOwn(plans, tld) && parseTldLabel(tld) === tld &&
      authorization.namespaceId === sharedNamespaceIdFor(tld), "missing enrollment");
    const plan = object(plans[tld], ["scopeAuthorizationHash", "enrollmentEpoch", "entranceLabel", "records"]);
    const { enrollmentEpoch, entranceLabel } = plan;
    const scopeAuthorizationHash = scopeHash(config, authorization);
    check(plan.scopeAuthorizationHash === scopeAuthorizationHash, "scope authorization mismatch");
    check(typeof enrollmentEpoch === "number" && Number.isSafeInteger(enrollmentEpoch) && enrollmentEpoch >= 1,
      "invalid enrollment epoch");
    check(entranceLabel === null || (typeof entranceLabel === "string" && parseNameLabel(entranceLabel)?.ascii === entranceLabel),
      "requires an explicit canonical entrance label or null");
    const setup: Setup = { enrollmentEpoch, scopeAuthorizationHash, entranceLabel };
    check(!hsd.requireEvmDelegation || plan.records !== undefined, "missing required delegation plan");
    if (plan.records !== undefined) {
      try {
        setup.records = parseRecords(plan.records, tld, authorization, hsd, config);
      } catch {
        throw new Error(`invalid_config: operatorNamesRead invalid binding or DNS plan for .${tld}`);
      }
    }
    expected[tld] = setup;
  }
  check(expected[config.tld]?.scopeAuthorizationHash === scopeHash(config, config.authorization), "primary scope mismatch");
  for (const service of [config.operatorPolicy, config.operatorWrite, config.memberPayment,
    config.fallingAuction, config.highestBidAuction]) {
    for (const [tld, label] of Object.entries(service?.entranceLabels ?? {})) {
      check(expected[tld]?.entranceLabel === label, "conflicting entrance policy");
    }
  }
  return { expectedSourceSha256: config.expectedSourceSha256, expected };
}

function checkStoredZone(json: string, records: Records) {
  const zone = object(JSON.parse(json));
  if (zone.nameservers !== undefined) {
    check(Array.isArray(zone.nameservers) && sameValues(records.nameservers, zone.nameservers.map(nameserver)),
      "stored nameserver mismatch");
  }
  if (zone.glue !== undefined) {
    const key = (g: Records["glue"][number]) => g.name + " " + g.address;
    check(Array.isArray(zone.glue) && sameValues(records.glue.map(key), zone.glue.map(glueEntry).map(key)),
      "stored glue mismatch");
  }
}

// Inspect existing files read-only before schema bootstrap, scope binding or INSERT OR IGNORE.
export function checkOperatorReadEnrollment(config: PirateClaimServerConfig, parseAuth: (json: string) => ScopeAuthorizationV4) {
  const { expected } = config.operatorNamesRead!;
  const path = config.sqlitePath!;
  const db = existsSync(path) ? openReadOnlyClaimsDb(path) : null;
  try {
    const { chainId, registry, deployment } = config.source;
    const bound = db?.assertScopeMatches({
      communityId: config.authorization.communityId, chainId, registry, deploymentBlock: deployment.blockNumber,
    });
    const rows = db?.listTlds({ includeRetired: true }) ?? [];
    check(!db || bound, "stored enrollment has no scope");
    const byTld = new Map(rows.map(row => {
      check(row.namespaceId === sharedNamespaceIdFor(row.tld), "stored namespace mismatch");
      return [row.tld, row] as const;
    }));
    for (const [tld, plan] of Object.entries(expected)) {
      const row = byTld.get(tld);
      check((row?.enrollmentEpoch ?? 1) === plan.enrollmentEpoch, "enrollment epoch mismatch");
      if (!row) {
        check((db?.installationSequence ?? 1) === 1, "missing restored enrollment");
        continue;
      }
      check(!row.retired && row.authorizationJson &&
        scopeHash(config, parseAuth(row.authorizationJson)) === plan.scopeAuthorizationHash, "stored authorization mismatch");
      if (row.zonePolicyJson !== null && plan.records) checkStoredZone(row.zonePolicyJson, plan.records);
    }
  } finally {
    db?.close();
  }
}

// Issuance compares glue as text. Canonicalize only after HSD has verified the tip and coin,
// so equivalent IPv6 spellings have the same meaning for the proof and the records view.
export class ManagedHsdRpcClient extends HsdRpcClient {
  override async observeNameBinding(tld: string) {
    const observation = await super.observeNameBinding(tld);
    return {
      ...observation,
      glue4: observation.glue4.map(g => ({ ...g, address: canonicalGlueAddress(g.address, 4) })),
      glue6: observation.glue6.map(g => ({ ...g, address: canonicalGlueAddress(g.address, 6) })),
    };
  }
}

export function configuredOperatorReads(config: PirateClaimServerConfig, sqlite: () => DatabaseSync) {
  const { expected } = config.operatorNamesRead!;
  const clients = new Map((config.tlds ?? [config]).map(({ tld, hsd = config.hsd }) => {
    const { nodeUrl, expectedNetwork, apiKey } = hsd!;
    return [tld, new ManagedHsdRpcClient({ nodeUrl, expectedNetwork, apiKey })] as const;
  }));
  function current(tld: string) {
    const plan = expected[tld];
    if (!plan) return null;
    const row = sqlite().prepare("SELECT enrollment_epoch FROM pirate_v4_tlds WHERE tld=? AND namespace_id=? AND retired=0")
      .get(tld, sharedNamespaceIdFor(tld));
    return row?.enrollment_epoch === plan.enrollmentEpoch ? plan : null;
  }
  // The signer has no PowerDNS access. The reader represents unavailable DS evidence as unknown.
  const unavailable = async (): Promise<never> => { throw new Error("dnssec_unavailable"); };
  return {
    expected: (tld: string) => current(tld)?.records ?? null,
    hsd: { observeNameBinding: (tld: string) => clients.get(tld)!.observeNameBinding(tld) },
    pdns: { getZone: unavailable, getCryptokeys: unavailable },
    entranceLabel(tld: string) {
      const plan = current(tld);
      check(plan, "entrance policy unavailable for this enrollment");
      return plan.entranceLabel;
    },
  };
}
