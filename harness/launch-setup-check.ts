// Everything about the settings of launch-setup.ts and their files that can be
// known without the server, before the owner's page is open. It names each
// setting or file that is wrong, with the reason, and never prints a value.
import { isAbsolute } from "node:path";
import { privateDirectory } from "../deploy/linux/backend-state.ts";
import { canonicalPublicKeyIdentity, type TrustAnchor } from "../deploy/linux/installed-records.ts";
import { bytes32, canonical, exact, hashJson, insist, object } from "../packages/community/common.ts";
import { parsePolicyDocument, policyHash } from "../packages/community/hosted-enrollment.ts";
import { RECOGNITION_QUOTA_MAXIMUM } from "../packages/recognition/effect-budget.ts";
import { OWNER_GRANT_MAXIMA } from "../packages/release/owner-grant.ts";
import { parseRolePlan } from "./create-install-roles.ts";
import { freshLook, validateLook } from "./launch-break-approvals.ts";
import { parsePlan, pinProblems, planFields, planProblems, sha, sources, type BreakPlan, type Ports, type Problem, type Source } from "./launch-break-inputs.ts";
import { learningContract, rolesOf, windowOpen } from "./launch-break-rules.ts";
import { fixedCode, pinnedJSON } from "./launch-cli.ts";
import { associationEvidence, catalogBinding, cloudflareAccounts, competingWorkers, emptyStartAnchor, type Replies } from "./launch-journal-values.ts";
import { lowLimits, termsFrom } from "./launch-terms.ts";

type Row = Record<string, unknown>;
/** The first two exist only after approval 1. The program writes them. */
const later = ["request", "credential"] as const;
const approvedKeys = ["origin", "controller", "publisher", "communityKey"] as const;

export function parseSettings(value: Row) {
  const { schema, directory, approved, pins, ...common } = value;
  insist(schema === "pirate.launch-setup/1" && typeof directory === "string" && isAbsolute(directory), "setup_settings_invalid");
  exact(object(approved), [...approvedKeys]);
  const { complete, ...known } = object(pins), given = object(approved);
  insist(approvedKeys.every(key => typeof given[key] === "string" && given[key]), "setup_settings_invalid");
  // A wallet may show an address in mixed case. The Wizard keeps it in lower case.
  const values: Row = Object.fromEntries(approvedKeys.map(key =>
    [key, String(given[key]).replace(/^0x[0-9a-fA-F]{40}$/, address => address.toLowerCase())]));
  const empty = { path: "/later", sha256: "0".repeat(64) };
  /** The plan of the handoff, with the values that only the owner's approval supplies. */
  const plan = (own: { name: string; review: string; request: unknown; credential: unknown }): BreakPlan =>
    parsePlan({ ...common, schema: "pirate.launch-break/1", name: own.name, review: own.review,
      pins: { ...known, request: own.request, credential: own.credential } });
  insist(later.every(key => !Object.hasOwn(known, key)), "setup_settings_invalid");
  // Refuse a wrong setting now and not after approval 1.
  const early = plan({ name: "-", review: "0x" + "1".repeat(64), request: empty, credential: empty });
  exact(object(complete), ["path", "sha256"]);
  return { directory, approved: values, complete: complete as { path: string; sha256: string }, plan, early };
}

const own = planFields.filter(name => name !== "name" && name !== "review");
const pinned = ["complete", ...sources.filter(key => !later.some(name => name === key))];
const record = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);
/** Only a name that could be a setting is repeated. */
const unknown = (value: Row, known: readonly string[], inside = "") => Object.keys(value).filter(key => !known.includes(key))
  .map(key => ({ what: /^[A-Za-z]{1,40}$/.test(key) ? inside + key : inside + "(an unknown name)", reason: "is not a setting of this program" }));

const notCanonical = "must be the real path, without .., a double slash or a symbolic link";
const files: Record<string, string> = {
  launch_file_missing: "names a file that does not exist",
  backend_file_not_canonical: "path " + notCanonical,
  backend_private_file_required: "must be an ordinary file of your own that nobody else can read (mode 0600) and that has no second name",
  backend_file_changed: "is too large, or changed while it was read",
  launch_input_digest_mismatch: "has another SHA-256 than the settings say, so the file changed after the settings were written",
  launch_input_invalid_json: "is not a file with one JSON object",
};
/** What `release` of the terminal refuses. Anything else is about the Worker file. */
const release: Record<string, Problem> = {
  break_clean_environment_required: { what: "environment", reason: "holds other variables than clean_env passes, or no INFISICAL_PROFILE" },
  break_profile_mismatch: { what: "operatorProfile", reason: "is not the INFISICAL_PROFILE of this shell" },
  break_tools_folder_required: { what: "tools folder", reason: "must be the current folder, and the command must run with its own bin/node" },
  break_tools_files_changed: { what: "tools folder", reason: "holds a file that differs from SHA256SUMS. Unpack the archive again" },
};

