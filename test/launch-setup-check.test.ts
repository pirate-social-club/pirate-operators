// The check of the setup command, on real files. How it could fail:
// 1. It passes a wrong setting or file, which then stops the setup in front of the owner.
// 2. It stops at the first problem, so that each one costs another start.
// 3. It names no field, or another one, or gives a reason that does not fit.
// 4. It prints a value: a token in the wrong field, a path, file text.
// 5. It refuses settings that the setup accepts.
// 6. It passes a value that the signers refuse after approval 2, or refuses one that they accept.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { hash } from "../deploy/linux/backend-state.ts";
import { signRecord } from "../deploy/linux/installed-records.ts";
import { checkInputs } from "../harness/launch-setup-check.ts";
import { buildRegistrationFromInput } from "../harness/managed-registration-cli.ts";
import { CommunityError } from "../packages/community/common.ts";
import { authenticatedManagedRegistration } from "../packages/release/managed-publishing-admission.ts";
import { trustedRecognitionConfiguration, type SharedRecognitionConfiguration } from "../services/shared-recognition-configuration.ts";
import { projects, saved, setupInputs } from "./fixtures/setup-inputs.ts";
import { disposableIssuer, syntheticCommunity } from "./fixtures/synthetic-launch-signing.ts";

type Row = Record<string, any>;
const prefix = "pirate-example-publish", listSha256 = "f".repeat(64), token = "cfut_" + "Ab3dEf".repeat(7);
interface Case { files: Row; settings: Row; look: Row; dir: string; at: (name: string) => string }

/** Writes a good set, changed by `edit` before the digests and by `after` once all is on disk. */
async function prepared(t: TestContext, edit: (c: Case) => void = () => {}, after: (c: Case) => Promise<unknown> = async () => {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "setup-check-"))), at = (name: string) => join(dir, name + ".json");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const release = { sourceHead: "d".repeat(40), sourceTree: "e".repeat(40) };
  const files: Row = { ...setupInputs(prefix, Date.now()), workers: {}, complete: { deployment: "/service", target: {} },
    tools: { schema: "pirate.operator-tools/1", ...release, listSha256 },
    release: { schema: "pirate.linux-web2-release-build-manifest/1", profile: "web2-first-song/1", ...release,
      artifactDigest: "0x" + "d".repeat(64), sourceDigest: "0x" + "e".repeat(64) } };
  const settings: Row = { schema: "pirate.launch-setup/1", directory: join(dir, "work"), site: "pirate-example", prefix, ...projects,
    approved: { origin: "https://community.example", controller: "0x" + "Aa".repeat(20), publisher: "0x" + "4".repeat(40), communityKey: "0x" + "8".repeat(64) },
    clientId: "client", operatorProfile: "operator.name+site@example.invalid", admin: "fixture", state: "/srv/state", admission: "registration", period: "first",
    publishingOrigin: "https://" + prefix + ".example", rpcOrigin: "https://rpc.example",
    accountId: "a".repeat(32), cloudTokenId: "b".repeat(32), bootstrapTokenId: "c".repeat(32), pins: {} };
  const look: Row = { schema: "pirate.launch-rights/1", number: 1, previous: null, lookedAtMs: Date.now(), canCreate: true, role: "administrator",
    machine: { roles: ["read-this-folder"], groupRoles: [], additionalPrivileges: [], folderGrants: [], temporary: [] } };
  const c = { files, settings, look, dir, at };
  for (const key of Object.keys(files)) settings.pins[key] = { path: at(key), sha256: "" };
  edit(c);
  const put = (name: string, text: string) => writeFile(at(name), text, { mode: 0o600 });
  for (const [key, value] of Object.entries(files)) {
    await put(key, saved(value));
    if (settings.pins[key]?.sha256 === "") settings.pins[key].sha256 = hash(saved(value));
  }
  await mkdir(join(dir, "work"), { mode: 0o700 });
  await put("settings", saved(settings));
  await put("look", saved({ pin: hash(saved(settings)), ...look }));
  await after(c);
  return c;
}
const notices: string[] = [];
const check = (c: Case, release: () => Promise<string> = async () => listSha256) => checkInputs(c.at("settings"), c.at("look"), { release, notice: line => { notices.push(line); } });

