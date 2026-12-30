// Sets the one primary site that a running registrar may approve, and reads the
// result back. Only the site list in the installed package and its two Worker
// values change. The registrar must be closed.
//
// Ways in which this could go wrong, each with its refusal here or in the test:
// - another operator changed the package or the service since the plan;
// - the list already names another site, so this would approve a second one;
// - the identities belong to no saved preparation, or to another origin;
// - the sequence is not the registrar's newest, so no check could pass;
// - the registrar's key is bound, and a new version would leave its journal
//   unable to close it;
// - the program ends between the file, the upload and the record;
// - the answer to the upload is lost, or a repetition writes without looking;
// - the site gets its next approval before a lost answer is repeated;
// - the route has no `practice` pin although the site has Study, Karaoke or
//   Dance. The first approval passes without it. Once they are on, every later
//   one is refused, so the site could never come back on another server.
import { open, readdir, rename } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import type { Hex } from "viem";
import { createJSON, privateDirectory, syncDirectory } from "../deploy/linux/backend-state.ts";
import { readPrivateJSON, readPrivateText } from "../deploy/linux/installed-records.ts";
import { canonical, CommunityError, exact, hashJson, hashText, insist, object, text } from "../packages/community/common.ts";
import { parseEnrollment } from "../packages/community/hosted-enrollment.ts";
import { hostedCommunityConfiguration } from "../services/hosted-community-runtime.ts";
import type { PrimaryConfiguration } from "../services/hosted-primary-runtime.ts";
import { verifyStockPackage, type StockPackage } from "./enrollment-origin-package.ts";
import type { OriginPorts, WorkerState } from "./enrollment-origin.ts";

type Site = NonNullable<PrimaryConfiguration["installations"]>[number];
/** What serves, and which of the known packages the service and Alchemy hold. */
export interface SiteState extends WorkerState { serves: StockPackage; stored: StockPackage }
export interface SitePorts {
  query: OriginPorts["query"];
  look(packages: StockPackage[]): Promise<SiteState>;
  /** One update from the package in `before` to the installed one, without the registrar's key. */
  changeSite(to: StockPackage, before: SiteState, authorize: () => Promise<void>): Promise<void>;
}
interface Plan {
  target: Record<string, unknown>;
  site: Site;
  change: "add" | "change";
  previous: Site[] | null;
  versionId: string;
  packageDigest: Hex;
}

const file = "managed-web2-package.json";

function withSites(pkg: StockPackage, installations: Site[] | null): StockPackage {
  const { installations: _, ...primary } = pkg.configuration.primary!;
  return { ...pkg, configuration: hostedCommunityConfiguration({ ...pkg.configuration,
    primary: { ...primary, ...(installations ? { installations } : {}) } }) };
}

// The route is already in the package, so its digest is not asked for.
function intended(pkg: StockPackage, input: unknown): Site {
  const { features: _, ...site } = object(input), primary = pkg.configuration.primary;
  exact(site, ["origin", "communityId", "installationId", "enrollmentId", "previousSequence", "hostFingerprint", "ipv4", "spkiSha256"]);
  insist(primary, "site_registrar_without_primary");
  // Reading it as a URL would fail without a code, as if something had been sent.
  insist(isIPv4(text(site.ipv4)), "hosted_primary_configuration_invalid");
  const route = primary.routes.find(route => route.origin === site.origin);
  insist(route, "site_route_missing");
  const { origin, endpoint, binding, serviceId } = route;
  const entry = { ...site, ipv6: null, routeHash: hashJson({ origin, endpoint, binding, serviceId }) };
  return withSites(pkg, [entry as Site]).configuration.primary!.installations![0]!;
}

// No record of the registrar says which activities a site has, so the request does.
// With the pin there is nothing to ask. Only a plan asks: a change that was
// already reviewed must be able to finish.
function requirePractice(pkg: StockPackage, site: Site, input: unknown) {
  if (pkg.configuration.primary!.routes.find(route => route.origin === site.origin)!.practice) return;
  const { features } = object(input);
  insist(Array.isArray(features), "site_features_missing");
  // A name that is not known here counts as one that needs the pin.
  insist(features.every(name => ["live", "rewards", "telegram"].includes(name as string)), "site_practice_pin_missing");
}

// The registrar's own record decides which identity and sequence can be approved.
async function checkRecorded(io: SitePorts, site: Site) {
  const rows = await io.query(`SELECT p.body, (SELECT max(sequence) FROM hosted_primary
    WHERE installation_id=? AND enrollment_id=?) AS sequence FROM hosted_preparations p WHERE p.id=?`,
    [site.installationId, site.enrollmentId, site.enrollmentId]);
  insist(rows.length === 1, "site_preparation_missing");
  const row = object(rows[0]), { id, plan } = parseEnrollment(JSON.parse(text(row.body, 2 ** 20)));
  insist(id === site.enrollmentId && plan.config.app.origin === site.origin && plan.profile.communityId === site.communityId &&
    plan.profile.installationId === site.installationId, "site_preparation_mismatch");
  const newestSequence = row.sequence ?? 0;
  if (newestSequence !== site.previousSequence) throw new CommunityError("site_sequence_outdated", 409, { newestSequence });
}

