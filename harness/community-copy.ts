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
import { constants } from "node:fs";
import { link, mkdir, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { copyFiles, publicKeyArgument, readPublicKey, recipientOf, SITE, wholeCopy, type CopyHeader } from "../deploy/linux/community-copy-format.ts";

class Refused extends Error {
  readonly detail: Record<string, unknown>;
  constructor(code: string, detail: Record<string, unknown> = {}) { super(code); this.detail = detail; }
}
function check(ok: unknown, code: string, detail?: Record<string, unknown>): asserts ok { if (!ok) throw new Refused(code, detail); }

/** Root finds the installation from its unit, takes the lock of setup and upgrades,
 * and hands over to the service account. Only root can read the setup records.
 * They go in as one archive, without the downloads and the owner's setup link. */
export const SERVER_SCRIPT = `set -euo pipefail
site=$1 key=$2 unit=/etc/systemd/system/pirate-web2-$1.service setup=/var/lib/pirate-web2-setup/$1
stop() { printf '{"error":"%s"}\\n' "$1" >&2; exit 1; }
[ "$(id -u)" = 0 ] || stop run_as_root
[ -f "$unit" ] && [ -f "$setup/lock" ] || stop site_not_found
exec 9<"$setup/lock"
flock -n 9 || stop setup_or_upgrade_running
service=$(sed -n 's|^ExecStart=.*/web2-service-boot\\.ts \\(/[^ ]*\\)$|\\1|p' "$unit")
user=$(sed -n 's/^User=//p' "$unit")
[ -n "$service" ] && [ -n "$user" ] || stop installed_unit_unknown
as_service() { setpriv --reuid "$user" --regid "$(id -g "$user")" --clear-groups env -i HOME=/ PATH=/usr/bin:/bin "$@"; }
cd /
release=$(as_service /usr/bin/python3 -I -c 'import json, sys; print(json.load(open(sys.argv[1]))["release"]["body"]["root"])' "$service" </dev/null) || stop site_configuration_unreadable
program=$release/source/deploy/linux/web2-community-copy-cli.ts
as_service test -f "$program" || stop version_cannot_copy
tar -C "$setup" --exclude=./inbox --exclude=./attended --exclude=./upgrades --exclude=./lock -cf - . |
  as_service nice -n 10 "$release/toolchain/node" --import "$release/toolchain/node_modules/tsx/dist/loader.mjs" "$program" \\
    "$site" "$service" "/var/lib/pirate-web2-keys/$site" "$key"
`;

export async function createKey(file: string) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 3072 });
  await writeFile(file, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600, flag: "wx" });
  await writeFile(file + ".pub", publicKey.export({ format: "pem", type: "spki" }), { mode: 0o644, flag: "wx" });
  return { status: "key_created", privateKey: file, publicKey: file + ".pub",
    next: "Move the private key away from this machine and keep it twice. Without it every copy is worthless." };
}

const PARTIAL = /^\..+\.partial$/;