test("a complete set of settings and files passes, also without learning", async t => {
  assert.deepEqual(await check(await prepared(t)), []);
  // Terms for two songs are accepted, and the owner is told what they mean.
  assert(notices.some(line => /^Warning\. pins\.terms: songs is enough for about 2 songs/.test(line)), notices.join("\n"));
  notices.length = 0;
  const large = { songs: 10_000_000, pinAdds: 30_000_000, pinBytes: "219902325555200", recognitionRequests: 20_000_000, postFeeWei: "10000000000000000000" };
  assert.deepEqual(await check(await prepared(t, c => { Object.assign(c.files.terms, { limits: large, quotas: { service: 20_000_000, community: 20_000_000 } }); })), []);
  assert.deepEqual(notices, []);
  assert.deepEqual(await check(await prepared(t, c => { delete c.files.services.learning; })), []);
  assert.deepEqual(await check(await prepared(t, c => { c.files.others.otherCatalogs = [{ worker: "another-recognition", projectId: "8", bucketId: "9" }]; })), []);
});

test("the check and the signers accept and refuse the same values", async t => {
  const { registrationInput, recognitionBody } = await syntheticCommunity(), { trust, der } = disposableIssuer("synthetic-service");
  const signs = (value: Row) => {
    const { limits, requestCap, quotas } = value.terms, input: Row = structuredClone(registrationInput);
    Object.assign(input, { admissionReference: value.admission, moderation: { budgetPeriod: value.period, requestCap } });
    input.grant.limits = limits;
    try {
      const registration = signRecord(buildRegistrationFromInput(input, trust), trust, der);
      authenticatedManagedRegistration(registration, trust);
      trustedRecognitionConfiguration(signRecord({ ...recognitionBody(registration), quotas } as SharedRecognitionConfiguration, trust, der), trust);
      return true;
    } catch { return false; }
  };
  const limit = (name: string, value: unknown) => (c: Case) => { c.files.terms.limits[name] = value; };
  const text = (name: string, value: string) => (c: Case) => { c.settings[name] = value; };
  const quotas = (service: number, community: number) => (c: Case) => { c.files.terms.quotas = { service, community }; };
  const cases: [good: boolean, what: string, edit: (c: Case) => void][] = [
    [true, "", () => {}],
    ...["a", "A z".replace(" ", ":") + "_./-9", "x".repeat(200)].map(value => [true, "admission", text("admission", value)] as [boolean, string, (c: Case) => void]),
    ...["a b", "x".repeat(201), "a,b", "ä", "a\u2028"].map(value => [false, "admission", text("admission", value)] as [boolean, string, (c: Case) => void]),
    ...["ab", "9_-", "x".repeat(64)].map(value => [true, "period", text("period", value)] as [boolean, string, (c: Case) => void]),
    ...["a", "Ab", "-a", "_a", "a.b", "a b", "x".repeat(65)].map(value => [false, "period", text("period", value)] as [boolean, string, (c: Case) => void]),
    [true, "requestCap", c => { c.files.terms.requestCap = 100; }], [false, "requestCap", c => { c.files.terms.requestCap = 101; }],
    [true, "songs", limit("songs", 10_000_000)], [false, "songs", limit("songs", 10_000_001)],
    [true, "pinAdds", limit("pinAdds", 30_000_000)], [false, "pinAdds", limit("pinAdds", 30_000_001)],
    [true, "pinBytes", limit("pinBytes", "219902325555200")], [false, "pinBytes", limit("pinBytes", "219902325555201")],
    [true, "recognitionRequests", limit("recognitionRequests", 20_000_000)], [false, "recognitionRequests", limit("recognitionRequests", 20_000_001)],
    [true, "postFeeWei", limit("postFeeWei", "10000000000000000000")], [false, "postFeeWei", limit("postFeeWei", "10000000000000000001")],
    [true, "quotas", quotas(20_000_000, 20_000_000)], [false, "quotas", quotas(20_000_001, 1)], [false, "quotas", quotas(10, 11)],
  ];
  for (const [index, [good, what, edit]] of cases.entries()) {
    const c = await prepared(t, edit), problems = await check(c);
    const { admission, period } = c.settings, label = index + " " + what + " " + JSON.stringify(problems);
    assert.equal(signs({ admission, period, terms: c.files.terms }), good, "the signers: " + label);
    assert.equal(problems.length, good ? 0 : 1, "the check: " + label);
  }
});

