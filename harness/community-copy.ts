#!/usr/bin/env node
/** Keeps a copy of a community away from its server. Run it on the operator's machine.
 *
 *   community-copy.ts key  --name FILE
 *   community-copy.ts pull --server ADMIN@HOST --site SITE --public-key FILE.pub --to FOLDER
 *   community-copy.ts open --copy FILE --private-key FILE --to NEW_FOLDER
 *
 * See docs/self-hosting/community-copy.md. */
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { constants, rmSync } from "node:fs";
import { link, lstat, mkdir, open, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { copyFiles, databaseWhole, publicKeyArgument, readPublicKey, recipientOf, REPORT, SITE, wholeCopy, type CopyHeader, type CopyReceipt } from "../deploy/linux/community-copy-format.ts";

export class Refused extends Error {
  readonly detail: Record<string, unknown>;
  constructor(code: string, detail: Record<string, unknown> = {}) { super(code); this.detail = detail; }
}
export function check(ok: unknown, code: string, detail?: Record<string, unknown>): asserts ok { if (!ok) throw new Refused(code, detail); }

/** Root finds the installation from its unit, takes the lock of setup and upgrades,
 * and hands over to the service account, which never gets that lock. Root reads
 * only files that root owns: the unit and setup's own record, which goes in as
 * standard input. An unfinished upgrade has a unit that ends for good if it meets
 * this lock, so it is looked for before the lock is taken, and again after. */
export const SERVER_SCRIPT = String.raw`set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077
cd /
stop() { printf '{"error":"%s"}\n' "$1" >&2; exit 1; }
site=$1 key=$2
[[ $site =~ ^[a-z0-9][a-z0-9-]{0,99}$ && $key =~ ^[A-Za-z0-9_-]+$ ]] || stop copy_arguments_invalid
unit=/etc/systemd/system/pirate-web2-$site.service setup=/var/lib/pirate-web2-setup/$site
boot=community-upgrade-$site.service
[ "$(id -u)" = 0 ] || stop run_as_root
roots() { [ ! -L "$1" ] && [ "$2" "$1" ] && [ "$(stat -c %u -- "$1")" = 0 ]; }
[ -f "$unit" ] && [ -f "$setup/lock" ] && [ -f "$setup/steps.json" ] || stop site_not_found
roots "$setup" -d && roots "$unit" -f && roots "$setup/lock" -f && roots "$setup/steps.json" -f || stop root_files_unsafe
[ "$(stat -c %s -- "$setup/steps.json")" -le 16777216 ] || stop setup_record_too_large
finished() {
  local path
  for path in "/etc/systemd/system/$boot" "/etc/systemd/system/multi-user.target.wants/$boot"; do
    if [ -e "$path" ] || [ -L "$path" ]; then stop upgrade_unfinished; fi
  done
}
finished
exec 9<"$setup/lock"
flock -n 9 || stop setup_or_upgrade_running
finished
found=$(sed -n 's|^ExecStart=\(/[^ ]*\)/toolchain/node --import [^ ]* \1/source/deploy/linux/web2-service-boot\.ts \(/[^ ]*\)$|\1 \2|p' "$unit")
user=$(sed -n 's/^User=//p' "$unit")
[[ $found =~ ^[^[:space:]]+\ [^[:space:]]+$ && $user =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]*$ ]] || stop installed_unit_unknown
read -r release service <<<"$found"
uid=$(id -u -- "$user") gid=$(id -g -- "$user")
[ "$uid" != 0 ] || stop installed_unit_unknown
as_service() { setpriv --reuid "$uid" --regid "$gid" --clear-groups env -i HOME=/ PATH=/usr/bin:/bin "$@" 9<&-; }
program=$release/source/deploy/linux/web2-community-copy-cli.ts
as_service test -f "$program" </dev/null || stop version_cannot_copy
as_service nice -n 10 "$release/toolchain/node" --import "$release/toolchain/node_modules/tsx/dist/loader.mjs" "$program" \
  "$site" "$service" "/var/lib/pirate-web2-keys/$site" "$setup" "$key" <"$setup/steps.json"
`;

export async function createKey(file: string) {
  for (const path of [file, file + ".pub"]) {
    const exists = await lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    });
    check(!exists, "copy_key_exists", { path });
  }
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 3072 });
  try {
    await writeFile(file, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Refused("copy_key_exists", { path: file });
    throw error;
  }
  try {
    await writeFile(file + ".pub", publicKey.export({ format: "pem", type: "spki" }), { mode: 0o644, flag: "wx" });
  } catch (error) {
    await rm(file, { force: true }).catch(() => {});
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Refused("copy_key_exists", { path: file + ".pub" });
    throw error;
  }
  return { status: "key_created", privateKey: file, publicKey: file + ".pub",
    next: "Move the private key away from this machine and keep it twice. Without it every copy is worthless." };
}

