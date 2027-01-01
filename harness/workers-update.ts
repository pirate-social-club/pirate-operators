// The owner's one command for the hosted Workers of an installed site. It brings them to the code of these operator tools.
//   node harness/workers-update.ts --install FOLDER --workers DIGEST
// FOLDER is the folder of the first installation. DIGEST is what `community-upgrade` prints at its end, so tools of another
// release are refused. Everything else is found here or read from Cloudflare. managed-worker-update.mjs makes the change:
// only the script of a Worker, with the way back. The token comes from the terminal or from stdin, stays in memory, and
// goes only to Cloudflare's API.
//
// Ways this can fail, each with a test in test/workers-update.test.ts:
// a current Worker is written again; a missing right shows only after a change; one new and one old Worker stay; a power cut
// leaves an attempt that no later run or token can finish; an upload without an answer blocks every later run; a wrong token
// or tools of another release are used; the token is printed or saved; new Workers that do not answer the site stay, also when
// the wait for the answer or the way back is cut; good code goes back because the site is down for another reason much later.
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync,
  rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { acceptReceipt, checkInstalledMailbox, cloudflare, everyPage, reader, readPackage, rightsCheck, run, sha, Stop, store, type Api, type Installation, type Role, type Target }
  from "./managed-worker-update.mjs";

type Row = Record<string, any>;
export interface Ports {
  fetch: typeof fetch;
  /** Runs `managed-install-cli.ts --action package` with this input file. */
  build(input: string): Promise<void>;
  /** Asked for only after everything on this computer is ready. */
  token(): Promise<string>;
  say(line: string): void;
  wait(ms: number): Promise<unknown>;
}
const ROLES: Role[] = ["recognition", "publish"], DAY = 86_400_000;
const need: (ok: unknown, code: string, more?: Row) => asserts ok = (ok, code, more) => { if (!ok) throw new Stop(code, more); };
const root = resolve(import.meta.dirname, "..");
/** This file holds the digests of both Workers' code and the text that is added to it. `community-upgrade` hashes the same file. */
export const codeDigest = () => sha(readFileSync(join(root, "harness/managed-configuration-delivery.ts")));

const RIGHTS = ["Workers Scripts: Edit", "D1: Read", "Queues: Read", "Workers R2 Storage: Read"] as const;
const TOKEN_STEPS = (account: string) => [
  "Make a Cloudflare token for this one use:",
  `  dash.cloudflare.com, account ${account}, Manage Account, Account API Tokens, Create Token, Create Custom Token.`,
  `  Account permissions, exactly these four: ${RIGHTS.join("; ")}.`,
  "  No zone permission. Token expiration: tomorrow, or 7 days at most.",
  "This command does not keep the token. Do not use a token of the first installation.",
];

// ---- what the first installation left

interface Install { accountId: string; cloudTokenId: string; bootstrapTokenId: string; packageDir: string; stateDir: string; profileHash: string;
  home: string; prefix: string; databaseId: string; profile: Row; installation: Installation }

