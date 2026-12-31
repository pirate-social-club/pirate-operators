import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonical, exact, hashJson, insist, object, bytes32 } from "../packages/community/common.ts";
import { zeroAddress } from "viem";
import { parsePlan } from "../packages/community/hosted-enrollment.ts";
import { web2PrivatePracticeRevisionBinding, type Web2PrivatePracticePolicySelection } from "../deploy/linux/web2-private-practice-release.ts";
import { parseCanonicalDanceSourceV2 } from "../services/dance-canonical-verdict-publisher.ts";
import { preparedDeliveryModule } from "./managed-configuration-delivery.ts";
import { address } from "../packages/community/manifest-core.ts";
import { recognitionProfile } from "../packages/recognition/intent.ts";
import { checkCollector, type CollectorSelection } from "../packages/recognition/collector-channel.ts";
import { authenticatedManagedRegistration, type ManagedPublishingRegistration } from "../packages/release/managed-publishing-admission.ts";
import { publicIngressFrom } from "../deploy/linux/public-ingress.ts";
import { verifyRecord, type SignedRecord, type TrustAnchor } from "../deploy/linux/record-verification.ts";
import { collectorEntry, loadWorkerBuild } from "./managed-worker-prebundle.ts";
import { canonicalDigest, readPrivateBytes, readPrivateJSON, signRecord } from "../deploy/linux/installed-records.ts";
import { alchemyRuntimeBindings } from "./alchemy-runtime-bindings.ts";
import { destination, options, pinnedJSON, report } from "./launch-cli.ts";
import { check, fresh, parsePlan as breakPlan, read, type BreakPlan, type Context } from "./launch-break-inputs.ts";

type Row = Record<string, unknown>;
export function comparisons(dir?: string) {
  const rows: { field: string; expectedSource: string; foundSource: string; expected: string; found: string; match: boolean }[] = [];
  function compare(field: string, expectedSource: string, expected: unknown, foundSource: string, found: unknown) {
    check(expectedSource !== foundSource && (typeof expected !== "object" || expected === null || expected !== found));
    function visit(name: string, left: unknown, right: unknown) {
      const digest = (value: unknown) => value === undefined ? "missing" : hashJson(value);
      const a = digest(left), b = digest(right);
      rows.push({ field: name, expectedSource, foundSource, expected: a, found: b, match: a === b });
      if (left && typeof left === "object" && right && typeof right === "object") {
        for (const [key, value] of Object.entries(left)) {
          // Unknown keys affect the parent digest but never enter the audit.
          const suffix = /^[a-zA-Z0-9_-]{1,70}$/.test(key) ? key : hashJson(key);
          visit(name + "." + suffix, value, (right as Row)[key]);
        }
      }
    }
    visit(field, expected, found);
    const matched = expected !== undefined && found !== undefined && hashJson(expected) === hashJson(found);
    if (!matched && dir) writeFileSync(join(dir, "refusal-" + fresh() + ".json"),
      JSON.stringify({ rows }) + "\n", { mode: 0o600, flag: "wx", flush: true });
    // The field is a name of ours. The file above holds the digests of every part.
    insist(matched, "break_" + field.replace(/[A-Z]/g, letter => "_" + letter.toLowerCase()) + "_differs", 409);
  }
  return { rows, compare };
}
export type Audit = ReturnType<typeof comparisons>;

export function resourcesFor(prefix: string) {
  const resources = [{ id: "Media", name: prefix + "-media", type: "Cloudflare.R2.Bucket", action: "create", publicAccess: false },
    ...["", "Recognition"].flatMap(id => {
      const name = id ? prefix + "-recognition" : prefix;
      return [["Database", "D1.Database", "-db"], ["Jobs", "Queues.Queue", "-jobs"],
        ["App", "Worker", ""], ["Consumer", "Queues.Consumer", ""]].map(([suffix, type, tail]) =>
        ({ id: id + suffix, type: "Cloudflare." + type, name: name + tail, action: "create" }));
    })];
  return { stack: prefix, resources };
}