test("every wrong setting or file is named with its reason, and no value is shown", async t => {
  const cases: [what: string, reason: RegExp, edit?: (c: Case) => void, after?: (c: Case) => Promise<unknown>][] = [
    ["accountId", /32 hex digits/, c => { c.settings.accountId = token; }],
    ["cloudTokenId", /not the token/, c => { c.settings.cloudTokenId = token; }],
    ["bootstrapTokenId", /differ from cloudTokenId/, c => { c.settings.bootstrapTokenId = c.settings.cloudTokenId; }],
    ["automationProject", /other than projectId/, c => { c.settings.automationProject = c.settings.projectId; }],
    ["site", /is missing/, c => { delete c.settings.site; }],
    ["admin", /SSH alias/, c => { c.settings.admin = "-oProxyCommand=" + token; }],
    ["rpcOrigin", /without a path/, c => { c.settings.rpcOrigin = "https://rpc.example/" + token; }],
    ["publishingOrigin", /start with the prefix/, c => { c.settings.publishingOrigin = "https://other.example"; }],
    ["admission", /no space/, c => { c.settings.admission = "Trial " + token; }],
    ["period", /small letters/, c => { c.settings.period = "First"; }],
    ["operatorProfile", /space/, c => { c.settings.operatorProfile = "operator "; }],
    ["schema", /pirate\.launch-setup\/1/, c => { c.settings.schema = "pirate.launch-break/1"; }],
    ["review", /not a setting/, c => { c.settings.review = "0x" + "1".repeat(64); }],
    ["(an unknown name)", /not a setting/, c => { c.settings[token] = true; }],
    ["directory", /does not exist/, c => { c.settings.directory = join(c.dir, "nowhere"); }],
    ["directory", /mode 0700/, undefined, c => chmod(join(c.dir, "work"), 0o755)],
    ["approved.controller", /wallet address/, c => { c.settings.approved.controller = token; }],
    ["approved.communityKey", /is missing/, c => { delete c.settings.approved.communityKey; }],
    ["pins.credential", /not a setting/, c => { c.settings.pins.credential = { path: "/later", sha256: "0".repeat(64) }; }],
    ["pins.policy", /is missing/, c => { delete c.settings.pins.policy; }],
    ["pins.terms", /without 0x/, c => { c.settings.pins.terms.sha256 = "0x" + "1".repeat(64); }],
    ["pins.values", /changed after the settings/, c => { c.settings.pins.values.sha256 = "1".repeat(64); }],
    ["pins.workers", /changed after the settings/, c => { c.settings.pins.workers.sha256 = "1".repeat(64); }],
    ["pins.policy", /does not exist/, undefined, c => rm(c.at("policy"))],
    ["pins.policy", /mode 0600/, undefined, c => chmod(c.at("policy"), 0o644)],
    ["pins.policy", /no second name/, undefined, c => link(c.at("policy"), join(c.dir, "second.json"))],
    ["pins.policy", /real path/, c => { c.settings.pins.policy.path = join(c.dir, "linked.json"); }, c => symlink(c.at("policy"), join(c.dir, "linked.json"))],
    ["pins.policy", /real path/, c => { c.settings.pins.policy.path = c.dir + "/./policy.json"; }],
    ["pins.policy", /one JSON object/, c => { c.files.policy = token; }],
    ["pins.policy", /noticeSha256/, c => { c.files.policy = { note: token }; }],
    ["pins.complete", /complete\.json/, c => { delete c.files.complete.target; }],
    ["pins.identities", /this rolePlan/, c => { c.files.identities.approval = "0x" + "9".repeat(64); }],
    ["pins.serviceTrust", /serviceIssuer/, c => { c.files.serviceTrust = c.files.inputsTrust; }],
    ["pins.services", /learning section without a contract/, c => { c.files.services.learning = {}; }],
    ["pins.binding", /finished recognition binding/, c => { c.files.binding.identifyHost = "https://" + token; }],
    ["pins.catalog", /not empty/, c => { c.files.catalog.reads[1].response.data.num = 1; }],
    ["pins.values", /init-epoch/, c => { delete c.files.values.recognition; }],
    ["pins.terms", /step 5/, c => { delete c.files.terms.quotas; }],
    ["pins.terms", /requestCap is above the most/, c => { c.files.terms.requestCap = 101; }],
    ["pins.terms", /not begun/, c => { c.files.terms.expiresAt = Math.floor(Date.now() / 1000) + 600; }],
    ["pins.others", /otherCatalogs/, c => { c.files.others.more = true; }],
    ["pins.others", /another site/, c => { c.files.others.otherCatalogs = [{ worker: token, projectId: "8" }]; }],
    ["pins.others", /another site/, c => { const other = { worker: "another", projectId: "8", bucketId: "9" }; c.files.others.otherCatalogs = [other, other]; }],
    ["pins.release", /build manifest/, c => { c.files.release.profile = "other"; }],
    ["pins.tools", /another release/, c => { c.files.tools.sourceHead = "a".repeat(40); }],
    ["administrator statement", /other settings/, c => { c.look.pin = "1".repeat(64); }],
    ["administrator statement", /22 hours/, c => { c.look.lookedAtMs = Date.now() - 23 * 3600000; }],
    ["administrator statement", /first statement/, c => { c.look.number = 2; }],
    ["administrator statement", /does not exist/, undefined, c => rm(c.at("look"))],
    ["settings file", /one JSON object/, undefined, c => writeFile(c.at("settings"), "{" + token)],
  ];
  for (const [what, reason, edit, after] of cases) {
    const c = await prepared(t, edit, after), problems = await check(c), text = JSON.stringify(problems);
    const label = what + " " + reason + " " + text;
    assert(problems.some(row => row.what === what && reason.test(row.reason)), label);
    // The statement is for the settings as they were, so it is named beside a changed settings file.
    assert.deepEqual([...new Set(problems.map(row => row.what))].filter(name => name !== what && !(what === "settings file" && name === "administrator statement")), [], label);
    assert(!text.includes(token) && !text.includes(c.dir), label);
  }
});