function json(file: string): any {
  const info = lstatSync(file);
  need(info.isFile() && info.uid === process.getuid!() && !(info.mode & 0o077), "install_file_not_private", { file });
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { throw new Stop("install_file_unreadable", { file }); }
}
function configs(folder: string, depth = 5): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap(row => {
    const path = join(folder, row.name);
    if (row.isFile() && row.name === "config.json") return [path];
    return row.isDirectory() && depth && !["node_modules", "deployment"].includes(row.name) && !row.name.startsWith("workers-update-") ? configs(path, depth - 1) : [];
  });
}
/** The one installation below this folder whose Workers were created. A folder can also hold attempts that ended before that. */
export function findInstall(given: string): Install {
  let place: string;
  try { place = realpathSync(resolve(given)); } catch { throw new Stop("install_folder_missing", { folder: given }); }
  const files = lstatSync(place).isFile() ? [place] : configs(place);
  const found = files.map(file => ({ file, row: json(file) })).filter(({ row }) => ["accountId", "cloudTokenId", "bootstrapTokenId", "packageDir",
    "stateDir", "profileHash"].every(key => typeof row?.[key] === "string") && existsSync(join(row.stateDir, "deployment-verified.json")));
  need(found.length, "first_install_not_found", { folder: place });
  need(found.length === 1, "several_installs_found", { files: found.map(x => x.file) });
  const { file, row } = found[0]!, profileFile = join(row.packageDir, "managed-web2-package.json");
  need(existsSync(profileFile), "installed_package_missing", { file: profileFile });
  const profile = json(profileFile), verified = json(join(row.stateDir, "deployment-verified.json"));
  need(readPackage(row.packageDir, profile.prefix).profileHash === row.profileHash && verified.profileHash === row.profileHash, "installed_package_changed", { file: profileFile });
  const { publishingWorker: pub, recognitionWorker: rec } = verified;
  need(verified.schema === "pirate.managed-web2-deployment-verified/1" && [pub, rec].every((worker, i) =>
    worker?.name === profile.prefix + (i ? "-recognition" : "") && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(worker.versionId) &&
    worker.bundleSha256 === profile.bundles[i].sha256), "original_version_unknown");
  const mailbox = rec.mailbox;
  need(pub.mailbox === undefined && (profile.recognitionPolicy === undefined ? mailbox === undefined :
    mailbox?.scriptName === rec.name && mailbox.className === "Mailbox" && mailbox.storage === "sqlite" &&
    typeof mailbox.namespaceId === "string" && mailbox.namespaceId.trim().length > 0), "mailbox_unexpected");
  const installation = { publish: pub.versionId, recognition: rec.versionId, mailboxNamespaceId: mailbox?.namespaceId ?? null };
  return { ...row, installation, home: join(dirname(file), "workers-update-" + profile.prefix), prefix: profile.prefix, databaseId: verified.publishingDatabase?.id, profile };
}

/** What `--action package` was given when it made this package. */
export const packageInputs = (p: Row): Row => ({ prefix: p.prefix, planId: p.identity.planId, publishing: p.publishing, recognition: p.recognition,
  trust: p.trust, admissionMigrationName: p.admissionMigrationName, admissionWindowRotationMigrationName: p.admissionWindowRotationMigrationName,
  recognitionMigrationName: p.recognitionMigrationName,
  ...(p.recognitionOperationsMigrationName ? { recognitionOperationsMigrationName: p.recognitionOperationsMigrationName } : {}) });
/** The package of these tools for this site, from the values in the installed package. The build itself checks the
 * signatures in them, and managed-worker-update.mjs refuses a package with another configuration, database or binding. */
async function buildPackage(install: Install, digest: string, ports: Ports) {
  const { home, profile } = install, folder = join(home, "package-" + digest.slice(0, 16)), result = join(folder, "deployment");
  if (existsSync(folder)) {
    // Whole files only. After a power cut right after a build some can be empty, and building them again gives the same.
    try { readPackage(result, profile.prefix); return result; } catch { rmSync(folder, { recursive: true }); }
  }
  // A power cut during a build leaves only such a name. The lock in main() excludes another run.
  for (const name of readdirSync(home)) if (name.startsWith("building-")) rmSync(join(home, name), { recursive: true });
  ports.say("Building the Workers of this release for the site. This takes about half a minute.");
  const directory = join(home, "building-" + randomUUID()), input = directory + ".json";
  // A recognition Worker with a Mailbox was selected by a policy of the host that has expired since. findInstall() has compared
  // this digest with the receipt of the first deployment, and the build takes the selection from exactly that package.
  const installed = profile.recognitionPolicy ? { installed: { packageDir: install.packageDir, profileHash: install.profileHash } } : {};
  writeFileSync(input, JSON.stringify({ directory, inputs: packageInputs(profile), ...installed }), { mode: 0o600, flag: "wx" });
  await ports.build(input);
  renameSync(directory, folder);
  rmSync(input);
  return result;
}

// ---- Cloudflare

const refused = (error: unknown) => error instanceof Stop && error.message === "provider_refused" ? Number(error.more.status) : 0;
const denied = (error: unknown) => [401, 403].includes(refused(error));
function rightFor(path: string) {
  // The database itself was readable before, so only its query can still be refused.
  if (path.endsWith("/query")) return "D1: Edit, because Cloudflare did not accept D1: Read for a query";
  return path.includes("/d1/") ? RIGHTS[1] : path.includes("/queues") ? RIGHTS[2] : path.includes("/r2/") ? RIGHTS[3] : RIGHTS[0];
}
/** Adds the name of the missing right to a refusal. */
const named = (api: Api): Api => async (method, path, ...rest) => {
  try { return await api(method, path, ...rest); }
  catch (error) { if (denied(error)) (error as Stop).more.missing = [rightFor(path)]; throw error; }
};