export function assertVacant(plan: ReturnType<typeof resourcesFor>, account: Row) {
  exact(account, ["workers", "queues", "databases", "buckets"]);
  for (const item of plan.resources) {
    // Consumers require both their queue and Worker. Check both endpoints.
    const list = account[item.type.endsWith(".Bucket") ? "buckets" : item.type.endsWith(".Database") ? "databases" :
      item.type.endsWith(".Queue") ? "queues" : "workers"];
    check(Array.isArray(list) && list.every(x => typeof x === "string" && x && x !== item.name));
  }
}

/** Whether the account still has the Workers and queues of a saved inventory.
 * A Worker that was deployed again has another time. Closing registration deploys
 * that service's own Worker again, beside these looks, and reads it back itself.
 * So its time does not count. That it is still there does. */
export function sameAccount(inventory: Row, live: Row, registrationWorker: string | null) {
  const { reads } = inventory;
  check(Array.isArray(reads));
  const listed = (path: string): Row[] => {
    const replies = reads.map(object).filter((read: Row) => new URL(String(read.url)).pathname.endsWith(path));
    check(replies.length > 0);
    return replies.flatMap((read: Row) => {
      const { result } = object(read.response);
      check(Array.isArray(result));
      return result.map(object);
    });
  };
  const workers = (rows: Row[]) => rows.map(row => canonical([row.name,
    row.name === registrationWorker ? "closing" : row.deployed_on ?? null])).sort();
  check(Array.isArray(live.deployed) && Array.isArray(object(live.names).queues));
  return canonical([workers(listed("/workers/workers")), listed("/queues").map(row => String(row.queue_name)).sort()]) ===
    canonical([workers(live.deployed.map(object)), [...object(live.names).queues as string[]].sort()]);
}

export const migrations = {
  admissionMigrationName: "0005_managed_publishing_admission.sql",
  admissionWindowRotationMigrationName: "0006_managed_publishing_admission_window_rotation.sql",
  recognitionMigrationName: "0001_shared_recognition.sql", recognitionOperationsMigrationName: "0002_recognition_operations.sql",
};
const runtime = Object.keys(alchemyRuntimeBindings("", ""));
/** Every binding of the two deployed Workers, as the readback lists them. */
export const bindings = {
  publishing: ["DB", "MEDIA", "JOBS", "SERVICE_ORIGIN", "SERVICE_PROFILE_HASH", "PAIRINGS_JSON", "DIRECTORY_PROFILES_JSON",
    "SERVICE_BUDGET_PERIOD", "SERVICE_REQUEST_CAP", "ACRCLOUD_HOST", "MANAGED_PUBLISHING_PROFILE",
    "MANAGED_CONFIGURATION_DIGEST", "SERVICE_CONFIGURATION_TRUST_JSON", "ACRCLOUD_ACCESS_KEY",
    "ACRCLOUD_ACCESS_SECRET", "MODERATION_SIGNER_PRIVATE_KEY", ...runtime].sort(),
  recognition: ["DB", "ADMISSION_DB", "JOBS", "MANAGED_CONFIGURATION_DIGEST", "SERVICE_CONFIGURATION_TRUST_JSON",
    "RECOGNITION_SIGNER_PRIVATE_KEY", "ACRCLOUD_HOST", "ACRCLOUD_ACCESS_KEY", "ACRCLOUD_ACCESS_SECRET", "ACRCLOUD_CATALOG_TOKEN", ...runtime].sort(),
};
export function windowOpen(terms: Row) {
  const now = Date.now();
  check(typeof terms.validFrom === "number" && typeof terms.expiresAt === "number" &&
    terms.validFrom * 1000 <= now && terms.expiresAt * 1000 > now + 960000);
}

/** The reviewer approves the plan's digest, and with it every pinned file.
 * Check that those files, the reviewed preview and this folder agree. */
