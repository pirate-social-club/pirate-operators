import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonical, exact, hashJson, insist, object, bytes32 } from "../packages/community/common.ts";
import { canonicalDigest } from "../deploy/linux/installed-records.ts";
import { alchemyRuntimeBindings } from "./alchemy-runtime-bindings.ts";
import { check, fresh, type BreakPlan, type Context } from "./launch-break-inputs.ts";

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
type Pinned = Pick<Context, "plan" | "source" | "io">;
/** What can be checked before the owner has approved anything. */
export async function verifyInputs({ plan: p, source, io }: Pinned, audit: Audit) {
  const release = await source("release"), tools = await source("tools");
  check(tools.schema === "pirate.operator-tools/1" && release.schema === "pirate.linux-web2-release-build-manifest/1" &&
    release.profile === "web2-first-song/1");
  for (const key of ["sourceHead", "sourceTree"])
    check(typeof release[key] === "string" && /^[0-9a-f]{40}$/.test(release[key]));
  bytes32(release.artifactDigest);
  bytes32(release.sourceDigest);
  audit.compare("tools", "release-build-manifest", { sourceHead: release.sourceHead, sourceTree: release.sourceTree },
    "operator-tools-report", { sourceHead: tools.sourceHead, sourceTree: tools.sourceTree });
  check(await io.release(p) === tools.listSha256);
  learningContract(await source("services"));
  const catalog = await source("binding");
  exact(await source("others"), ["otherCatalogs"]);
  const reads = (await source("catalog")).reads;
  check(Array.isArray(reads));
  const bucket = object(reads.find(item => object(item).url === catalog.catalogOrigin + "/api/buckets/" + catalog.bucketId));
  check(object(object(bucket.response).data).num === 0 && typeof bucket.capturedAtMs === "number" &&
    bucket.capturedAtMs > 0 && bucket.capturedAtMs <= Date.now());
}

export async function verifySelection(ctx: Pinned, binding: Row, selection: Row, audit: Audit) {
  await verifyInputs(ctx, audit);
  const config = object(object(selection.preparation).config);
  audit.compare("selection", "reviewed-request",
    { controller: config.controller, publisher: config.publisher, origin: object(config.app).origin },
    "preview", { controller: binding.controller, publisher: binding.publisher, origin: binding.origin });
  const credential = await ctx.source("credential");
  check(credential.ref === "service-auth" && credential.generation === 1);
}

/** The role plan is for this prefix, these projects and the default Infisical. */
export const rolesOf = (plan: BreakPlan, roles: Row) => roles.prefix === plan.prefix && roles.projectId === plan.projectId &&
  roles.automationProjectId === plan.automationProject && (roles.siteUrl ?? "https://app.infisical.com") === "https://app.infisical.com" &&
  (roles.environment ?? "staging") === "staging";

/** A site with songs only has no learning section, and then no contract to pin. */
export function learningContract(services: Row): string | undefined {
  if (!Object.hasOwn(services, "learning")) return undefined;
  const { contract } = object(services.learning);
  check(typeof contract === "string" && contract.length > 0);
  return contract;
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