async function checkToken(api: Api, install: Install) {
  const a = "/accounts/" + install.accountId;
  let token: Row;
  try { token = await api("GET", a + "/tokens/verify"); }
  catch (error) { if (refused(error)) throw new Stop("token_not_accepted"); throw error; }
  need(token.status === "active", "token_not_accepted");
  need(token.id !== install.cloudTokenId && token.id !== install.bootstrapTokenId, "token_of_the_first_installation");
  const left = Date.parse(token.expires_on) - Date.now();
  need(left <= 8 * DAY, "token_must_end_within_a_week"); // Also without an end, which gives NaN.
  need(left > 900_000, "token_ends_too_soon");
  return String(token.id);
}
/** All four rights, before anything is changed, and the ids of the two Workers. */
async function checkRights(api: Api, target: Target, install: Install) {
  const a = "/accounts/" + target.accountId, missing: string[] = [], names = { publish: target.prefix, recognition: target.prefix + "-recognition" };
  const allowed = async <T>(right: string, ask: () => Promise<T>) => {
    try { return await ask(); } catch (error) { if (!denied(error)) throw error; missing.push(right); return undefined; }
  };
  const workers = () => everyPage(path => api("GET", a + path), "/workers/workers", "id") as Promise<Row[]>;
  const write = async () => {
    const { path, body } = rightsCheck(target);
    try { await api("POST", path, body, true); }
    catch (error) { if ([400, 404].includes(refused(error))) return; throw error; } // It may write, and there is nothing of that name.
    throw new Stop("rights_check_unexpected");
  };
  const [list] = await Promise.all([allowed(RIGHTS[0], workers), allowed(RIGHTS[0], write),
    allowed(RIGHTS[1], () => api("GET", `${a}/d1/database/${install.databaseId}`)), allowed(RIGHTS[2], () => api("GET", a + "/queues?page=1&per_page=100")),
    allowed(RIGHTS[3], () => api("GET", `${a}/r2/buckets/${target.prefix}-media`))]);
  need(!missing.length && list, "token_lacks_rights", { missing: RIGHTS.filter(right => missing.includes(right)) });
  const id = (name: string) => {
    const rows = list.filter(row => row.name === name);
    need(rows.length === 1, "worker_not_found", { worker: name, account: target.accountId });
    return String(rows[0]!.id);
  };
  return { publish: id(names.publish), recognition: id(names.recognition) };
}

/** Saves a note whole or not at all, and over an earlier one of the same name. */
function note(state: string, name: string, value: unknown) {
  const part = join(state, ".unfinished-note");
  writeFileSync(part, JSON.stringify(value) + "\n", { mode: 0o600, flush: true });
  renameSync(part, join(state, name + ".json"));
  const folder = openSync(state, constants.O_DIRECTORY | constants.O_RDONLY);
  try { fsyncSync(folder); } finally { closeSync(folder); }
}
/** What the site itself asks its publishing Worker before it uses it. No token goes there. */
async function answers(install: Install, ports: Ports) {
  const body = install.profile.publishing?.registrations?.[0]?.body;
  try {
    const reply = await ports.fetch(install.profile.publishing.origin + "/health", { redirect: "manual", signal: AbortSignal.timeout(15_000),
      headers: { "x-pirate-community": body.scope.communityId, "x-pirate-owner-grant": body.grant.sha256, "x-pirate-pin-custody": "community" } });
    const found = JSON.parse(new TextDecoder().decode(await reply.arrayBuffer()));
    return reply.status === 200 && found.service === "pirate-managed-web2/1" && found.profileHash === install.profileHash;
  } catch { return false; }
}

// ---- the command