type Pinned = Pick<Context, "plan" | "source" | "io" | "successorList">;
/** What can be checked before the owner has approved anything. */
export async function verifyInputs({ plan: p, source, io, successorList }: Pinned, audit: Audit) {
  const release = await source("release"), tools = await source("tools");
  check(tools.schema === "pirate.operator-tools/1" && release.schema === "pirate.linux-web2-release-build-manifest/1" &&
    release.profile === "web2-first-song/1");
  for (const key of ["sourceHead", "sourceTree"])
    check(typeof release[key] === "string" && /^[0-9a-f]{40}$/.test(release[key]));
  bytes32(release.artifactDigest);
  bytes32(release.sourceDigest);
  audit.compare("tools", "release-build-manifest", { sourceHead: release.sourceHead, sourceTree: release.sourceTree },
    "operator-tools-report", { sourceHead: tools.sourceHead, sourceTree: tools.sourceTree });
  check(await io.release(p) === (successorList ?? tools.listSha256));
  learningContract(await source("services"));
  const catalog = await source("binding");
  exact(await source("others"), ["otherCatalogs"]);
  const reads = (await source("catalog")).reads;
  check(Array.isArray(reads));
  const bucket = object(reads.find(item => object(item).url === catalog.catalogOrigin + "/api/buckets/" + catalog.bucketId));
  check(object(object(bucket.response).data).num === 0 && typeof bucket.capturedAtMs === "number" &&
    bucket.capturedAtMs > 0 && bucket.capturedAtMs <= Date.now());
}

// The registrar checks its own listing and placement at plan and arm. A
// redirect on a public HTTPS host never selects collection.
export function reviewedCollector(site: string, binding: Row, selection: Row, services: Row) {
  exact(object(selection.trust), ["keyId", "spki"]);
  exact(object(selection.hostPolicy), ["schema", "keyId", "body", "signature"]);
  const hostPolicy = selection.hostPolicy as SignedRecord<unknown>, trust = selection.trust as TrustAnchor;
  const host = object(verifyRecord(hostPolicy, trust));
  const ingress = publicIngressFrom(host.ingress), preparation = object(selection.preparation);
  const config = object(preparation.config), origin = object(config.app).origin;
  check(host.schema === "pirate.web2-runtime-binding-policy/1" && host.installationId === site &&
    typeof host.issuedAt === "number" && Number.isSafeInteger(host.issuedAt) && host.issuedAt <= Date.now() &&
    typeof host.expiresAt === "number" && Number.isSafeInteger(host.expiresAt) && host.expiresAt > Date.now() &&
    object(host.graph).installationId === site && object(host.target).installationId === site &&
    selection.hostInstallationId === site && binding.hostInstallationId === site &&
    binding.hostPolicyHash === hashJson(selection.hostPolicy) && binding.issuerHash === hashJson(selection.trust) &&
    host.origin === origin && ingress.origin === origin && binding.origin === origin &&
    binding.communityId === config.communityId && binding.communityKey === config.communityKey &&
    binding.directoryInstallationId === config.installationId && binding.publisher === config.publisher &&
    binding.controller === config.controller && binding.configUri === preparation.uri &&
    binding.configurationSha256 === hashJson(config) &&
    (host.preassignedCommunityKey === undefined || host.preassignedCommunityKey === config.communityKey) &&
    (host.publisherCustody === undefined || object(host.publisherCustody).publisher === config.publisher));
  const selected = ingress.tls.kind === "hns-primary";
  const expectedLearningRecords = practiceTarget(host, services, config);
  const installation = { hostPolicy, trust,
    hostPolicyHash: bytes32(binding.hostPolicyHash), issuerHash: bytes32(binding.issuerHash) };
  const profile = recognitionProfile(services.recognition);
  check(canonical(object(config.policies).recognition) === canonical(profile));
  if (selected) check(config.configurationRevision === 1 && config.learningRecords === zeroAddress &&
    profile.signer !== config.publisher);
  return { selected, installation, expectedLearningRecords, site, enrollmentId: bytes32(binding.enrollmentId),
    configurationSha256: bytes32(binding.configurationSha256) };
}