export const SIGNALS = ["SIGHUP", "SIGINT", "SIGTERM"] as const;

export async function pull(input: { server: string; site: string; publicKeyFile: string; folder: string; ssh?: string }): Promise<Record<string, unknown>> {
  const { server, site } = input, folder = resolve(input.folder);
  check(SITE.test(site) && /^[A-Za-z0-9._@:-]+$/.test(server) && !server.startsWith("-"), "copy_arguments_invalid");
  const publicKey = readPublicKey(await readFile(input.publicKeyFile));
  await mkdir(folder, { recursive: true, mode: 0o700 });
  // From a run for this site that was killed: exactly the name given below. A copy
  // that still arrives was written to today.
  const partials = new RegExp(`^\\.${site}-\\d+-\\d+\\.partial$`);
  for (const name of await readdir(folder)) {
    if (!partials.test(name)) continue;
    const found = await lstat(join(folder, name)).catch(() => undefined); // Another run can have removed it.
    if (found?.isFile() && Date.now() - found.mtimeMs > 86_400_000) await rm(join(folder, name), { force: true });
  }

  const partial = join(folder, `.${site}-${process.pid}-${Date.now()}.partial`);
  const file = await open(partial, "wx", 0o600);
  function request(argument: string) {
    const child = spawn(input.ssh ?? "/usr/bin/ssh", ["-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oClearAllForwardings=yes",
      "-oForwardAgent=no", "-oConnectTimeout=15", "-oServerAliveInterval=15", "-oServerAliveCountMax=8", "--", server,
      `sudo -n bash -s -- ${site} ${argument}`], { stdio: ["pipe", "pipe", "pipe"] });
    let said = "";
    child.stderr.on("data", (part: Buffer) => { said = (said + part).slice(-(16 * 1024 ** 2)); });
    child.stdin.on("error", () => {}); // The exit code tells.
    child.stdin.end(SERVER_SCRIPT);
    const exit = new Promise<number | null>((done, fail) => { child.once("error", fail); child.once("close", done); });
    exit.catch(() => {});
    return { child, reply: async () => {
      const code = await exit;
      let answer: Record<string, unknown> = {};
      try { answer = JSON.parse(said.trim().split("\n").at(-1)!); } catch { /* SSH or sudo said it. */ }
      return { code, answer, said };
    } };
  }
  const { child, reply } = request(publicKeyArgument(publicKey));
  try {
    let header: CopyHeader | undefined, bytes = 0, end = Buffer.alloc(0);
    let incomplete: unknown;
    try {
      for await (const part of wholeCopy(child.stdout, value => { header = value; })) { await file.writeFile(part); bytes += part.length; end = Buffer.from(part.subarray(-32)); }
    } catch (error) { incomplete = error; child.kill(); child.stdout.resume(); }
    const { code, answer, said } = await reply();
    if (typeof answer.error === "string") throw new Refused(answer.error, answer);
    // A system code such as ENOSPC is about this disk, not the copy.
    if (/^E[A-Z0-9]+$/.test((incomplete as NodeJS.ErrnoException | undefined)?.code ?? "")) throw incomplete;
    check(!incomplete && code === 0 && answer.status === "copied" && header, "copy_incomplete", { server: said.trim().slice(-500) });
    check(header.site === site && header.recipient === recipientOf(publicKey), "copy_not_the_one_asked_for");
    // The digest is the end of the stream. The server told both on the other channel.
    check(answer.sha256 === end.toString("hex") && answer.bytes === bytes && answer.createdAt === header.createdAt, "copy_not_what_the_server_sent");
    await file.sync();
    const name = `${site}-${header.createdAt.replace(/\.\d+Z$/, "Z").replaceAll(":", "-")}.copy`;
    // Only a whole copy gets this name, and an existing file is never replaced.
    const copy = join(folder, name);
    await link(partial, copy);
    const directory = await open(folder, constants.O_RDONLY | constants.O_DIRECTORY);
    try { await directory.sync(); } finally { await directory.close(); }
    // A legacy site has no receipt field. Never send a command it cannot handle.
    if (answer.receipt !== undefined) {
      const sha256 = end.toString("hex");
      check(answer.receipt === "sha256" && Array.isArray(answer.notComplete) && !answer.notComplete.length,
        "copy_receipt_unconfirmed", { copy });
      // The final name must still refer to the file we wrote and synced.
      const written = await file.stat(), saved = await lstat(copy);
      check(saved.dev === written.dev && saved.ino === written.ino && saved.size === bytes, "copy_save_changed", { copy });
      const confirmation = request("saved-" + sha256);
      confirmation.child.stdout.resume();
      const result = await confirmation.reply().catch(() => undefined);
      check(result?.code === 0 && result.answer?.status === "confirmed" && result.answer.sha256 === sha256,
        "copy_receipt_unconfirmed", { copy });
    }
    return { ...answer, status: "copied", copy, bytes };
  } finally {
    child.kill();
    await file.close();
    await rm(partial, { force: true });
  }
}