export async function updateWorkers(o: { install: string; workers: string }, ports: Ports) {
  need(/^[0-9a-f]{64}$/.test(o.workers), "workers_digest_invalid");
  need(o.workers === codeDigest(), "tools_of_another_release");
  const install = findInstall(o.install), { home, prefix, accountId, installation } = install, state = join(home, "state");
  for (const folder of [home, state]) if (!existsSync(folder)) mkdirSync(folder, { mode: 0o700 });
  // Two config files can lie in one folder. The name of `home` keeps their sites apart, and this refuses a folder that was copied or renamed.
  const saved = store(state);
  const installedDigest = (role: Role): string => install.profile.bundles[Number(role === "recognition")].sha256.slice(2);
  for (let i = 1; i <= saved.attempts; i++) {
    const prior = saved.plan(saved.load("intent-" + i).digest), of = prior.target;
    need(of.prefix === prefix && of.accountId === accountId && prior.installed.profileHash === install.profileHash, "state_of_another_site", { folder: home });
    need(ROLES.every(role => prior.origin[role].version === installation[role] &&
      prior.origin[role].sha256 === installedDigest(role)), "original_version_unknown");
    checkInstalledMailbox(prior.before.recognition.version, installation);
  }
  const next = await buildPackage(install, o.workers, ports);

  for (const line of TOKEN_STEPS(accountId)) ports.say(line);
  const token = await ports.token();
  need(/^[A-Za-z0-9_-]{8,200}$/.test(token), "token_unreadable");
  const connect = (t: Target) => named(cloudflare(t, token, ports.fetch));
  const first: Target = { accountId, prefix, installation, tokenId: "", workerIds: {}, zoneIds: [] };
  const tokenId = await checkToken(cloudflare(first, token, ports.fetch), install);
  const target = { ...first, tokenId, workerIds: await checkRights(cloudflare(first, token, ports.fetch), first, install) };
  const act = (mode: "plan" | "update" | "verify" | "rollback", more: { target?: string; approve?: string; tokenId?: string }) =>
    run({ mode, state, ...more }, connect, ports.wait);

  /** Six tries, because a new version needs a moment everywhere. */
  const healthy = async () => {
    for (let i = 0; ; i++) {
      if (await answers(install, ports)) return true;
      if (i === 5) return false;
      await ports.wait(5000);
    }
  };
  /** An applied update is over only when the publishing Worker has answered the site. If it did before the update and does not
   * now, the old code comes back. `health-N` is saved before the first change and `answered-N` after the answer, so a later run
   * goes on here after a cut, and never takes code back that has once answered. */
  const settle = async (attempt: number) => {
    const s = store(state);
    if (!s.applied(attempt) || !s.has("health-" + attempt) || s.has("answered-" + attempt)) return;
    if (await healthy()) return note(state, "answered-" + attempt, { at: Date.now() });
    if (s.load("health-" + attempt).healthy !== true) return;
    await act("rollback", { approve: s.load("intent-" + attempt).digest, tokenId });
    throw new Stop("new_workers_do_not_answer", { rolledBack: true });
  };

  // An earlier run that was cut. Finish its record if both Workers serve the new code, and otherwise bring the old code back.
  const before = store(state), n = before.attempts;
  if (n && !before.rolledBack(n) && !before.applied(n)) {
    ports.say("An earlier run was interrupted. Looking at what it changed.");
    const same = { approve: before.load("intent-" + n).digest as string, tokenId };
    let finished = false;
    if (before.has("uploaded-" + n) && !before.has("returning-" + n) && !before.has("rollback-drift-" + n)) {
      try { await act("verify", same); finished = true; }
      catch (error) { if (!(error instanceof Stop) || error.message.startsWith("provider_")) throw error; }
    }
    if (!finished) await act("rollback", same);
  }
  if (n) await settle(n);

  const api = connect(target), cf = reader(target, api);
  const installed = (role: Role) => ({ workerId: target.workerIds[role], version: installation[role],
    sha256: installedDigest(role) });
  const workers = { publish: installed("publish"), recognition: installed("recognition") };
  const look = async () => {
    const s = store(state);
    let last = s.attempts;
    while (last && !s.applied(last)) last--;
    if (last) {
      // Return only a receipt the installer can use for the versions actually serving.
      const receipt = sha(s.bytes("applied-" + last));
      const accepted = await acceptReceipt({ state, receipt, accountId, prefix, profileHash: install.profileHash, workers },
        (path, body) => api(body === undefined ? "GET" : "POST", path, body));
      need(accepted, "original_version_unknown");
      return { publish: accepted.workers.publish.live, recognition: accepted.workers.recognition.live, receipt };
    }
    for (const role of ROLES) {
      const { version, sha256 } = workers[role];
      need((await cf.head(role)).version === version, "original_version_unknown");
      const { view } = await cf.version(role, version);
      if (role === "recognition") checkInstalledMailbox(view, installation);
      need(view.sha256 === sha256 && (await cf.head(role)).version === version, "original_version_unknown");
    }
    return workers;
  };
  const serves = (folder: string, live: Awaited<ReturnType<typeof look>>) => {
    const { roles } = readPackage(folder, prefix);
    return ROLES.every(role => roles[role].sha256 === live[role].sha256);
  };
  const result = (status: string, changed: Role[], live: Awaited<ReturnType<typeof look>>) => {
    return { status, changed: changed.map(role => prefix + (role === "publish" ? "" : "-recognition")),
      versions: { publish: live.publish.version, recognition: live.recognition.version },
      // Later commands of the first installation need both, see docs/self-hosting/upgrade.md.
      ...("receipt" in live ? { state, receipt: live.receipt } : {}) };
  };

  const live = await look();
  if (serves(next, live)) {
    const done = result("current", [], live);
    need(await healthy(), "publishing_does_not_answer", done);
    return done;
  }
  const known = [install.packageDir, ...readdirSync(home).filter(name => /^package-[0-9a-f]{16}$/.test(name)).map(name => join(home, name, "deployment"))];
  const running = known.find(folder => serves(folder, live));
  need(running, "workers_have_unknown_code", { folder: home });
  const file = join(home, "target.json");
  writeFileSync(file, JSON.stringify({ schema: "pirate.managed-worker-update-target/2", ...target, installed: install.packageDir, running, target: next }), { mode: 0o600 });
  ports.say("Comparing the Workers with this release.");
  const plan = await act("plan", { target: file }), attempt = store(state).attempts + 1;
  note(state, "health-" + attempt, { healthy: await healthy() });
  ports.say(`Updating ${plan.steps.length === 2 ? "both Workers" : "one Worker"}. Do not stop the command. If it is cut, repeat it.`);
  await act("update", { approve: plan.digest });
  await settle(attempt);
  const done = result("updated", plan.steps, await look());
  // Without an answer before the update either, the new code is not the reason, and it stays.
  need(store(state).has("answered-" + attempt), "publishing_does_not_answer", done);
  return done;
}