test("another prefix is named in the setting and in the file that it belongs to", async t => {
  const problems = await check(await prepared(t, c => { c.settings.prefix = "pirate-other"; }));
  assert.deepEqual(problems.map(row => row.what), ["publishingOrigin", "pins.rolePlan"]);
});

test("all problems are named at once, and the tools folder is read only when nothing else is wrong", async t => {
  const c = await prepared(t, c => {
    c.settings.accountId = token;
    delete c.settings.approved.origin;
    c.files.policy = {};
    c.look.lookedAtMs = 1;
  });
  let reads = 0;
  const problems = await check(c, async () => { reads++; return listSha256; });
  assert.deepEqual(problems.map(row => row.what), ["administrator statement", "accountId", "approved.origin", "pins.policy"]);
  assert.equal(reads, 0);
  const good = await prepared(t);
  for (const [code, what] of [["break_profile_mismatch", "operatorProfile"], ["break_clean_environment_required", "environment"],
    ["break_tools_files_changed", "tools folder"], [token, "pins.workers"]] as const)
    assert.deepEqual((await check(good, async () => { throw new CommunityError(code); })).map(row => row.what), [what]);
  assert.deepEqual((await check(good, async () => "0".repeat(64))).map(row => row.what), ["pins.tools"]);
});

test("the command names the problems and ends without asking a server", async t => {
  const c = await prepared(t, c => { c.settings.accountId = token; });
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "../harness/launch-setup.ts"), "--check", c.at("settings"), c.at("look")],
    { encoding: "utf8", env: { PATH: "/nonexistent" }, timeout: 60000 });
  const seen = result.stdout + result.stderr;
  assert.equal(result.status, 1, seen);
  assert(seen.includes("accountId must be the 32 hex digits") && seen.includes('{"error":"setup_inputs_refused"}'), seen);
  assert(!seen.includes(token) && !seen.includes(c.dir), seen);
});

// The programs keep logins in memory. A crash must not write them to disk, also
// not when the shell that started them allows core dumps.
for (const program of ["launch-setup.ts", "launch-break.ts"]) test(program + " leaves no core dump", async t => {
  const dir = await mkdtemp(join(tmpdir(), "launch-dumps-")), seen = join(dir, "seen");
  t.after(() => rm(dir, { recursive: true }));
  await writeFile(join(dir, "look.mjs"), `import { readFileSync, writeFileSync } from "node:fs";
    process.on("exit", () => writeFileSync(${JSON.stringify(seen)}, readFileSync("/proc/self/limits", "utf8") + readFileSync("/proc/self/coredump_filter", "utf8")));`);
  const missing = join(dir, "missing"), pins = program === "launch-setup.ts" ? [missing, missing] : [missing, "0", missing, "0"];
  const result = spawnSync("/bin/bash", ["-c", 'ulimit -Sc "$(ulimit -Hc)"; exec "$@"', "bash", process.execPath, "--import", join(dir, "look.mjs"),
    join(import.meta.dirname, "../harness", program), "--check", ...pins], { env: { PATH: "/usr/bin:/bin" }, encoding: "utf8" });
  assert.equal(result.status, 1, result.stderr);
  const state = await readFile(seen, "utf8");
  assert.match(state, /^Max core file size +0 +0 /m);
  assert.match(state, /^0+$/m);
});
