import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { exact, hashJson, object, bytes32 } from "../packages/community/common.ts";
import { canonicalDigest } from "../deploy/linux/installed-records.ts";
import { rawDigest } from "../deploy/linux/backend-state.ts";
import { SECRET_ROLES } from "./launch-deploy.ts";
import { machinePolicy } from "./launch-break-approvals.ts";
import { check, fresh, type Context } from "./launch-break-inputs.ts";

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
    check(matched);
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

export const migrations = {
  admissionMigrationName: "0005_managed_publishing_admission.sql",
  admissionWindowRotationMigrationName: "0006_managed_publishing_admission_window_rotation.sql",
  recognitionMigrationName: "0001_shared_recognition.sql", recognitionOperationsMigrationName: "0002_recognition_operations.sql",
};
export const bindings = {
  publishing: ["DB", "MEDIA", "JOBS", "SERVICE_ORIGIN", "SERVICE_PROFILE_HASH", "PAIRINGS_JSON", "DIRECTORY_PROFILES_JSON",
    "SERVICE_BUDGET_PERIOD", "SERVICE_REQUEST_CAP", "ACRCLOUD_HOST", "MANAGED_PUBLISHING_PROFILE",
    "MANAGED_CONFIGURATION_DIGEST", "SERVICE_CONFIGURATION_TRUST_JSON", "ACRCLOUD_ACCESS_KEY",
    "ACRCLOUD_ACCESS_SECRET", "MODERATION_SIGNER_PRIVATE_KEY"].sort(),
  recognition: ["DB", "ADMISSION_DB", "JOBS", "MANAGED_CONFIGURATION_DIGEST", "SERVICE_CONFIGURATION_TRUST_JSON",
    "RECOGNITION_SIGNER_PRIVATE_KEY", "ACRCLOUD_HOST", "ACRCLOUD_ACCESS_KEY", "ACRCLOUD_ACCESS_SECRET", "ACRCLOUD_CATALOG_TOKEN"].sort(),
};
export const runtime = {
  transaction: "included.transactionHash", original: "launch-registration-export", planId: "host.planId",
  planDigest: "canonicalDigest(host)", draftDigest: "launch-digest.draft", packageId: "journal.random32",
  registrationDigest: "verified-registration", recognition: "verified-recognition", profileHash: "checked-package",
  inventoryDigest: "fresh-catalog-custody", commitment: "hashJson(config)", cloudPlanDigest: "hashJson(installation.plan)",
  validUntilMs: "capture+7200000", sealDigest: "hashJson(verified-packet)", registrationHash: "included.transactionHash",
};
export function windowOpen(terms: Row) {
  const now = Date.now();
  check(typeof terms.validFrom === "number" && typeof terms.expiresAt === "number" &&
    terms.validFrom * 1000 <= now && terms.expiresAt * 1000 > now + 960000);
}