export async function pull(input: { server: string; site: string; publicKeyFile: string; folder: string; ssh?: string }): Promise<Record<string, unknown>> {
  const { server, site } = input, folder = resolve(input.folder);
  check(SITE.test(site) && /^[A-Za-z0-9._@:-]+$/.test(server) && !server.startsWith("-"), "copy_arguments_invalid");
  const publicKey = readPublicKey(await readFile(input.publicKeyFile));
  await mkdir(folder, { recursive: true, mode: 0o700 });
  // From a run that was killed. A copy that still arrives was written to today.
  for (const name of await readdir(folder)) if (PARTIAL.test(name) &&
    Date.now() - (await stat(join(folder, name))).mtimeMs > 86_400_000) await rm(join(folder, name), { force: true });

  const partial = join(folder, `.${site}-${process.pid}-${Date.now()}.partial`);
  const file = await open(partial, "wx", 0o600);
  const child = spawn(input.ssh ?? "/usr/bin/ssh", ["-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oClearAllForwardings=yes",
    "-oForwardAgent=no", "-oConnectTimeout=15", "-oServerAliveInterval=15", "-oServerAliveCountMax=8", "--", server,
    `sudo -n bash -s -- ${site} ${publicKeyArgument(publicKey)}`], { stdio: ["pipe", "pipe", "pipe"] });
  try {
    let said = "", header: CopyHeader | undefined, bytes = 0;
    child.stderr.on("data", (part: Buffer) => { said = (said + part).slice(-(1024 ** 2)); });
    child.stdin.on("error", () => {}); // The exit code tells.
    child.stdin.end(SERVER_SCRIPT);
    const exit = new Promise<number | null>((done, fail) => { child.once("error", fail); child.once("close", done); });
    exit.catch(() => {});
    let incomplete: unknown;
    try {
      for await (const part of wholeCopy(child.stdout, value => { header = value; })) { await file.writeFile(part); bytes += part.length; }
    } catch (error) { incomplete = error; child.kill(); child.stdout.resume(); }
    const code = await exit;
    let answer: Record<string, unknown> = {};
    try { answer = JSON.parse(said.trim().split("\n").at(-1)!) as Record<string, unknown>; } catch { /* SSH or sudo said it. */ }
    if (typeof answer.error === "string") throw new Refused(answer.error, answer);
    // A system code such as ENOSPC is about this disk, not the copy.
    if (/^E[A-Z0-9]+$/.test((incomplete as NodeJS.ErrnoException | undefined)?.code ?? "")) throw incomplete;
    check(!incomplete && code === 0 && answer.status === "copied" && header, "copy_incomplete", { server: said.trim().slice(-500) });
    check(header.site === site && header.recipient === recipientOf(publicKey), "copy_not_the_one_asked_for");
    await file.sync();
    const name = `${site}-${header.createdAt.replace(/\.\d+Z$/, "Z").replaceAll(":", "-")}.copy`;
    // Only a whole copy gets this name, and an existing file is never replaced.
    await link(partial, join(folder, name));
    const directory = await open(folder, constants.O_RDONLY | constants.O_DIRECTORY);
    try { await directory.sync(); } finally { await directory.close(); }
    return { ...answer, status: "copied", copy: join(folder, name), bytes };
  } finally {
    child.kill();
    await file.close();
    await rm(partial, { force: true });
  }
}

/** Decrypts a copy into a new folder and checks each database in it. */
export async function openCopy(input: { copy: string; privateKeyFile: string; folder: string }) {
  const folder = resolve(input.folder), key = await readFile(input.privateKeyFile);
  await mkdir(folder, { mode: 0o700 });
  let files = 0, databases = 0;
  for await (const { path, content } of copyFiles(input.copy, key)) {
    check(path.split("/").every(part => part && part !== "." && part !== ".." && !part.includes("\0")), "copy_path_invalid");
    const target = join(folder, path);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    const file = await open(target, "wx", 0o600);
    try { for await (const part of content) await file.writeFile(part); await file.sync(); } finally { await file.close(); }
    files++;
    if (!/\.(sqlite3?|db)$/.test(path)) continue;
    const db = new DatabaseSync(target, { readOnly: true });
    try { check((db.prepare("PRAGMA integrity_check(1)").get() as { integrity_check?: string }).integrity_check === "ok", "copy_database_damaged", { path }); }
    finally { db.close(); }
    databases++;
  }
  return { status: "opened", folder, files, databases };
}

const COMMANDS: Record<string, [options: string[], run: (o: Record<string, string>) => Promise<unknown>]> = {
  key: [["name"], o => createKey(resolve(o.name!))],
  pull: [["server", "site", "public-key", "to"], o => pull({ server: o.server!, site: o.site!, publicKeyFile: o["public-key"]!, folder: o.to! })],
  open: [["copy", "private-key", "to"], o => openCopy({ copy: o.copy!, privateKeyFile: o["private-key"]!, folder: o.to! })],
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [name = "", ...args] = process.argv.slice(2);
    check(Object.hasOwn(COMMANDS, name), "copy_arguments_invalid");
    const [options, run] = COMMANDS[name]!;
    let values: Record<string, unknown>;
    try { ({ values } = parseArgs({ args, options: Object.fromEntries(options.map(option => [option, { type: "string" as const }])) })); }
    catch { throw new Refused("copy_arguments_invalid"); }
    check(options.every(option => values[option]), "copy_arguments_invalid", { needed: options.map(option => "--" + option) });
    console.log(JSON.stringify(await run(values as Record<string, string>)));
  } catch (error) {
    const { message, code } = error as NodeJS.ErrnoException;
    console.error(JSON.stringify({ error: /^[a-z][a-z0-9_]{2,96}$/.test(message) ? message : "copy_failed",
      ...(code ? { code } : {}), ...(error instanceof Refused ? error.detail : {}) }));
    process.exitCode = 1;
  }
}