const NEXT: Record<string, string> = {
  tools_of_another_release: "Use the operator tools of the release that the site runs. Repeat community-upgrade on the server to see its commit and digest again.",
  install_folder_missing: "Name the folder on this computer where the first installation was done.",
  first_install_not_found: "Name the folder of the first installation: `directory` in the settings of launch-setup.ts, or the private config file of a manual setup.",
  several_installs_found: "Name one of these files with --install.",
  installed_package_missing: "The package of the first installation is needed. Bring this file back from your copy of that folder.",
  state_of_another_site: "Nothing was changed. This folder holds the updates of another site. Move it back to that site’s files, and repeat.",
  token_not_accepted: "Make it under Manage Account, Account API Tokens, in the account named above, and copy it whole. A token under My Profile does not work.",
  token_unreadable: "Copy the token again, without spaces.",
  token_of_the_first_installation: "Nothing was changed. Make a token of its own for this command.",
  token_must_end_within_a_week: "Nothing was changed. Make a token that ends within 7 days.",
  token_ends_too_soon: "Nothing was changed. Make a token that lasts until tomorrow.",
  token_lacks_rights: "Nothing was changed. Add the missing rights to the token at Cloudflare, or make a new one, and repeat.",
  worker_not_found: "Nothing was changed. The account has no Worker of this name. Check that it was not deleted or renamed.",
  original_version_unknown: "The Workers do not match the installation or its last update. Do not repeat the command. Ask for help with this answer.",
  workers_have_unknown_code: "Nothing was changed. The Workers run code that no package in this folder has. Ask for help before you change them.",
  release_changes_migrations: "Nothing was changed. This release changes a database of the Workers, and this command never does that. Ask for help.",
  release_changes_the_resource_program: "Nothing was changed. This release changes more than the code of the Workers. Ask for help.",
  mailbox_unexpected: "The Mailbox of the recognition Worker, where its work waits, is not as the first installation made it. Do not repeat the command. Ask for help with this answer.",
  upload_changes_the_mailbox: "Cloudflare reports that the new code would change the Mailbox of the recognition Worker, where its work waits. Do not repeat the command. Ask for help with this answer.",
  release_changes_the_mailbox: "Nothing was changed. This release changes more than the code of the Workers. Ask for help.",
  release_changes_configuration: "Nothing was changed. This release reads the settings of the Workers differently. Ask for help.",
  publishing_does_not_answer: "Both Workers have the code of this release, but the publishing Worker does not answer the site. It did not before this update either, or an earlier run has already seen it work. Look at the site’s Status page, and repeat the command when it is well.",
  new_workers_do_not_answer: "The old code is back and serves. Ask for help before you repeat.",
  update_already_running: "Another run of this command is at work.",
};
/** One fixed answer. No provider text, and nothing of an unexpected error, because it could hold the token. */
export function explain(error: unknown) {
  if (!(error instanceof Stop)) return { error: "workers_update_unconfirmed", next: "Repeat the command. It finds out first what the last run did." };
  const { message: code, more } = error, missing = more.missing ?? more.cause?.missing;
  const next = missing && code !== "token_lacks_rights" ? `The token lacks this right: ${missing.join("; ")}.` : NEXT[code] ?? (/mailbox/.test(more.cause?.code) ? NEXT[more.cause.code] : undefined);
  const back = code !== "update_failed" ? [] : [more.rolledBack ? "The old code serves again." : "One Worker may have new code and the other old code. They understand each other, so the site goes on."];
  return { error: code, ...more, next: [...back, next ?? "Repeat the command. If it stops here again, ask for help with this answer."].join(" ") };
}