// The unfinished file waits in `.alchemy`. A cut there leaves an installed
// folder that every other command still accepts.
async function install(directory: string, pkg: StockPackage) {
  const unfinished = join(directory, ".alchemy", file + ".next");
  const handle = await open(unfinished, "w", 0o600);
  try { await handle.writeFile(canonical(pkg)); await handle.sync(); } finally { await handle.close(); }
  await rename(unfinished, join(directory, file));
  await syncDirectory(directory);
}

const digestOf = (pkg: StockPackage) => hashText(canonical(pkg));
const closed = (state: SiteState) => {
  insist(!state.armed && state.interrupted !== "emptied", "site_registrar_open");
  return state;
};

/** Plans without a review, applies with one. `connect` gets the target with the digest that is installed now. */
export async function runSite(directory: string, journal: string, target: Record<string, unknown>, input: unknown,
  connect: (target: Record<string, unknown>, rebuild: boolean) => Promise<SitePorts>, reviewed?: string) {
  await privateDirectory(journal);
  const names = await readdir(journal);
  const digest = hashText(await readPrivateText(join(directory, file), 2 ** 21));

  if (reviewed === undefined) {
    insist(digest === target.packageDigest, "stock_package_changed");
    const pkg = await verifyStockPackage(directory, digest, false), site = intended(pkg, input);
    requirePractice(pkg, site, input);
    const previous = pkg.configuration.primary!.installations as Site[] | undefined ?? null;
    insist((previous ?? []).every(row => row.origin === site.origin), "site_other_already_approved");
    const io = await connect(target, true), state = closed(await io.look([pkg]));
    insist(!state.interrupted, "enrollment_change_interrupted");
    await checkRecorded(io, site);
    const next = withSites(pkg, [site]), packageDigest = digestOf(next);
    // Asked again after it was done, this is a readback of the same list.
    if (packageDigest === digest) return { phase: "approved" as const, site, versionId: state.versionId, target };
    insist(!names.length, "site_journal_not_empty");
    const plan: Plan = { target, site, change: previous?.length ? "change" : "add", previous,
      versionId: state.versionId, packageDigest };
    await createJSON(journal, "plan", plan);
    return { phase: "planned" as const, review: hashJson(plan), ...plan };
  }

  insist(names.includes("plan.json"), "site_plan_missing");
  const plan = await readPrivateJSON<Plan>(join(journal, "plan.json"));
  insist(hashJson(plan) === reviewed && canonical(plan.target) === canonical(target), "site_review_changed");
  insist(digest === target.packageDigest || digest === plan.packageDigest, "stock_package_changed");
  const installed = await verifyStockPackage(directory, digest, false);
  const from = withSites(installed, plan.previous), to = withSites(installed, [plan.site]);
  insist(digestOf(from) === target.packageDigest && digestOf(to) === plan.packageDigest &&
    canonical(intended(from, input)) === canonical(plan.site), "site_review_changed");
  const current = { ...target, packageDigest: plan.packageDigest };
  const io = await connect({ ...target, packageDigest: digest }, false);
  // Once the new package is installed, its list may already serve and the site may
  // have its next approval. Finishing is then the only way on. An outdated
  // sequence approves nothing, and the next plan corrects it.
  const recorded = async () => { if (digest !== plan.packageDigest) await checkRecorded(io, plan.site); };
  const look = async () => closed(await io.look([from, to]));
  const settled = (state: SiteState, pkg: StockPackage) =>
    !state.interrupted && state.serves === pkg && state.stored === pkg && (state.versionId === plan.versionId) === (pkg === from);
  const finish = async (state: SiteState) => {
    const result = { phase: "approved" as const, site: plan.site, versionId: state.versionId, target: current };
    if (!names.includes("complete.json")) await createJSON(journal, "complete", result);
    else insist(canonical(await readPrivateJSON(join(journal, "complete.json"))) === canonical(result), "site_change_unconfirmed");
    return result;
  };

  const before = await look();
  if (digest === plan.packageDigest) {
    insist(names.includes("intent.json"), "site_intent_missing");
    if (settled(before, to)) return finish(before);
  }
  // Go on only from a state that is known. Either nothing was sent, or Alchemy
  // recorded this same change as unfinished. Both then lead to the same list.
  insist(!names.includes("complete.json") && (settled(before, from) ||
    digest === plan.packageDigest && before.interrupted === "broken" && before.stored === to), "site_change_unconfirmed");
  await recorded();
  if (!names.includes("intent.json")) await createJSON(journal, "intent", { review: reviewed });
  if (digest !== plan.packageDigest) await install(directory, to);
  let sent = false;
  try {
    await io.changeSite(to, before, async () => {
      const now = await look();
      insist(now.versionId === before.versionId && now.serves === before.serves && now.stored === before.stored &&
        now.interrupted === before.interrupted, "enrollment_worker_changed");
      await recorded();
      sent = true;
    });
  } catch (error) {
    // Nothing reached the service, so the package that it still serves belongs here.
    if (!sent && settled(before, from)) await install(directory, from);
    if (!sent) throw error;
    // The service itself decides below. A lost answer is no failure.
  }
  const after = await look().catch(() => { throw new CommunityError("site_outcome_unknown"); });
  insist(settled(after, to), "site_outcome_unknown");
  return finish(after);
}