export async function verifySelection(ctx: Pick<Context, "plan" | "dir" | "source" | "community" | "io">, binding: Row, selection: Row, audit: Audit) {
  const { plan: p, dir, source, community } = ctx, r = p.rules;
  exact(object(r), ["tools", "release", "workers", "folders", "communityId", "name", "owner", "publisher", "policy", "origin", "learning", "termsDigest",
    "fixed", "receiver", "runtime", "bootstrap", "cloud", "bindings", "migrations", "catalog", "machine", "accounts"]);
  const { compare } = audit, release = object(r.release), catalog = object(r.catalog);
  const tools = object(r.tools), workers = object(r.workers);
  exact(tools, ["sourceHead", "sourceTree", "listSha256"]);
  exact(release, ["sourceHead", "sourceTree", "artifactDigest", "sourceDigest"]);
  exact(workers, ["publishing", "recognition", "alchemy"]);
  for (const record of [tools, release]) for (const key of ["sourceHead", "sourceTree"])
    check(typeof record[key] === "string" && /^[0-9a-f]{40}$/.test(record[key]));
  check(typeof tools.listSha256 === "string" && rawDigest(tools.listSha256));
  bytes32(release.artifactDigest);
  bytes32(release.sourceDigest);
  for (const value of Object.values(workers)) bytes32(value);
  const accounts = object(r.accounts);
  exact(accounts, ["clientId", "identityId", "operatorAccount", "operatorProfile"]);
  check(Object.values(accounts).every(id => typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id)) &&
    accounts.identityId !== accounts.operatorAccount && accounts.clientId !== accounts.operatorAccount);
  compare("machine", "recipe", machinePolicy(p.prefix, p.automationProject, p.cloudTokenId), "seal", r.machine);
  const folders = object(r.folders), tested = await source("testedTools");
  exact(folders, ["tested", "handoff"]);
  check(folders.tested !== folders.handoff && Object.values(folders).every(path =>
    typeof path === "string" && path.startsWith("/") && path.endsWith("/operator-tools")));
  check(tested.schema === "pirate.operator-tools/1" && typeof tested.listSha256 === "string" && rawDigest(tested.listSha256));
  compare("testedTools", "sealed-release", { sourceHead: release.sourceHead, sourceTree: release.sourceTree },
    "tested-operator-tools-report", { sourceHead: tested.sourceHead, sourceTree: tested.sourceTree });
  const report = await source("tools"), manifest = await source("release");
  check(report.schema === "pirate.operator-tools/1" && manifest.schema === "pirate.linux-web2-release-build-manifest/1" &&
    manifest.profile === "web2-first-song/1");
  compare("tools", "seal", tools, "operator-tools-report", {
    sourceHead: report.sourceHead, sourceTree: report.sourceTree, listSha256: report.listSha256 });
  compare("release", "seal", release, "release-build-manifest", {
    sourceHead: manifest.sourceHead, sourceTree: manifest.sourceTree,
    artifactDigest: manifest.artifactDigest, sourceDigest: manifest.sourceDigest });
  compare("files", "seal+tested-tools-report", { folders, testedListSha256: tested.listSha256,
    listSha256: tools.listSha256, ...workers }, "verified-files", await ctx.io.release(p));
  compare("runtime", "recipe", runtime, "seal", r.runtime);
  compare("bindings", "release-contract", bindings, "seal", r.bindings);
  compare("migrations", "release-contract", migrations, "seal", r.migrations);
  compare("cloud", "stock-create-only", resourcesFor(p.prefix), "seal", r.cloud);
  compare("selection", "seal", { communityId: r.communityId, controller: r.owner, publisher: r.publisher, origin: r.origin },
    "preview", { communityId: community, controller: binding.controller, publisher: binding.publisher, origin: binding.origin });
  const config = object(object(selection.preparation).config);
  check(config.controller === r.owner && config.publisher === r.publisher && hashJson(object(config.policies).admission) === hashJson(r.policy) &&
    object(config.app).origin === r.origin && typeof r.name === "string" && r.name.length > 0);
  compare("learning", "seal", r.learning, "services", object((await source("services")).learning).contract);
  compare("terms", "seal", r.termsDigest, "owner-terms", hashJson(await source("terms")));
  const credential = await source("credential"), inputsTrust = await source("inputsTrust");
  check(credential.ref === "service-auth" && credential.generation === 1);
  compare("receiver", "seal", r.receiver, "host-records", {
    schema: "pirate.attended-managed-import/1", installationId: p.site,
    managedInputsFile: p.state + "/service/service-secrets/managed-inputs.json",
    inputsTrust: { keyId: inputsTrust.keyId, spki: inputsTrust.spki },
    credential: { keyReference: "service-auth", generation: 1, sha256: credential.sha256 },
  });
  const { accountId, bootstrapTokenId, prefix, projectId, automationProject } = p;
  const cfg = join(dir, "config.json"), packageDir = join(dir, "package", "deployment"), stateDir = join(dir, "state");
  const folder = "/services/" + prefix, secretPath = folder + "/automation";
  const locations = Object.fromEntries(SECRET_ROLES.map(role => [role, {
    secretPath: ["PIRATE_WIZARD_STATE_PASSWORD", "ACRCLOUD_CATALOG_TOKEN"].includes(role) ? secretPath : folder + "/bootstrap",
    secretName: role === "CLOUDFLARE_API_TOKEN" ? "CLOUDFLARE_CREATE_TOKEN" : role,
  }]));
  const template = { schema: "pirate.managed-bootstrap-plan/1", operation: "deploy", config: cfg,
    target: { accountId, bootstrapTokenId, prefix, packageDir, stateDir, bindingDigest: hashJson(await source("binding")) },
    secrets: { siteUrl: "https://app.infisical.com", projectId, automationProjectId: automationProject,
      environment: "staging", locations } };
  compare("bootstrap", "guide+sealed-targets", template, "seal", r.bootstrap);
  compare("fixed", "seal", r.fixed, "reviewed-sources", {
    packageDir: join(dir, "package", "deployment"), stateDir: join(dir, "state"), accountId: p.accountId,
    cloudTokenId: p.cloudTokenId, bootstrapTokenId: p.bootstrapTokenId, installationId: p.site,
    serviceTrust: await source("serviceTrust"), hostTrust: selection.trust, inputsTrust,
    publisherPolicy: await source("policy"), confirmation: "included",
  });
  exact(catalog, ["binding", "bindingDigest", "writer", "others", "exclusive", "tracks", "seenAtMs", "access", "maxAgeMs"]);
  check(catalog.exclusive === true && catalog.tracks === 0 && typeof catalog.seenAtMs === "number" &&
    catalog.seenAtMs > 0 && catalog.seenAtMs <= Date.now() && Array.isArray(catalog.access) && catalog.access.length &&
    catalog.access.every(role => typeof role === "string" && /^[a-z_]+$/.test(role)) &&
    catalog.maxAgeMs === 900000 && catalog.writer === p.prefix + "-recognition");
  compare("binding", "seal", catalog.binding, "signed-binding-input", await source("binding"));
  compare("bindingDigest", "seal", catalog.bindingDigest, "binding-file", hashJson(await source("binding")));
  const observed = (await source("catalog")).reads;
  check(Array.isArray(observed));
  const row = object(observed.find(item => object(item).url === object(catalog.binding).catalogOrigin +
    "/api/buckets/" + object(catalog.binding).bucketId));
  compare("empty", "seal", { tracks: catalog.tracks, seenAtMs: catalog.seenAtMs }, "bucket-capture",
    { tracks: object(object(row.response).data).num, seenAtMs: row.capturedAtMs });
  exact(object(catalog.others), ["otherCatalogs"]);
  compare("others", "seal", catalog.others, "other-catalogs", await source("others"));
}