export function collectorBodies(route: ReturnType<typeof reviewedCollector>,
  registration: SignedRecord<ManagedPublishingRegistration>, trust: TrustAnchor) {
  const { scope, configurationSha256, registrationOriginal } = authenticatedManagedRegistration(registration, trust);
  const { config } = parsePlan(registrationOriginal.plan), profile = recognitionProfile(config.policies.recognition);
  check(route.selected && scope.hostInstallationId === route.site && scope.enrollmentId === route.enrollmentId &&
    route.configurationSha256 === configurationSha256 && config.controller === scope.controller &&
    config.postsContract === scope.postsContract && canonical(config.policies.admission) === canonical(scope.policy));
  const original: CollectorSelection = { schema: "pirate.recognition-collector/1", communityId: scope.communityId,
    installationId: scope.installationId, configurationSha256, publisher: scope.publisher, siteOrigin: scope.origin,
    serviceOrigin: profile.origin, signer: profile.signer };
  checkCollector(original, config);
  const learningRecords = route.expectedLearningRecords;
  const practice = learningRecords && { ...original, configurationSha256: hashJson({
    ...config, configurationRevision: 2, learningRecords,
  }) };
  return { original, practice, config };
}

export async function verifySelection(ctx: Pinned, binding: Row, selection: Row, audit: Audit) {
  await verifyInputs(ctx, audit);
  const config = object(object(selection.preparation).config);
  audit.compare("selection", "reviewed-request",
    { controller: config.controller, publisher: config.publisher, origin: object(config.app).origin },
    "preview", { controller: binding.controller, publisher: binding.publisher, origin: binding.origin });
  const credential = await ctx.source("credential");
  check(credential.ref === "service-auth" && credential.generation === 1);
  const route = reviewedCollector(ctx.plan.site, binding, selection, await ctx.source("services"));
  const profile = recognitionProfile(object(config.policies).recognition), catalog = await ctx.source("binding");
  check(profile.providerBindingSha256 === hashJson(catalog) && profile.namespace === catalog.namespace);
  const { sources, publishing, recognition } = await loadWorkerBuild(ctx.plan.pins.workers, route.selected);
  check(Object.hasOwn(sources, collectorEntry) === route.selected);
  // Verify the reviewed static bytes before arming. Package creation rechecks
  // the same pair with the actual signed configuration after registration.
  preparedDeliveryModule(publishing, "publishing", {}, {});
  if (route.selected) {
    const build = await import("./managed-package.ts");
    insist("reviewedWorkerKind" in build && typeof build.reviewedWorkerKind === "function",
      "collector_bundle_review_required", 409);
    preparedDeliveryModule(recognition, build.reviewedWorkerKind(collectorEntry), {}, {});
  } else preparedDeliveryModule(recognition, "recognition", {}, {});
  return route;
}

/** The role plan is for this prefix, these projects and the default Infisical. */
export const rolesOf = (plan: BreakPlan, roles: Row) => roles.prefix === plan.prefix && roles.projectId === plan.projectId &&
  roles.automationProjectId === plan.automationProject && (roles.siteUrl ?? "https://app.infisical.com") === "https://app.infisical.com" &&
  (roles.environment ?? "staging") === "staging";

/** The settings check also calls this before the signed host answer exists. */
export function learningContract(services: Row): string | undefined {
  if (!Object.hasOwn(services, "learning")) return undefined;
  const { contract } = object(services.learning);
  check(typeof contract === "string" && contract.length > 0);
  return contract;
}

// A first installation signs a template before registration. No static
// post-registration selection or implicit extra activity belongs here.
function practiceTarget(host: Row, services: Row, config: Row) {
  const contract = learningContract(services);
  let target = contract === undefined ? undefined : address(contract);
  if (Object.hasOwn(services, "dance")) {
    const { source } = parseCanonicalDanceSourceV2(JSON.stringify(object(services.dance).source));
    const dance = address(source.pin.learningRecords);
    check(!target || target === dance);
    target = dance;
  }
  check(!Object.hasOwn(host, "privatePractice") &&
    Object.hasOwn(host, "privatePracticeTemplate") === (target !== undefined) &&
    (!Object.hasOwn(services, "communityId") || services.communityId === config.communityId));
  if (target === undefined) return;
  const template = object(host.privatePracticeTemplate);
  check(host.preassignedCommunityKey === config.communityKey &&
    Object.hasOwn(template, "learning") === Object.hasOwn(services, "learning") &&
    Object.hasOwn(template, "dance") === Object.hasOwn(services, "dance"));
  if (Object.hasOwn(template, "learning")) {
    const { study, karaoke, contract } = object(template.learning);
    check(typeof study === "boolean" && typeof karaoke === "boolean" && (study || karaoke) && address(contract) === target);
  }
  if (Object.hasOwn(template, "dance")) {
    const dance = object(template.dance), source = object(dance.source), domain = object(source.domain), pin = object(source.pin);
    check(canonical(source) === canonical(object(services.dance).source) &&
      domain.communityId === config.communityId && domain.chainId === String(config.chainId) &&
      pin.directory === config.directory && pin.posts === config.postsContract &&
      object(dance.policy).configurationRevision === 2);
  }
  const revision = web2PrivatePracticeRevisionBinding(template as unknown as Web2PrivatePracticePolicySelection);
  check(revision.learningContract === target && (revision.configurationRevision ?? 2) === 2);
  return target;
}