/** Runs a step. Gives its value, or undefined after naming the problem. */
const stepsInto = (problems: Problem[]) => async function step<T>(what: string, reason: string | Record<string, string>, run: () => T | Promise<T>): Promise<T | undefined> {
  try { return await run(); }
  catch (error) { problems.push({ what, reason: typeof reason === "string" ? reason : reason[fixedCode(error)] ?? "cannot be read" }); }
};

const same = (a: unknown, b: unknown) => insist(canonical(a) === canonical(b), "different");

/** What the registration signer accepts. Its own patterns and its cap are inside
 * a function of the deployed Workers, so they are repeated here. A test gives the
 * same values to both sides. */
const signable: Record<string, [RegExp, string]> = {
  admission: [/^[A-Za-z0-9:_./-]{1,200}$/, "may hold only letters, digits and : _ . / - and no space"],
  period: [/^[a-z0-9][a-z0-9_-]{1,63}$/, "must be 2 to 64 small letters, digits, hyphens and underscores, and begin with a letter or digit"],
};
const REQUEST_CAP = 100;
/** Terms that the signers refuse although their form is right. */
function unsignable({ limits, requestCap, quotas }: Awaited<ReturnType<typeof termsFrom>>["terms"]) {
  const most = " is above the most that can be signed";
  return [
    ...(Object.keys(OWNER_GRANT_MAXIMA) as (keyof typeof OWNER_GRANT_MAXIMA)[])
      .filter(name => BigInt(limits[name]) > BigInt(OWNER_GRANT_MAXIMA[name])).map(name => "limits." + name + most),
    ...(requestCap > REQUEST_CAP ? ["requestCap" + most] : []),
    ...(quotas.service > RECOGNITION_QUOTA_MAXIMUM ? ["quotas.service" + most] : []),
    ...(quotas.community > quotas.service ? ["quotas.community is above quotas.service"] : []),
  ];
}

/** An account in which exactly the listed Workers hold a catalog token, so that
 * the rule of the real inventory can judge the list before there is one. */
function holdersOnly(others: Row[]): Replies {
  const ok = { success: true, errors: [] as unknown[] };
  const page = (rows: Row[]) => ({ ...ok, result: rows, result_info: { count: rows.length, total_count: rows.length, page: 1 } });
  return { finish() {}, take: url => url.includes("/workers/workers?") ? page(others.map(({ worker }) => ({ name: worker, deployed_on: "listed" })))
    : url.includes("/queues?") ? page([]) : { ...ok, result: { bindings: [{ name: "ACRCLOUD_CATALOG_TOKEN" }] } } };
}

/** The files against each other and against the fields beside them. The check of
 * the setup and that of the handoff share this. A file that is not in `got` is left out. */