export function verifyHost(ctx: Context, records: Row, binding: Row, selection: Row, audit: Audit) {
  const { plan: p, community } = ctx, r = p.rules, release = object(r.release);
  const body = ctx.io.hostPlan(object(records.original), object(object(r.fixed).hostTrust));
  const input = object(records.input), draft = object(body.draft), enrollmentId = bytes32(binding.enrollmentId);
  const planId = "web2-" + enrollmentId.slice(2);
  audit.compare("hostRelease", "seal", { artifact: release.artifactDigest, source: release.sourceDigest },
    "signed-host-plan", { artifact: body.releaseArtifactDigest, source: body.releaseSourceDigest });
  check(body.schema === "pirate.linux-web2-install-plan/1" && body.installationId === p.site && body.generation === 1 &&
    body.releaseArtifactDigest === release.artifactDigest && body.releaseSourceDigest === release.sourceDigest &&
    body.planId === planId && draft.name === r.name && draft.origin === r.origin &&
    object(draft.enrollment).enrollmentId === enrollmentId && object(draft.enrollment).communityId === community);
  audit.compare("install", "host-signature", { planId, planDigest: canonicalDigest(body) }, "wizard", records.plan);
  audit.compare("configuration", "reviewed-request", object(selection.preparation).config, "host-plan", draft.configuration);
  audit.compare("deployment", "host-plan", draft.deployment, "export-input", input.deployment);
  return body;
}