type OpenInput = { copy: string; privateKeyFile: string; folder: string };

/** Keep even a damaged database after extraction. It can be all there is of the community. */
export async function openCopy(input: OpenInput) {
  return withOpenedCopy(input, "open", ({ opened }) => opened);
}

/** Only the caller that created the folder may remove it. A return keeps the
 * same private folder through the report, transport and final cleanup. */
export async function withOpenedCopy<T>(
  input: OpenInput, mode: "open" | "return",
  use: (copy: Awaited<ReturnType<typeof readOpenedCopy>>) => T | Promise<T>,
) {
  const requested = resolve(input.folder);
  const folder = join(await realpath(dirname(requested)), basename(requested));
  try {
    await mkdir(folder, { mode: 0o700 });
  } catch (error) {
    if (mode === "return" && (error as NodeJS.ErrnoException).code === "EEXIST") throw new Refused("return_work_folder_exists");
    throw error;
  }
  const remove = () => rmSync(folder, { recursive: true, force: true });
  const stopped = () => { remove(); process.exit(1); };
  for (const signal of SIGNALS) process.once(signal, stopped);
  let keep = false;
  try {
    const extracted = await extractCopy(input, folder);
    keep = mode === "open";
    if (keep) for (const signal of SIGNALS) process.off(signal, stopped);
    return await use(await readOpenedCopy(extracted));
  } finally {
    if (!keep) {
      for (const signal of SIGNALS) process.off(signal, stopped);
      remove();
    }
  }
}

async function extractCopy(input: OpenInput, folder: string) {
  const key = await readFile(input.privateKeyFile);
  const damaged: string[] = [], pageRecords: string[] = [];
  let pinnedPage = false;
  let files = 0, databases = 0, header: CopyHeader | undefined;
  let receipt: CopyReceipt | undefined;
  try {
    const entries = copyFiles(input.copy, key, value => { header = value; }, value => { receipt = value; });
    for await (const { path, content, size } of entries) {
      check(path.split("/").every(part => part && part !== "." && part !== ".." && !part.includes("\0")), "copy_path_invalid");
      const target = join(folder, path);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      const file = await open(target, "wx", 0o600);
      const backend: Buffer[] | undefined = path === "state/service/service-secrets/backend.json" && size <= 16 * 1024 ** 2 ? [] : undefined;
      try {
        for await (const part of content) { await file.writeFile(part); backend?.push(part); }
        await file.sync();
      } finally { await file.close(); }
      if (backend) {
        try { pinnedPage = JSON.parse(Buffer.concat(backend).toString("utf8"))?.bindingPolicy?.body?.ensMirrorAdmissionSha256 !== undefined; }
        catch { /* Installation damage is reported separately. */ }
      }
      files++;
      if (path.endsWith("/backend.json") || path.endsWith("admission.json") ||
        path === "keys/issuer/issuer-public.json" || path === "state/wizard/ens-mirror/web2-ens-mirror-original.json")
        pageRecords.push(path);
      if (!/\.(sqlite3?|db)$/.test(path)) continue;
      if (!databaseWhole(target)) damaged.push(path);
      databases++;
    }
    check(receipt, "copy_incomplete");
    const about = { site: header!.site, createdAt: header!.createdAt, folder, files, databases };
    return { about, damaged, pinnedPage, pageRecords, receipt };
  } finally {
    key.fill(0);
  }
}

