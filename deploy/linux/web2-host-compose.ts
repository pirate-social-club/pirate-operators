/** Compose the private files for one fresh Web2 host from three sources: the
 * administrator's choices, the operator's public services file and facts that
 * setup measured on the host. The stock checks validate every part. Nothing
 * here signs, sends or contacts anything. */
import assert from "node:assert/strict";
import { readdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { bytes32, canonical, exact, hashJson, hashText, insist, object } from "../../packages/community/common.ts";
import { parsePolicyDocument, policyDocument } from "../../packages/community/hosted-enrollment.ts";
import { CATALOG_OWNER_POLICY_HASH, CATALOG_OWNER_POLICY_VERSION } from "../../packages/community/owner-policy.ts";
import { DANCE_PRIVATE_MEDIA_POLICY } from "../../packages/dance/contracts.ts";
import { publicReport } from "../../packages/community/public-report.ts";
import { recognitionProfile } from "../../packages/recognition/intent.ts";
import { quicknetOffchainSource } from "../../packages/rewards/quicknet-authority.ts";
import { quicknetRelayOrigins, quicknetRuntimePin, rewardProgramScope, web2RewardProfile } from "../../packages/rewards/validation.ts";
import { parseCanonicalDanceSourceV2 } from "../../services/dance-canonical-verdict-publisher.ts";
import { songEngagementScope } from "../../services/song-verification.ts";
import { parseSpeechAdmissionPolicy } from "../../services/study-speech-admission.ts";
import { hash } from "./backend-state.ts";
import { returnedEnsSource, type CopiedLearning } from "./community-return-names.ts";
import { hnsEntranceTlsFrom, type HnsRedirectTls } from "./hns-redirect-entrance.ts";
import { canonicalDigest, readPrivateJSON } from "./installed-records.ts";
import type { Web2BootstrapRelease } from "./installed-release.ts";
import { publicIngressFrom, type PublicIngress } from "./public-ingress.ts";
import { primaryAdmission, requireRegistrarPins, type PrimaryIdentity } from "./primary-admission.ts";
import { authorPaths, refuseLegacyRight, requirePrivateWriter, type PrivateWriter } from "./web2-live-release.ts";
import { requireCanonicalTrust } from "./shared-ingress.ts";
import { SONG_ENGAGEMENT_MIGRATION } from "./web2-append-only-migrations.ts";
import type { Web2HostAgentConfig } from "./web2-host-agent.ts";
import { hostEnsMirror, hostMirrors, type HostEnsMirror } from "./web2-host-ens-mirror.ts";
import type { HostIdentities } from "./web2-host-keys.ts";
import type { SpeechRaises } from "./web2-maintenance-transition.ts";
import { TEN_YEAR_OWNER_WINDOW_SECONDS } from "./web2-grant-contract.ts";
import { TEN_YEAR_OWNER_WINDOW_MS, type Web2HostProvisionConfig } from "./web2-host-provision.ts";
import { validateWeb2PolicyFeatures, type Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";
import { wizardManagedTelegram } from "./web2-telegram-release.ts";

export const HOST_FEATURES = ["study", "karaoke", "dance", "live", "rewards", "telegram"] as const;
type Feature = (typeof HOST_FEATURES)[number];
type Json = Record<string, unknown>;
const ZERO = "0x" + "0".repeat(40);
const ROLES = ["application", "database", "objects", "jobs", "scheduler", "assets"];

/** What setup chose or measured. Every path is absolute and canonical. */
export interface HostFacts {
  schema: "pirate.web2-host-facts/1";
  installationId: string;
  hostname: string;
  serverIpv4: string;
  serviceUser: string;
  features: Feature[];
  paths: {
    state: string; plans: string; keys: string; runtime: string; issuer: string; signed: string;
    systemd: string; canonicalCa: string; caddy: string; docker: string; dockerSocket: string;
    /** Unpacked release tools. The installed release may not exist yet. */
    tools: string;
  };
  ports: { front: number; inner: number; upstream: number };
  units: { web: string; agent: string };
  containerName: string;
  network: string;
  daemonId: string;
  /** `Config` of the measured container that never started. */
  containerConfig: Json;
  drawing?: { drawingKeyFile: string; drawingWallet: string };
  ensMirrorAdmissionFile?: string;
  /** SHA-256 of that file, measured just before composition. */
  ensMirrorAdmissionSha256?: string;
  /** The page that setup packed itself, so the operator cannot list it. */
  ensMirrorRootCid?: string;
  memberSha256?: string;
  /** The page where visitors report a post. Without one the site shows no Report. */
  reportUrl?: string;
  /** The optional Handshake name that redirects to this site. */
  redirect?: HnsRedirectTls;
  /** A primary still requires independent registrar admission. */
  primary?: HnsRedirectTls;
  /** The amounts that upgrades of a community that comes back had raised. */
  speechUnits?: SpeechRaises;
  /** What the lost site's lessons and Karaoke takes name. They go on only with the same values. */
  learning?: CopiedLearning;
  /** This community comes back from a copy, so its publisher has paid for posts already. */
  returning?: true;
  /** Existing local admission. It is never a public writer listener. */
  playback?: { writerHost: string; gatewayHost: string; paidOwner: string; privateWriter: PrivateWriter };
  /** The Swarm writer on this same server, as its own installer reported it. */
  writer?: { writerHost: string; gatewayHost: string; paidOwner: string; siteNetwork: string };
  /** Digest of the host's gen-1 service-auth credential bound for readback/2 on shared installs. */
  serviceCredentialSha256?: string;
}
export interface HostIssuer { issuerDigest: string; trust: { keyId: string; spki: string } }
export interface HostFiles {
  provision: Web2HostProvisionConfig; temporaryAgent: Web2HostAgentConfig; agent: Web2HostAgentConfig;
  lifetimes: Json; preflight: Json; applicationProfile: Json; funding: Funding;
  ensMirror?: HostEnsMirror;
}
/** 0.0001 test ETH, enough for a returning site to go on posting. A post cost about
 * 378,000,000,000 wei on the test network (2026-12-23), so this is about 260 posts at
 * that price. It also covers three posts at the most that the site ever pays for one. */
const RETURN_PUBLISHER_WEI = 100_000_000_000_000n;
/** Accounts that someone else must fund. Setup only reads their balances. */
export interface Funding { rpcUrl: string; accounts: { name: string; address: string; minimumWei: string }[] }

const fields = (value: unknown, required: string[], optional: string[] = []) => {
  const row = object(value);
  exact(row, [...required, ...optional.filter(key => Object.hasOwn(row, key))]);
  return row;
};
const word = (value: unknown, code: string) => {
  insist(typeof value === "string" && value.length > 0 && value.length <= 8192, code);
  return value;
};
const address = (value: unknown) => {
  insist(typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value) && !/^0x0+$/.test(value), "host_setup_address_invalid");
  return value.toLowerCase() as `0x${string}`;
};
const endpoint = (value: unknown) => {
  const url = new URL(word(value, "host_setup_url_invalid"));
  insist(url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash, "host_setup_url_invalid");
  return url;
};
const fileDigest = async (path: string) => hash(await readFile(path));

/** `<REPLACE...`, `<UPPER_CASE>` or a typed `<MADE_BY_STEP|STRING|...>`. Lower
 * case markup and comparison signs are ordinary text. */
const PLACEHOLDER = /<REPLACE|<[A-Z][A-Z0-9_|-]+>|<[A-Z][A-Z0-9_-]*\|[^>]*>/;

/** Refuse a template field that nobody filled in. A signature would make it
 * permanent. The code names the field in lower case, and never its value. */
export function refusePlaceholders(value: unknown, path: readonly string[] = []): void {
  if (typeof value === "string") {
    if (!PLACEHOLDER.test(value)) return;
    // Only a fixed code reaches the operator, so an unusual name is shortened
    // to the part that a code can hold.
    const names = path.map(name => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase());
    const odd = names.findIndex(name => !/^[a-z0-9_]{1,40}$/.test(name));
    const shown = odd < 0 ? names : names.slice(0, odd);
    while (shown.join("_").length > 60) shown.pop();
    throw new Error(["host_setup_placeholder_in", ...(shown.length ? shown : ["services"])].join("_"));
  }
  if (Array.isArray(value)) value.forEach((item, index) => refusePlaceholders(item, [...path, String(index)]));
  else if (value !== null && typeof value === "object") for (const [name, item] of Object.entries(value)) {
    refusePlaceholders(name, path);
    refusePlaceholders(item, [...path, name]);
  }
}

/** Closed shape. A field that the host decides cannot be supplied here. */
export function hostServices(input: unknown, features: readonly Feature[],
  setup?: { returning?: true; rewardsProgramId: string }) {
  const row = fields(input, ["schema", "chainRpcUrl", "signing", "managedInputsTrust", "enrollment", "deployment",
    "signingKeyId", "moderationSigner", "recognition", "controller", "publishingWindow", "communityId", "funding"],
    ["learning", "dance", "live", "rewards", "mirrors", "songEngagement"]);
  insist(row.schema === "pirate.web2-host-services/1", "host_setup_services_schema_invalid");
  const has = (name: Feature) => features.includes(name);
  insist(new Set(features).size === features.length && features.every(name => HOST_FEATURES.includes(name)),
    "host_setup_features_invalid");
  insist(!has("rewards") || has("karaoke"), "host_setup_rewards_requires_karaoke");
  for (const [section, selected] of [["learning", has("study") || has("karaoke")], ["dance", has("dance")],
    ["live", has("live")], ["rewards", has("rewards")]] as const)
    insist(Object.hasOwn(row, section) === selected, `host_setup_${section}_selection_mismatch`);
  let songEngagement;
  if (Object.hasOwn(row, "songEngagement")) {
    const choice = object(row.songEngagement);
    const requested = Object.hasOwn(choice, "requested");
    const { veryAppId } = fields(choice, [requested ? "requested" : "enabled", "veryAppId"]);
    const communityId = bytes32(row.communityId), scope = songEngagementScope(communityId);
    const code = "host_setup_song_engagement_invalid";
    const rewardsAppId = has("rewards") ? object(row.rewards).veryAppId : null;
    insist(typeof veryAppId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(veryAppId) && scope !== "0", code);
    const schema = "pirate.song-engagement/1", purpose = "song-engagement";
    const identity = { communityId, scope, appId: veryAppId };
    if (requested) {
      // Record a request only. The host supplies no transport or store authority.
      insist(choice.requested === true && setup && (setup.returning === undefined || setup.returning === true), code);
      const rewardsScope = has("rewards") ? rewardProgramScope(setup.rewardsProgramId).externalNullifier : null;
      insist(rewardsScope !== scope && (!has("rewards") ||
        (typeof rewardsAppId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(rewardsAppId))), code);
      songEngagement = { schema, requested: true, purpose, ...identity, rewardsAppId, rewardsScope };
    } else {
      insist(choice.enabled === false && rewardsAppId !== veryAppId, code);
      songEngagement = { schema, enabled: false, purpose, ...identity };
    }
  }
  const signing = fields(row.signing, ["origin", "closureSha256"]);
  let closure: string;
  try { closure = bytes32(signing.closureSha256); }
  catch { throw Error("host_setup_closure_invalid"); }
  const trust = fields(row.managedInputsTrust, ["keyId", "spki"]);
  const enrollment = fields(row.enrollment, ["notice", "policy"]);
  const policy = policyDocument(parsePolicyDocument(enrollment.policy));
  const notice = word(enrollment.notice, "host_setup_notice_invalid");
  insist(hashText(notice) === policy.noticeSha256, "host_setup_notice_mismatch");
  const deployment = fields(row.deployment, ["freshness", "ipfsGateways", "managedOrigin", "postingPeriod", "posts"]);
  insist(Array.isArray(deployment.ipfsGateways) && deployment.ipfsGateways.length > 0, "host_setup_gateways_required");
  const window = fields(row.publishingWindow, ["validFrom", "expiresAt"]);
  // Registration sends no gas, so the operator states what the publisher needs.
  const funding = fields(row.funding, ["publisherMinimumWei"], ["drawingMinimumWei"]);
  const least = (value: unknown) => {
    insist(typeof value === "string" && /^[1-9][0-9]{0,30}$/.test(value), "host_setup_funding_invalid");
    return value;
  };
  return {
    row, policy, notice, deployment, window, ...(songEngagement && { songEngagement }), publisherMinimumWei: least(funding.publisherMinimumWei),
    drawingMinimumWei: funding.drawingMinimumWei === undefined ? undefined : least(funding.drawingMinimumWei),
    rpcUrl: (endpoint(row.chainRpcUrl), row.chainRpcUrl as string),
    signing: { origin: endpoint(signing.origin).origin, closure },
    trust: { keyId: word(trust.keyId, "host_setup_trust_invalid"), spki: word(trust.spki, "host_setup_trust_invalid") },
    recognition: recognitionProfile(row.recognition),
    mirrors: row.mirrors === undefined ? undefined : hostMirrors(row.mirrors),
    controller: address(row.controller),
    moderationSigner: address(row.moderationSigner),
    signingKeyId: word(row.signingKeyId, "host_setup_signing_key_id_invalid"),
  };
}

function consent(input: unknown) {
  const row = fields(input, ["version", "text", "publicityText", "admission"]);
  const text = word(row.text, "host_setup_consent_invalid"), publicity = word(row.publicityText, "host_setup_consent_invalid");
  insist(text.length <= 4096 && text.includes(publicity) && row.admission === "admitted", "host_setup_consent_invalid");
  return { version: word(row.version, "host_setup_consent_invalid"), text, termsHash: hashText(text),
    admission: "admitted" as const, publicityPolicyHash: hashText(publicity) };
}

/** The speech limits, checked by the parser that the running services use. They
 * cannot change after signing, so a misspelt name or an impossible value must
 * stop here. The host supplies `communityId`, so the file cannot. */
function speechLimits(input: unknown, communityId: string) {
  const code = "host_setup_speech_admission_invalid";
  insist(input !== null && typeof input === "object" && !Object.hasOwn(input, "communityId"), code);
  try {
    parseSpeechAdmissionPolicy({ ...object(input), communityId });
  } catch {
    insist(false, code);
  }
  return input;
}

/** Load the check from this release. A release without it cannot run a sender. */
export async function drawingRelease() {
  const module = "./web2-drawing-key.ts";
  try {
    return await import(module) as { verifyWeb2DrawingKeySelection(graph: unknown, selection: unknown): Promise<void> };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_MODULE_NOT_FOUND")
      throw new Error("host_setup_drawing_sender_unsupported_by_release");
    throw error;
  }
}

/** The container and its paths. Nothing here depends on the services file. */
async function hostTarget(facts: HostFacts, bootstrap: Web2BootstrapRelease) {
  const { paths, installationId } = facts, release = bootstrap.root;
  const at = (...parts: string[]) => join(paths.state, ...parts);
  const privateLive = facts.primary && facts.features.includes("live");
  if (privateLive) await refuseLegacyRight(at("inputs"));
  const readOnly = [...(privateLive ? [authorPaths(installationId).control] : []), paths.plans, at("maintenance"), at("admission"), at("inputs"),
    ...(facts.drawing ? [join(paths.keys, "drawing")] : [])];
  const writable = [at("data"), at("native"), paths.runtime];
  return {
    installationId, daemonId: facts.daemonId, docker: paths.docker, dockerSha256: await fileDigest(paths.docker),
    socket: paths.dockerSocket, dockerConfig: at("docker-config"), stateRoot: paths.state,
    maintenanceDirectory: at("maintenance"), resourceDirectory: at("resources"), outputDirectory: at("output"),
    cwd: paths.state, environment: { HOME: paths.state, PATH: "/usr/bin:/bin" }, hostWriters: [],
    allowedReadOnlyRoots: readOnly, allowedWritableRoots: writable,
    containers: [{
      key: "application", name: facts.containerName, imageId: bootstrap.imageId, ingress: true, user: "1000:1000",
      configurationDigest: canonicalDigest({ ...facts.containerConfig, Image: bootstrap.imageId }),
      argv: [join(release, "toolchain/node"), join(release, "full-launch.mjs"), join(paths.plans, "web2-launch.json")],
      roles: ROLES, network: facts.network,
      mounts: [...readOnly.map(path => ({ source: path, target: path, readOnly: true })),
        ...writable.map(path => ({ source: path, target: path, readOnly: false }))],
      ports: [{ ip: "127.0.0.1", host: facts.ports.upstream, container: 8443 }],
    }],
  };
}

const hostGraph = (facts: HostFacts, release: string) => ({
  installationId: facts.installationId, releaseRoot: release, schemaPath: join(release, "workerd.capnp"),
  migrationPlanFile: join(release, "migration-plan.json"), listenAddress: "0.0.0.0:8443",
});
const hostUpstream = (port: number) => "https://127.0.0.1:" + port;

/** Only what the shipment receiver reads, so import can run before the services
 * exist. It is never signed. The receiver checks the final file again. */
export async function composeLayout(facts: HostFacts, bootstrap: Web2BootstrapRelease) {
  const { installationId, paths } = facts;
  return {
    schema: "pirate.linux-web2-host-provision/1", installationId, bootstrapBody: bootstrap,
    directories: { bindingDirectory: paths.plans, nativeRuntimeDirectory: paths.runtime },
    bindingPolicyBody: {
      schema: "pirate.web2-runtime-binding-policy/1", generation: 1, installationId,
      bootstrapArtifactDigest: bootstrap.artifactDigest, bootstrapSourceDigest: bootstrap.sourceDigest,
      bindingDirectory: paths.plans, nativeRuntimeDirectory: paths.runtime, ingress: { upstream: hostUpstream(facts.ports.upstream) },
      graph: { ...hostGraph(facts, bootstrap.root), stateRoots: { configuration: paths.plans } },
      target: await hostTarget(facts, bootstrap),
    },
  };
}

export function selectHostTls(facts: Pick<HostFacts, "primary" | "redirect" | "writer">): PublicIngress["tls"] {
  if (!Object.hasOwn(facts, "primary")) return { kind: "public-acme", directory: "https://acme-v02.api.letsencrypt.org/directory" };
  assert(!Object.hasOwn(facts, "redirect") && !Object.hasOwn(facts, "writer"), "hns_primary_selection_invalid");
  return { kind: "hns-primary", entrance: hnsEntranceTlsFrom(facts.primary) };
}

type HostIngressFacts = Pick<HostFacts, "schema" | "hostname" | "features" | "primary" | "redirect" | "writer" |
  "playback" | "serverIpv4" | "returning"> & {
  paths: Pick<HostFacts["paths"], "state" | "caddy">;
  ports: Pick<HostFacts["ports"], "upstream">;
};

type IngressIdentity = Pick<HostIdentities, "hostname" | "upstreamCaSha256">;
type VerifiedHost = { hostFingerprint: string; identities: HostIdentities };

export function composeHostIngress(facts: HostIngressFacts, identities: IngressIdentity, verified?: VerifiedHost) {
  return describeIngress(facts, identities, verified, false);
}

async function describeIngress(facts: HostIngressFacts, identities: IngressIdentity,
  verified: VerifiedHost | undefined, firstSetup: boolean, phone?: PublicIngress["phone"],
  prepareReturn?: (ingress: PublicIngress, approval: "prior" | "current") => Promise<void>) {
  const { paths, hostname } = facts;
  insist(facts.schema === "pirate.web2-host-facts/1" && identities.hostname === hostname, "host_setup_facts_invalid");
  const tls = selectHostTls(facts);
  const privateLive = tls.kind === "hns-primary" && facts.features.includes("live");
  const checkedPrimary = tls.kind === "hns-primary" && (privateLive || facts.returning === true);
  if (privateLive) {
    const writer = requirePrivateWriter(facts.playback?.privateWriter, facts.serverIpv4);
    assert(verified && verified.identities === identities && writer.serviceHash === verified.identities.swarmTokenSha256 &&
      writer.feedOwner === verified.identities.addresses["live-feed"], "hns_primary_live_refused");
  } else assert(!facts.playback && !(checkedPrimary && Object.hasOwn(facts, "playback")), "private_live_requires_primary");
  if (checkedPrimary) {
    assert(verified && verified.identities === identities, "hns_primary_placement_invalid");
    tls.placement = { ipv4: facts.serverIpv4, ipv6: null, hostFingerprint: verified.hostFingerprint };
  }
  const at = (...parts: string[]) => join(paths.state, ...parts);
  const ingress = publicIngressFrom({
    schema: "pirate.linux-public-ingress/1", origin: "https://" + hostname, upstream: hostUpstream(facts.ports.upstream),
    upstreamServerName: hostname, upstreamCaFile: at("inputs", "upstream-ca.crt"), upstreamCaSha256: identities.upstreamCaSha256,
    executable: paths.caddy, executableSha256: await fileDigest(paths.caddy), configurationFile: at("Caddyfile"),
    dataDirectory: at("ingress-data"), httpPort: 80, httpsPort: 443,
    tls, ...(phone && { phone }),
    ...(facts.redirect ? { hnsRedirect: facts.redirect } : {}),
    ...(facts.writer ? { writer: { writerHost: facts.writer.writerHost, gatewayHost: facts.writer.gatewayHost,
      siteNetwork: facts.writer.siteNetwork, siteIpv4: facts.serverIpv4 } } : {}),
  });
  if (checkedPrimary) {
    // Only an empty first installation can prepare before enrollment. A
    // fragment, numbered history or previous Wizard still takes the strict path.
    if (privateLive && firstSetup && (await readdir(at("wizard"))).length === 0) return ingress;
    const approval = await readPrivateJSON<{ body: PrimaryIdentity }>(at("wizard", "primary-approval.json"), 8192)
      .catch(() => { throw Error("hns_primary_approval_missing"); });
    const refusal = await primaryAdmission(ingress, { ...approval.body, communityId: verified!.identities.communityId }, true);
    if (refusal === "hns_primary_approval_mismatch" && prepareReturn) await prepareReturn(ingress, "prior");
    else if (refusal) throw Error(refusal);
    // A new placement approval cannot authorize dropping the old Live policy.
    else if (prepareReturn) await prepareReturn(ingress, "current");
  }
  return ingress;
}

export async function measuredHostFingerprint({ daemonId, installationId, paths }:
  Pick<HostFacts, "daemonId" | "installationId"> & { paths: Pick<HostFacts["paths"], "state"> }) {
  const machineId = (await readFile("/etc/machine-id", "utf8")).trim();
  insist(/^[a-f0-9]{32}$/.test(machineId), "host_setup_machine_id_invalid");
  return canonicalDigest({ machineId, daemonId, installationId, stateRoot: paths.state });
}

export async function composeHost(input: {
  facts: HostFacts; services: unknown; identities: HostIdentities; issuer: HostIssuer;
  bootstrap: Web2BootstrapRelease; now: number; firstSetup?: boolean;
}): Promise<HostFiles> {
  const { facts, identities, issuer, bootstrap } = input;
  if (Object.hasOwn(facts, "primary")) requireRegistrarPins();
  const { paths, ports, installationId, hostname } = facts;
  insist(facts.schema === "pirate.web2-host-facts/1" && identities.hostname === hostname, "host_setup_facts_invalid");
  refusePlaceholders(input.services);
  const services = hostServices(input.services, facts.features,
    { returning: facts.returning, rewardsProgramId: identities.rewardsProgramId });
  const { reportUrl } = publicReport(facts.reportUrl);
  insist(facts.reportUrl === undefined || reportUrl, "host_setup_report_url_invalid");
  const { row, policy, deployment, songEngagement } = services;
  insist(row.communityId === identities.communityId, "host_setup_services_community_mismatch");
  {
    const { name, sha256, statements, needs: [first] } = SONG_ENGAGEMENT_MIGRATION;
    const plan = await readFile(join(paths.tools, "migration-plan.json"));
    const code = "host_setup_song_engagement_migration_required";
    insist(hash(plan) === bootstrap.files["migration-plan.json"], code);
    const parsed = JSON.parse(plan.toString("utf8"));
    insist(parsed?.schema === "pirate.linux-migration-plan/1" && Array.isArray(parsed.migrations), code);
    const inventory = Object.keys(bootstrap.files).filter(path => /^sql\/\d{4}_/.test(path)).map(path => path.slice(4));
    const source = "apps/community-wizard/infra/migrations/";
    // Return checks the original ledger separately. Never apply its exception to a fresh installation.
    const historical = facts.returning === true && !songEngagement && parsed.web2Schema?.schema === "pirate.linux-web2-schema/1" &&
      parsed.migrations.some((entry: Json) => entry?.name === first) &&
      parsed.migrations.every((entry: Json) => typeof entry?.name === "string" && entry.name < "0033") &&
      inventory.every(file => file < "0033") && !Object.hasOwn(bootstrap.files, "source/" + source + name);
    if (!historical) {
      const required = parsed.migrations.filter((entry: Json) => typeof entry?.name === "string" && /^(0002|0033)_/.test(entry.name));
      insist(required.length === 2 && required[0].name === first && required[1].name === name &&
        required[1].statements?.length === statements, code);
      for (const entry of required) {
        const pin = entry.name === name ? sha256 : "d88276395d3bf52dfbaaa3eee87c5c37b189f71b1cc111ab8de7558fb3ee30f4";
        const original = source + entry.name;
        insist(inventory.filter(file => file.slice(0, 4) === entry.name.slice(0, 4)).length === 1 &&
          (!Object.hasOwn(bootstrap.files, "source/" + original) || bootstrap.files["source/" + original] === pin) &&
          (!bootstrap.sourceHashes || !Object.hasOwn(bootstrap.sourceHashes, original) || bootstrap.sourceHashes[original] === pin) &&
          bootstrap.files["sql/" + entry.name] === pin && entry.sha256 === pin &&
          typeof entry.sql === "string" && hash(entry.sql) === pin, code);
        // Only these pinned files have this simple split. The final newline belongs to the last statement.
        const parts = entry.sql.split(/(?<=;)(?=\s*\S)/);
        insist(Array.isArray(entry.statements) && entry.statements.length === parts.length &&
          parts.every((part: string, i: number) => entry.statements[i] === part), code);
      }
    }
  }
  const has = (name: Feature) => facts.features.includes(name);
  const origin = "https://" + hostname, inputs = join(paths.state, "inputs"), release = bootstrap.root;
  const at = (...parts: string[]) => join(paths.state, ...parts), input_ = (name: string) => join(inputs, name);
  const issuedAt = Math.floor(input.now / 1000) * 1000, expiresAt = issuedAt + TEN_YEAR_OWNER_WINDOW_MS;
  const publisher = identities.addresses.publisher as `0x${string}`;
  const publisherCustody = { keyReference: "publisher", generation: 1, publisher };
  const stateRoots = {
    configuration: paths.plans, database: at("data", "db"), objects: at("data", "objects"),
    jobs: at("data", "jobs"), scheduler: at("data", "scheduler"), readiness: at("data", "readiness"),
  };
  const firstGrantWindow =
    typeof services.window.validFrom === "number" &&
    Number.isSafeInteger(services.window.validFrom) &&
    typeof services.window.expiresAt === "number" &&
    Number.isSafeInteger(services.window.expiresAt) &&
    services.window.expiresAt - services.window.validFrom === TEN_YEAR_OWNER_WINDOW_SECONDS
      ? { validFrom: services.window.validFrom, expiresAt: services.window.expiresAt }
      : undefined;
  const origins = [origin, services.rpcUrl, ...deployment.ipfsGateways as string[], deployment.managedOrigin,
    ...(facts.serviceCredentialSha256 !== undefined ? [policy.serviceOrigin] : []),
    services.recognition.origin, "https://api.elevenlabs.io"];

  let live: Json | undefined;
  if (has("live")) {
    const writer = facts.playback ?? facts.writer;
    // The writer on this server names itself, so the services file must not.
    const chosen = writer ? { ...fields(row.live, ["hostWallet", "gnosisRpcUrls"]), swarmNodeUrl: "https://" + writer.writerHost,
      swarmGatewayUrl: "https://" + writer.gatewayHost, paidOwner: writer.paidOwner } : object(row.live);
    const paid = Object.hasOwn(chosen, "paidOwner");
    const selected = fields(chosen, ["hostWallet", "swarmNodeUrl", "swarmGatewayUrl",
      ...(paid ? ["paidOwner", "gnosisRpcUrls"] : ["postageBatchId"])]);
    live = { schema: "pirate.web2-live-policy/1", enabled: true, ...selected,
      ...(facts.playback ? { privateWriter: facts.playback.privateWriter } : { nodeAuthTokenFile: input_("swarm-auth.txt") }),
      feedKeyFile: input_("live-feed.hex") };
    origins.push(selected.swarmNodeUrl, ...(paid ? selected.gnosisRpcUrls as string[] : []));
  }

  const practice: Json = { schema: "pirate.web2-private-practice-policy/1" };
  let learning: Json | undefined, danceWindow: Json | undefined;
  if (has("study") || has("karaoke")) {
    learning = fields(row.learning, ["contract", "paymentToken", "speechAdmission"]);
    practice.learning = {
      study: has("study"), karaoke: has("karaoke"), contract: address(learning.contract),
      releaseHash: facts.learning?.releaseHash ?? bootstrap.artifactDigest, speechAdmission: speechLimits(learning.speechAdmission, identities.communityId),
      speechBudget: { service: "operator", className: "SpeechBudget" },
      karaokeOperator: {
        service: "operator", address: identities.addresses.operator, issuerAddress: publisher,
        operatorKeyFile: input_("operator.hex"), signerKeyFile: input_("publisher.hex"),
        stateRoot: at("data", "operator"), origin, communityAddress: services.controller,
        paymentToken: address(learning.paymentToken), paymentsContract: ZERO, paymentChainId: 6343, signatureChainId: 6343,
        rpcUrl: services.rpcUrl, realtimeSpeechUrl: "wss://api.elevenlabs.io/v1/speech-to-text/realtime",
        quoteValidFrom: issuedAt / 1000, quoteValidUntil: expiresAt / 1000, cutoff: expiresAt / 1000,
        ...facts.learning?.window,
      },
    };
  }
  if (has("dance")) {
    const dance = fields(row.dance, ["source", "captureTtlMs", "rulesDocument", "rubricText", "consent", "ownerWindow"],
      ["reviewerConsent"]);
    const { source } = parseCanonicalDanceSourceV2(JSON.stringify(dance.source));
    insist(source.domain.communityId.toLowerCase() === identities.communityId.toLowerCase(), "host_setup_dance_community_mismatch");
    danceWindow = fields(dance.ownerWindow, ["validFromSeconds", "expiresAtSeconds"]);
    practice.dance = {
      source: dance.source, rendererService: "dance-renderer", rendererStateRoot: at("data", "dance-renderer"),
      publisherKeyFile: input_("publisher.hex"),
      policy: {
        version: "pirate.dance-private-policy/2", configurationRevision: 2, rulesEpoch: 0, mediaEpoch: 0,
        captureTtlMs: dance.captureTtlMs, rulesDocument: word(dance.rulesDocument, "host_setup_dance_text_invalid"),
        rubricText: word(dance.rubricText, "host_setup_dance_text_invalid"),
        mediaPolicyDocument: canonical(DANCE_PRIVATE_MEDIA_POLICY), consent: consent(dance.consent),
        ...(dance.reviewerConsent === undefined ? {} : { reviewerConsent: consent(dance.reviewerConsent) }),
      },
    };
  }
  const drawing = facts.drawing;
  insist(!drawing || has("rewards"), "host_setup_drawing_sender_requires_rewards");
  insist(Boolean(drawing) === (services.drawingMinimumWei !== undefined), "host_setup_funding_invalid");
  // The release refuses this too, but only after the host policy is signed.
  insist(drawing?.drawingWallet.toLowerCase() !== services.controller, "reward_drawing_wallet_role", 409);
  if (has("rewards") || (songEngagement && Object.hasOwn(songEngagement, "requested")))
    origins.push("https://bridge.very.org", "https://verify.very.org");
  if (has("rewards")) {
    const rewards = fields(row.rewards, ["token", "decimals", "operatorWallet", "payoutWallet", "veryAppId", "rpcUrl", "group"]);
    const group = fields(rewards.group, ["numerator", "denominator", "prizeAtomic", "delayMs", "sealMarginMs"]);
    insist(address(rewards.token) === address(learning!.paymentToken), "host_setup_rewards_token_mismatch");
    const profile = {
      schema: "pirate.manual-rewards/1", mode: "quicknet-6343", chainId: 6343, ticketWallet: "",
      programId: identities.rewardsProgramId, token: address(rewards.token), decimals: rewards.decimals,
      operatorWallet: address(rewards.operatorWallet), payoutWallet: address(rewards.payoutWallet),
      veryAppId: rewards.veryAppId, rpcUrl: rewards.rpcUrl,
      resultSourceHash: quicknetOffchainSource({ operator: identities.addresses.operator, issuer: publisher,
        contract: address(learning!.contract), token: address(rewards.token) }),
      quicknet: { ...group, verifierCodeHash: quicknetRuntimePin },
      ...(drawing ? { drawingWallet: drawing.drawingWallet } : {}),
    };
    if (drawing) await drawingRelease();
    practice.rewards = { profile: web2RewardProfile(JSON.stringify(profile)),
      ...(drawing ? { drawingKeyFile: drawing.drawingKeyFile } : {}) };
    origins.push(...quicknetRelayOrigins, rewards.rpcUrl);
  }

  const root = facts.ensMirrorRootCid, listed = services.mirrors ?? [];
  const mirrors = root === undefined || listed.includes(root) ? services.mirrors : hostMirrors([...listed, root]);
  const ensMirror = await hostEnsMirror({ mirrors, admissionFile: facts.ensMirrorAdmissionFile,
    admissionSha256: facts.ensMirrorAdmissionSha256,
    trust: issuer.trust, installationId, origin, communityId: identities.communityId,
    sourceHead: bootstrap.sourceHead });
  const member = ensMirror?.member;
  if (member || facts.memberSha256 || (!facts.returning && facts.primary && root)) {
    insist(facts.primary && member && root && root === ensMirror?.rootCid &&
      canonicalDigest(member) === facts.memberSha256 && member.phone.ipv4 === facts.serverIpv4 &&
      member.inventorySha256 === bootstrap.files["member/inventory.json"] &&
      member.packerSha256 === bootstrap.files["member/pack-member.mjs"], "host_setup_ens_member_changed");
  }
  const release_ = { sourceHead: bootstrap.sourceHead, sourceTree: bootstrap.sourceTree, artifactDigest: bootstrap.artifactDigest,
    sourceDigest: bootstrap.sourceDigest, imageId: bootstrap.imageId };
  const applicationSource = "services/community-application.ts";
  const applicationProfile: Json = {
    schema: "pirate.stage-linux-application/1", installationId, origin, chainId: 6343,
    communityKey: identities.communityKey, communityId: identities.communityId, controller: services.controller, publisher,
    recognitionProfileHash: services.recognition.sha256, managedOrigin: deployment.managedOrigin,
    feedSigningId: services.signingKeyId, ipfsGateways: deployment.ipfsGateways, release: release_,
    application: { role: "application", module: "application.mjs", sha256: bootstrap.files["application.mjs"],
      source: applicationSource, sourceSha256: bootstrap.files["source/" + applicationSource] },
  };
  const hostFingerprint = await measuredHostFingerprint(facts);
  let checkReturnGuard: (() => Promise<void>) | undefined;
  const ingress = await describeIngress(facts, identities, { identities, hostFingerprint },
    input.firstSetup === true && !facts.returning, member?.phone,
    facts.returning === true ? async (ingress, approval) => {
      const { assertClosedNameReturn } = await import("./closed-name-return.ts");
      checkReturnGuard = await assertClosedNameReturn({ state: paths.state, keys: paths.keys, installationId,
        liveSelected: live !== undefined, approval,
        trust: issuer.trust, identities, ingress, controller: services.controller, drawingWallet: drawing?.drawingWallet });
    } : undefined);
  if (ingress.tls.kind === "hns-primary")
    ingress.tls.placement = { ipv4: facts.serverIpv4, ipv6: null, hostFingerprint };
  requireCanonicalTrust(ingress);
  const scope = identities.durableScope;
  const serviceCredentialSha256 = facts.serviceCredentialSha256;
  if (serviceCredentialSha256 !== undefined) {
    insist(
      typeof serviceCredentialSha256 === "string" &&
        /^0x[0-9a-f]{64}$/.test(serviceCredentialSha256) &&
        !/^0x0+$/.test(serviceCredentialSha256),
      "host_setup_credential_digest_invalid",
    );
  }
  const binding = {
    schema: "pirate.web2-runtime-binding-policy/1", installationId, generation: 1,
    bootstrapArtifactDigest: bootstrap.artifactDigest, bootstrapSourceDigest: bootstrap.sourceDigest,
    issuedAt, expiresAt, origin, preassignedCommunityKey: identities.communityKey, publisherCustody,
    hostFingerprint,
    currentAdmissionFile: at("admission", "web2-host-admission.json"), bindingDirectory: paths.plans,
    nativeRuntimeDirectory: paths.runtime, ingress,
    graph: {
      ...hostGraph(facts, release), durableScope: scope, requiredRoles: ROLES, stateRoots,
      socket: join(paths.runtime, "control.sock"), actors: [],
      tls: { certificateFile: input_("server.crt"), keyFile: input_("server.key") },
      readbackKeyFile: input_("readback.key"), probePlanFile: input_("probe-plan.json"),
      secretBindings: [{ name: "COMMUNITY_PUBLISHER_PRIVATE_KEY", path: input_("publisher.hex") }],
      applicationBindings: [
        { name: "APPLICATION_PROFILE_HASH", text: hashJson(applicationProfile) },
        { name: "RECOGNITION_PROFILE_JSON", text: JSON.stringify(services.recognition) },
        ...(serviceCredentialSha256 ? [{ name: "SERVICE_CREDENTIAL_SHA256", text: serviceCredentialSha256 }] : []),
        ...(ensMirror ? [{ name: "COMMUNITY_MIRRORS_JSON", text: JSON.stringify(ensMirror.mirrors) }] : []),
        ...(songEngagement ? [{ name: "SONG_ENGAGEMENT_PROFILE_JSON", text: JSON.stringify(songEngagement) }] : []),
        ...(reportUrl ? [{ name: "PUBLIC_REPORT_URL", text: reportUrl }] : []),
      ],
      allowedOrigins: [...new Set(origins.map(value => endpoint(value).origin))],
      queueConfiguration: { name: "community-jobs", version: 1, scope, batchSize: 10, defaultDelaySeconds: 0, leaseMs: 30000,
        maxAttempts: 5, maxBytes: 16777216, maxEntries: 1000, retryDelaySeconds: 1 },
      maintenanceConfiguration: { name: "community-maintenance", version: 1, scope, intervalSeconds: 60, leaseMs: 30000,
        retryDelaySeconds: 5 },
    },
    target: await hostTarget(facts, bootstrap),
    ...(practice.learning || practice.dance ? { privatePracticeTemplate: practice } : {}),
    // Beside the signed limits, as an upgrade keeps them. The speech ledger refuses changed limits.
    ...(practice.learning ? facts.speechUnits : {}),
    ...(live ? { live } : {}),
    // The owner connects the bot in the Wizard, so the services file has no part for it.
    ...(has("telegram") ? { telegram: wizardManagedTelegram(at("data", "telegram")) } : {}),
    ...(ensMirror?.admissionSha256 ? { ensMirrorAdmissionSha256: ensMirror.admissionSha256 } : {}),
  } as unknown as Web2RuntimeBindingPolicy;
  if (facts.returning && root && ensMirror?.admissionFile) {
    // Failure to prove an old publication never grants it a place in the list.
    const source = await returnedEnsSource(paths.state, issuer.trust, binding, ensMirror.admissionFile, bootstrap)
      .catch(() => undefined);
    if (source) ensMirror.returnedRootCid = source.rootCid;
    if (source && !ensMirror.mirrors.includes(source.rootCid)) {
      ensMirror.mirrors = hostMirrors([...ensMirror.mirrors, source.rootCid]);
      const entry = binding.graph.applicationBindings.find(row => row.name === "COMMUNITY_MIRRORS_JSON")!;
      entry.text = JSON.stringify(ensMirror.mirrors);
    }
  }
  // The same checks run again after signing. Failing here costs no signature.
  await validateWeb2PolicyFeatures(binding, { ...bootstrap, root: paths.tools });
  if (drawing) await (await drawingRelease()).verifyWeb2DrawingKeySelection(binding.graph, practice);

  const channel = join(paths.keys, "agent"), roles = join(paths.keys, "roles"), service = at("service");
  const socket = join(channel, "socket", "agent"), temporary = join(channel, "socket", "temporary");
  const canonicalCa = await realpath(paths.canonicalCa);
  const managedInputsFile = join(service, "service-secrets", "managed-inputs.json");
  const firstGrantEvidenceFile = join(paths.signed, "first-grant-bootstrap.json");
  const firstGrant =
    !facts.returning && serviceCredentialSha256 !== undefined && firstGrantWindow !== undefined
      ? {
          stateDirectory: at("first-grant"),
          evidenceFile: firstGrantEvidenceFile,
          serviceOrigin: policy.serviceOrigin,
          managedOrigin: endpoint(deployment.managedOrigin).origin,
          credentialSha256: serviceCredentialSha256 as `0x${string}`,
          publishingWindow: firstGrantWindow,
        }
      : undefined;
  const first = BigInt(services.publisherMinimumWei);
  const publisherMinimumWei = String(facts.returning && first > RETURN_PUBLISHER_WEI ? RETURN_PUBLISHER_WEI : first);
  const provision = {
    schema: "pirate.linux-web2-host-provision/1", installationId, issuerDigest: issuer.issuerDigest, trust: issuer.trust,
    managedInputsTrust: services.trust,
    roles: { requiredRoles: ROLES, media: { keyRef: "media", keyGeneration: 1 }, speech: { keyRef: "speech", keyGeneration: 1 },
      publisherCustody },
    directories: {
      serviceDirectory: service, controlDirectory: at("control"), wizardDirectory: at("wizard"),
      pairingNonceDirectory: at("pairing"), bindingDirectory: paths.plans, nativeRuntimeDirectory: paths.runtime,
      web2SigningDirectory: join(channel, "handoff"), provisionStateDirectory: at("provision"),
    },
    keyAuthenticationFile: join(roles, "channel.bin"), keyAgentSocket: socket, managedInputsFile,
    rpcTransportUrl: services.rpcUrl, signingOrigin: services.signing.origin, dns: { serverIpv4: facts.serverIpv4 },
    tls: {
      upstreamCaFile: ingress.upstreamCaFile, upstreamCaSha256: ingress.upstreamCaSha256,
      canonicalIngressCaFile: canonicalCa, canonicalIngressCaSha256: await fileDigest(canonicalCa),
      canonicalIngressPort: ingress.httpsPort, ingressExecutable: ingress.executable,
      ingressExecutableSha256: ingress.executableSha256,
      serverCertFile: input_("server.crt"), serverKeyFile: input_("server.key"),
    },
    runtime: { frontPort: ports.front, innerPort: ports.inner },
    ...(ensMirror?.admissionFile ? { ensMirrorAdmissionFile: ensMirror.admissionFile } : {}),
    publisherMinimumWei,
    ...(firstGrant ? { firstGrant } : {}),
    wizard: {
      controller: services.controller, notice: services.notice, policy,
      deployment: { ...deployment, rpcUrl: services.rpcUrl },
      configuration: { operatorPayments: ZERO, signingKeyId: services.signingKeyId, policies: {
        admission: { version: CATALOG_OWNER_POLICY_VERSION, sha256: CATALOG_OWNER_POLICY_HASH },
        moderationSigner: services.moderationSigner, recognition: services.recognition } },
    },
    bootstrapBody: bootstrap, bindingPolicyBody: binding,
    systemd: { unitName: facts.units.web, systemDirectory: paths.systemd, serviceUser: facts.serviceUser,
      keyAgentUnit: facts.units.agent, requireEnabled: false },
    temporaryAgent: { socket: temporary },
  } satisfies Web2HostProvisionConfig;
  const agent = {
    schema: "pirate.linux-web2-host-agent/1", installationId, trust: issuer.trust, issuerDigest: issuer.issuerDigest,
    controlDirectory: join(channel, "control"), agentDirectory: join(channel, "socket"), socket,
    web2SigningDirectory: provision.directories.web2SigningDirectory, keyAuthenticationFile: provision.keyAuthenticationFile,
    signingKeyFile: join(paths.issuer, "issuer-ed25519.pkcs8.der"),
    bootstrapFile: join(paths.signed, "bootstrap.json"), bindingPolicyFile: join(paths.signed, "binding-policy.json"),
    registrationAuthority: { registrar: policy.registrar, registrarRevision: policy.registrarRevision,
      maxSafeBlockAgeSeconds: String(policy.maxSafeBlockAgeSeconds) },
    keys: ["media", "speech", "publisher"].map(ref => ({ ref, generation: 1, path: join(roles, ref + ".bin"), bytes: 32 })),
    capturedRoots: [paths.state, release],
    systemd: { unitName: facts.units.agent, systemDirectory: paths.systemd, serviceUser: facts.serviceUser },
  } satisfies Web2HostAgentConfig;
  const lifetimes: Json = { hostProvisionConfig: provision, hostAdmission: { issuedAt, expiresAt },
    ownerPublishingGrant: services.window, ...(danceWindow ? { danceOwnerWindow: danceWindow } : {}) };
  assert(socket.length < 104 && temporary.length < 104, "host_setup_socket_path_too_long");
  if (checkReturnGuard) await checkReturnGuard();
  return {
    provision, applicationProfile, lifetimes, ...(ensMirror ? { ensMirror } : {}),
    funding: { rpcUrl: services.rpcUrl, accounts: [
      { name: "publisher", address: publisher, minimumWei: publisherMinimumWei },
      ...(drawing ? [{ name: "drawing", address: drawing.drawingWallet, minimumWei: services.drawingMinimumWei! }] : []),
    ] },
    temporaryAgent: { ...agent, socket: temporary },
    agent: {
      ...agent,
      keys: [...agent.keys, { ref: "service-auth", generation: 1, path: join(roles, "service-auth.txt"), bytes: 43,
        attended: { managedInputsFile, inputsTrust: services.trust } }],
      ...(firstGrant ? { firstGrant: { evidenceFile: firstGrant.evidenceFile, allowLiveHttps: true } } : {}),
    },
    preflight: {
      lifetimes, enrollment: { origin: policy.serviceOrigin },
      signingHelper: { signingOrigin: services.signing.origin, expectedClosureSha256: services.signing.closure,
        openerOrigin: "http://localhost:" + ports.front },
      // This is always a first installation, which may start from the current block.
      rpc: { url: services.rpcUrl, expectedChainId: 6343, maxSafeBlockAgeSeconds: policy.maxSafeBlockAgeSeconds,
        confirmation: "included" },
      dns: { hostname, expectedIps: [facts.serverIpv4] },
    },
  };
}