export async function verifyHost(ctx: Context, records: Row, binding: Row, selection: Row, audit: Audit) {
  const { plan: p, community } = ctx, release = await ctx.source("release");
  const reviewed = object(object(selection.preparation).config);
  const body = ctx.io.hostPlan(object(records.original), object(selection.trust));
  const input = object(records.input), draft = object(body.draft), enrollmentId = bytes32(binding.enrollmentId);
  const planId = "web2-" + enrollmentId.slice(2);
  audit.compare("hostRelease", "release-build-manifest", { artifact: release.artifactDigest, source: release.sourceDigest },
    "signed-host-plan", { artifact: body.releaseArtifactDigest, source: body.releaseSourceDigest });
  check(body.schema === "pirate.linux-web2-install-plan/1" && body.installationId === p.site && body.generation === 1 &&
    body.planId === planId && draft.name === p.name && draft.origin === object(reviewed.app).origin &&
    object(draft.enrollment).enrollmentId === enrollmentId && object(draft.enrollment).communityId === community);
  audit.compare("install", "host-signature", { planId, planDigest: canonicalDigest(body) }, "wizard", records.plan);
  audit.compare("configuration", "reviewed-request", reviewed, "host-plan", draft.configuration);
  audit.compare("deployment", "host-plan", draft.deployment, "export-input", input.deployment);
}

// Stock child only. Reconstruct both bodies from the pinned plan and signed
// registration before reading the temporary key. Never take a signing payload.
if (import.meta.main) await report(async () => {
  check(process.argv[2] === "collector");
  const args = options(process.argv.slice(3), ["trust", "trust-digest", "registration", "registration-digest",
    "input", "input-sha256", "output", "key"]);
  const write = await destination(args.output);
  const plan = breakPlan(await pinnedJSON(args.input, args["input-sha256"]));
  const source = (key: keyof typeof plan.pins) => pinnedJSON(plan.pins[key].path, plan.pins[key].sha256);
  const request = await source("request"), trust = await readPrivateJSON<TrustAnchor>(args.trust);
  const registration = await readPrivateJSON<SignedRecord<ManagedPublishingRegistration>>(args.registration);
  check(typeof request.journal === "string" && hashJson(trust) === args["trust-digest"] &&
    hashJson(await source("serviceTrust")) === hashJson(trust) && hashJson(registration) === args["registration-digest"]);
  const dir = join(request.journal, "publishing-break");
  check(args.registration === join(dir, "signed-registration.json") && args.output === join(dir, "signed-collector.json") &&
    registration.body.registrationOriginal.transactionHash === (await read(join(dir, "transaction.json"))).hash &&
    hashJson(registration.body.registrationOriginal) === hashJson((await read(join(dir, "records.json"))).registrationOriginal));
  const preview = await read(join(request.journal, "preview.json"));
  check(hashJson(preview) === plan.review);
  const route = reviewedCollector(plan.site, object(preview.binding), object(request.selection), await source("services"));
  const { original, practice, config } = collectorBodies(route, registration, trust);
  const profile = recognitionProfile(config.policies.recognition), catalog = await source("binding");
  check(profile.providerBindingSha256 === hashJson(catalog) && profile.namespace === catalog.namespace);
  const key = await readPrivateBytes(args.key, 4096);
  try {
    const records = { original: signRecord(original, trust, key), ...(practice ? { practice: signRecord(practice, trust, key) } : {}) };
    await write(records);
    return { recordDigest: hashJson(records) };
  } finally { key.fill(0); }
});