async function readOpenedCopy({ about, damaged, pinnedPage, pageRecords, receipt }: Awaited<ReturnType<typeof extractCopy>>) {
  const { folder } = about;
  const report = await readFile(join(folder, REPORT), "utf8").catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return "{}"; throw error; });
  const { notComplete, leftOut, carriedVideoHolds, carriedSongHolds, liveOrdersWithoutLinkEvidence } = JSON.parse(report) as {
    notComplete?: unknown; leftOut?: unknown; carriedVideoHolds?: number; carriedSongHolds?: number;
    liveOrdersWithoutLinkEvidence?: number;
  };
  const result = { ...about, notComplete, leftOut,
    ...(liveOrdersWithoutLinkEvidence === undefined ? {} : { liveOrdersWithoutLinkEvidence }),
    ...(carriedVideoHolds === undefined ? {} : { carriedVideoHolds }),
    ...(carriedSongHolds === undefined ? {} : { carriedSongHolds }) };
  check(!damaged.length, "copy_database_damaged", { ...result, damaged });
  // Without it nobody can tell whether media is missing. The folder stays.
  check(Array.isArray(notComplete) && Array.isArray(leftOut), "copy_report_missing", about);
  // A clean report can predate page checks. Load service readers only if
  // the copied backend names a page. Recheck the actual extracted records.
  if (pinnedPage) {
    const { openedPageProblems } = await import("../deploy/linux/community-return-names.ts");
    for (const row of await openedPageProblems(folder, pageRecords))
      if (!notComplete.some(other => other?.object === row.object)) notComplete.push(row);
  }
  return { opened: { status: "opened", ...result }, receipt };
}

/** The copy is usable and stays, but something was already missing on the server. */
const NOT_COMPLETE = 3;

type Run = (o: Record<string, string>, ssh?: string) => Promise<Record<string, unknown>>;
const COMMANDS: Record<string, [options: string[], run: Run]> = {
  key: [["name"], o => createKey(resolve(o.name!))],
  pull: [["server", "site", "public-key", "to"], (o, ssh) => pull({ server: o.server!, site: o.site!, publicKeyFile: o["public-key"]!, folder: o.to!, ...(ssh ? { ssh } : {}) })],
  open: [["copy", "private-key", "to"], o => openCopy({ copy: o.copy!, privateKeyFile: o["private-key"]!, folder: o.to! })],
};

/** Runs one command and answers its exit code: 0 is only for one that lacks nothing. */
export async function runCopyCommand([name = "", ...args]: string[], ssh?: string): Promise<number> {
  try {
    check(Object.hasOwn(COMMANDS, name), "copy_arguments_invalid");
    const [options, run] = COMMANDS[name]!;
    let values: Record<string, unknown>;
    try { ({ values } = parseArgs({ args, options: Object.fromEntries(options.map(option => [option, { type: "string" as const }])) })); }
    catch { throw new Refused("copy_arguments_invalid"); }
    check(options.every(option => values[option]), "copy_arguments_invalid", { needed: options.map(option => "--" + option) });
    const result = await run(values as Record<string, string>, ssh);
    console.log(JSON.stringify(result));
    if (name === "key" || Array.isArray(result.notComplete) && !result.notComplete.length) return 0;
    console.error(JSON.stringify({ error: "copy_not_complete", notComplete: result.notComplete, ...(result.all ? { all: result.all } : {}) }));
    return NOT_COMPLETE;
  } catch (error) {
    const { message, code } = error as NodeJS.ErrnoException;
    console.error(JSON.stringify({ error: /^[a-z][a-z0-9_]{2,96}$/.test(message) ? message : "copy_failed",
      ...(code ? { code } : {}), ...(error instanceof Refused ? error.detail : {}) }));
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await runCopyCommand(process.argv.slice(2));