async function compareFiles(v: Row, pins: Row, got: Record<string, Row | undefined>, problems: Problem[], io: Pick<Ports, "notice">, owner: "settings" | "plan") {
  const step = stepsInto(problems);
  /** Runs when the file could be read, and nothing is wrong with the others that it is compared with. */
  const about = async (key: string, reason: string, run: (...rows: Row[]) => unknown, ...needs: string[]) => {
    const rows = [key, ...needs].map(name => got[name]);
    if (rows.every(row => row !== undefined) && !problems.some(({ what }) => needs.some(name => what === "pins." + name))) await step("pins." + key, reason, () => run(...rows));
  };
  for (const [what, [form, reason]] of Object.entries(signable))
    if (!problems.some(row => row.what === what)) await step(what, reason, () => insist(form.test(String(v[what])), "different"));
  await about("complete", "is not complete.json of the registration service", row => { insist(typeof row.deployment === "string", "different"); object(row.target); });
  await about("policy", "is not a registration policy: it has no noticeSha256", row => bytes32(row.noticeSha256));
  await about("rolePlan", "is not a role plan as docs/create-install-roles.md describes it", row => same(parseRolePlan(row), row));
  await about("rolePlan", `names another prefix, project, Infisical site or environment than the ${owner}`, row =>
    insist(problems.some(({ what }) => ["prefix", "projectId", "automationProject"].includes(what)) || rolesOf(v as unknown as BreakPlan, row), "different"));
  await about("identities", "was not made from this rolePlan", (row, plan) => {
    exact(row, ["schema", "approval", "roles"]);
    insist(row.schema === "pirate.install-role-identities/1" && row.approval === hashJson(plan), "different");
    for (const role of ["serviceIssuer", "managedInputs"]) {
      const trust = object(object(object(row.roles)[role]).trust);
      exact(trust, ["keyId", "spki"]);
      insist(trust.keyId === object(object(plan!.roles)[role]).keyId, "different");
      canonicalPublicKeyIdentity(trust as unknown as TrustAnchor);
    }
  }, "rolePlan");
  for (const [key, role] of [["serviceTrust", "serviceIssuer"], ["inputsTrust", "managedInputs"]] as const)
    await about(key, `is not the public key of ${role} in identities`, (row, saved) => same(row, object(object(saved!.roles)[role]).trust), "identities");
  await about("services", "has no recognition section, or a learning section without a contract", row => { object(row.recognition); learningContract(row); });
  await about("binding", "is not a finished recognition binding with its evidence digest", row => catalogBinding(row, "required"));
  await about("catalog", "is not the evidence that the binding names, or the catalog was not empty", (_, binding) =>
    associationEvidence(binding, (pins.catalog as { path: string }).path, "required"), "binding");
  await about("values", "is not a file of launch-journal-values.ts init-epoch", row => {
    const [publishing, recognition] = (["publishing", "recognition"] as const).map(service => {
      const { epoch, restoreAnchorSha256 } = object(row[service]);
      insist(restoreAnchorSha256 === emptyStartAnchor(service, bytes32(epoch)), "different");
      return epoch;
    });
    insist(publishing !== recognition, "different");
  });
  await about("terms", "is not a terms file as step 5 of the guide describes it", async () => {
    const { path, sha256 } = pins.terms as { path: string; sha256: string };
    const { terms } = await termsFrom(path, sha256);
    for (const reason of unsignable(terms)) problems.push({ what: "pins.terms", reason });
    for (const line of lowLimits(terms)) io.notice("Warning. pins.terms: " + line);
  });
  await about("terms", "has a period that has not begun, or that ends within 16 minutes", row => windowOpen(row));
  await about("others", "must hold otherCatalogs with a list, and nothing else", row => { exact(row, ["otherCatalogs"]); insist(Array.isArray(row.otherCatalogs), "different"); });
  await about("others", "names a Worker that cannot be one of another site: each needs worker, projectId and bucketId, once, and none of this site's own", (row, binding) => {
    if (!Array.isArray(row.otherCatalogs)) return; // Named above.
    const others = row.otherCatalogs.map(object);
    return competingWorkers(holdersOnly(others), cloudflareAccounts + String(v.accountId), { writer: v.prefix + "-recognition", binding }, others, 0);
  }, "binding");
  await about("release", "is not a release build manifest", row => insist(row.schema === "pirate.linux-web2-release-build-manifest/1" && row.profile === "web2-first-song/1" &&
    [row.sourceHead, row.sourceTree].every(x => typeof x === "string" && /^[0-9a-f]{40}$/.test(x)) && bytes32(row.artifactDigest) && bytes32(row.sourceDigest), "different"));
  await about("tools", "is not the report of the operator tools archive", row => insist(row.schema === "pirate.operator-tools/1" && typeof row.listSha256 === "string", "different"));
  await about("tools", "is of another release than pins.release", (row, manifest) => same([row.sourceHead, row.sourceTree], [manifest!.sourceHead, manifest!.sourceTree]), "release");
}

/** What the handoff would otherwise compare only after approval 2, when a changed
 * plan is refused. For its check before registration is opened by hand. */
export async function checkPlan(plan: BreakPlan, source: (key: Source) => Promise<Row>, binding: Row, io: Pick<Ports, "notice">) {
  const problems: Problem[] = [], got: Record<string, Row> = {}, step = stepsInto(problems);
  for (const key of sources) if (key !== "workers") got[key] = await source(key);
  await compareFiles(plan as unknown as Row, plan.pins, got, problems, io, "plan");
  const config = object(object(object(got.request!.selection).preparation).config), policies = object(config.policies);
  await step("name", "is not the community name in pins.request", () => insist(object(config.app).label === plan.name, "different"));
  await step("rpcOrigin", "is not the origin of chainRpcUrl in pins.services", () =>
    insist(new URL(String(got.services!.chainRpcUrl)).origin === plan.rpcOrigin, "different"));
  await step("publishingOrigin", "is not deployment.managedOrigin in pins.services", () =>
    insist(object(got.services!.deployment).managedOrigin === plan.publishingOrigin, "different"));
  await step("pins.policy", "is not the policy of the registration plan that was reviewed", () =>
    insist(policyHash(parsePolicyDocument(got.policy)) === binding.policyHash, "different"));
  await step("pins.services", "has another recognition section than pins.request", () => same(got.services!.recognition, policies.recognition));
  // A wrong inputsTrust is named above already.
  if (!problems.some(({ what }) => what === "pins.inputsTrust")) await step("pins.services", "has another managedInputsTrust than pins.inputsTrust, so the server would refuse the sealed packet", () =>
    same(got.services!.managedInputsTrust, got.inputsTrust));
  await step("pins.binding", "is not the catalog binding that pins.request names", () => {
    const { providerBindingSha256, namespace } = object(policies.recognition);
    insist(hashJson(got.binding) === providerBindingSha256 && got.binding!.namespace === namespace, "different");
  });
  await step("pins.identities", "has another moderation or recognition signer than pins.request", () => {
    const { moderationSigner, recognitionSigner } = object(got.identities!.roles);
    insist(object(moderationSigner).address === policies.moderationSigner &&
      object(recognitionSigner).address === object(policies.recognition).signer, "different");
  });
  await step("pins.credential", "must have ref service-auth, generation 1 and sha256 with 0x", () => {
    const { ref, generation, sha256 } = got.credential!;
    insist(ref === "service-auth" && generation === 1, "different");
    bytes32(sha256);
  });
  for (const { what, reason } of problems) io.notice(what + " " + reason + ".");
  insist(!problems.length, "break_inputs_refused");
}