/** Without echo. A pipe works too: the whole input is the token. */
async function readToken(): Promise<string> {
  const { stdin, stderr } = process;
  if (!stdin.isTTY) { let all = ""; for await (const part of stdin.setEncoding("utf8")) all += part; return all.trim(); }
  stderr.write("Paste the token and press Enter. It is not shown: ");
  stdin.setRawMode(true).setEncoding("utf8");
  try {
    let all = "";
    for await (const part of stdin) for (const key of String(part)) {
      if (key === "\u0003" || key === "\u0004") throw new Stop("interrupted");
      if (key === "\r" || key === "\n") return all.trim();
      all = key === "\u007f" ? all.slice(0, -1) : all + key;
    }
    return all.trim();
  } finally { stdin.setRawMode(false); stderr.write("\n"); }
}

/** The real build, in a process of its own. */
export const build = (input: string) => new Promise<void>((done, fail) => {
  const env = Object.fromEntries(["PATH", "HOME", "TMPDIR"].flatMap(key => process.env[key] ? [[key, process.env[key]]] : []));
  execFile(process.execPath, ["harness/managed-install-cli.ts", "--action", "package", "--config", input], { cwd: root, env, maxBuffer: 1 << 24 }, (error, _out, text) => {
    if (!error) return done();
    fail(new Stop("package_build_failed", { reason: /^\{"error":"([a-z0-9_]{1,80})"\}$/m.exec(text)?.[1] ?? "unknown" }));
  });
});

async function main() {
  process.umask(0o077);
  let values: { install?: string; workers?: string };
  try { ({ values } = parseArgs({ options: { install: { type: "string" }, workers: { type: "string" } } })); } catch { values = {}; }
  const { install, workers } = values;
  need(install && workers, "workers_arguments_invalid", { needed: ["--install", "--workers"] });
  execFileSync("/usr/bin/prlimit", ["--pid", String(process.pid), "--core=0:0"], { env: {}, stdio: "ignore" });
  const home = findInstall(install).home;
  if (!existsSync(home)) mkdirSync(home, { mode: 0o700 });
  const lock = openSync(home, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    try { execFileSync("/usr/bin/flock", ["--nonblock", "3"], { stdio: ["ignore", "ignore", "ignore", lock] }); }
    catch { throw new Stop("update_already_running"); }
    const say = (line: string) => { process.stderr.write(line + "\n"); };
    const done = await updateWorkers({ install, workers }, { fetch, build, token: readToken, say, wait: ms => new Promise(r => setTimeout(r, ms)) });
    say(done.status === "current" ? "Both Workers already have the code of this release. Nothing was changed." : "The Workers have the code of this release.");
    say("You can delete the token at Cloudflare now.");
    process.stdout.write(JSON.stringify(done) + "\n");
  } finally { closeSync(lock); }
}
if (import.meta.main) main().then(() => process.exit(0), error => {
  const { next, ...row } = explain(error);
  process.stderr.write(JSON.stringify(row.error === "workers_arguments_invalid" ? row : { ...row, next }) + "\n");
  process.exit(1);
});