export async function checkInputs(file: string, lookFile: string, io: Pick<Ports, "release" | "notice">): Promise<Problem[]> {
  const problems: Problem[] = [];
  const bad = (what: string, reason: string) => { problems.push({ what, reason }); };
  const step = stepsInto(problems);
  const look = await step("administrator statement", files, async () => pinnedJSON(lookFile, await sha(lookFile)));
  const pin = await step("settings file", files, () => sha(file));
  const v = pin && await step("settings file", files, () => pinnedJSON(file, pin));
  if (!pin || !v) return problems;

  if (look) {
    if (look.pin !== pin) bad("administrator statement", "has another pin than the SHA-256 of the settings file, so it is for other settings");
    else {
      const seen = await step("administrator statement", "is not a first statement as docs/self-hosting/launch-break.md describes it", () => validateLook(look, pin, 1, null, 0));
      if (seen) await step("administrator statement", "is older than 22 hours", () => freshLook(seen, true));
    }
  }
  if (v.schema !== "pirate.launch-setup/1") bad("schema", "must be pirate.launch-setup/1");
  problems.push(...planProblems(v, own), ...unknown(v, ["schema", "directory", "approved", "pins", ...own]));
  if (typeof v.directory !== "string" || !isAbsolute(v.directory)) bad("directory", "must be an absolute path");
  else await step("directory", { launch_file_missing: "does not exist. Make it first, with mode 0700", backend_path_not_canonical: notCanonical,
    backend_private_directory_required: "must be a folder of your own that nobody else can open (mode 0700)" }, () => privateDirectory(String(v.directory)));

  const approved = record(v.approved) ? v.approved : {}, pins = record(v.pins) ? v.pins : {};
  const forms = { origin: [(x: string) => x.startsWith("https://") && URL.parse(x)?.origin === x, "must be an https address without a path or a slash at the end"],
    controller: [(x: string) => /^0x[0-9a-fA-F]{40}$/.test(x), "must be a wallet address"], publisher: [(x: string) => /^0x[0-9a-fA-F]{40}$/.test(x), "must be a wallet address"],
    communityKey: [(x: string) => /^0x[0-9a-f]{64}$/.test(x), "must be 0x and 64 small hex digits"] } as const;
  for (const key of approvedKeys) {
    const value = approved[key], [valid, reason] = forms[key];
    if (typeof value !== "string" || !valid(value)) bad("approved." + key, value === undefined ? "is missing" : reason);
  }
  problems.push(...unknown(approved, approvedKeys, "approved."), ...unknown(pins, pinned, "pins."));

  const wrong = pinProblems(pins, pinned), got: Record<string, Row | undefined> = {};
  problems.push(...wrong);
  for (const key of pinned) {
    if (wrong.some(row => row.what === "pins." + key)) continue;
    const { path, sha256 } = pins[key] as { path: string; sha256: string };
    // The Worker file is larger than the others may be.
    if (key === "workers") await step("pins.workers", files, async () => insist(await sha(path) === sha256, "launch_input_digest_mismatch"));
    else got[key] = await step("pins." + key, files, () => pinnedJSON(path, sha256));
  }
  await compareFiles(v, pins, got, problems, io, "settings");

  // Last, because it reads every file of the tools folder.
  if (!problems.length) try {
    const digest = await io.release(parseSettings(v).early);
    if (digest !== got.tools!.listSha256) bad("pins.tools", "is not the report of the tools folder that this command runs from");
  } catch (error) {
    const { what, reason } = release[fixedCode(error)] ?? { what: "pins.workers", reason: "is not the Worker file of this release" };
    bad(what, reason);
  }
  return problems;
}
