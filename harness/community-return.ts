#!/usr/bin/env node
/** Sends an opened copy of a community to a fresh server, for setup to bring back.
 * The private key stays on this machine.
 *
 *   community-return.ts --copy FILE --private-key FILE --work NEW_FOLDER --server ADMIN@HOST --site SITE
 *
 * See docs/self-hosting/community-return.md. */
import { spawn, type ChildProcess } from "node:child_process";
import { rmSync } from "node:fs";
import { lstat, open, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { SITE } from "../deploy/linux/community-copy-format.ts";
import { copiedRelease } from "../deploy/linux/community-return-files.ts";
import { check, openCopy, Refused, SIGNALS } from "./community-copy.ts";

/** Root takes the files into a folder that only root can enter. It gets its name
 * when everything arrived, so setup never finds half of a copy. */
export const RECEIVE_SCRIPT = String.raw`set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077
cd /
stop() { printf '{"error":"%s"}\n' "$1" >&2; exit 1; }
site=$1 digest=$2 bytes=$3 files=$4 created_at=""
if [ "$#" -ge 5 ]; then created_at=$5; fi
[[ $site =~ ^[a-z0-9][a-z0-9-]{0,99}$ && $digest =~ ^[a-f0-9]{64}$ && $bytes =~ ^[0-9]{1,15}$ && $files =~ ^[0-9]{1,9}$ ]] || stop return_arguments_invalid
[[ -z "$created_at" || $created_at =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z$ ]] || stop return_arguments_invalid
[ "$(id -u)" = 0 ] || stop run_as_root
[ ! -e "/etc/systemd/system/pirate-web2-$site.service" ] || stop return_server_in_use
base=/var/lib/pirate-web2-return
[ -e "$base" ] || install -d -m 755 "$base"
[ ! -L "$base" ] && [ -d "$base" ] && [ "$(stat -c %u -- "$base")" = 0 ] || stop return_folder_unsafe
target=$base/$site
[ ! -e "$target" ] && [ ! -L "$target" ] || stop return_already_sent
# Setup copies these files once more before it removes them.
[ "$(df --output=avail -B1 -- "$base" | tail -n 1)" -gt "$((bytes * 2 + 1073741824))" ] || stop return_space_short
part=$(mktemp -d "$base/.$site-XXXXXX")
trap 'rm -rf -- "$part"' EXIT
tar --extract --no-same-owner --no-same-permissions --directory "$part" --file -
[ "$(find "$part" -type f | wc -l)" = "$files" ] && [ -z "$(find "$part" ! -type f ! -type d -print -quit)" ] || stop return_incomplete
# Setup compares it with the choices file, which can be of an earlier return.
printf '%s\n' "$digest" > "$part/copy-sha256"
if [ -n "$created_at" ]; then printf '%s\n' "$created_at" > "$part/copy-created-at"; fi
find "$part" -type d -exec chmod 700 {} +
find "$part" -type f -exec chmod 600 {} +
sync -f "$part"
mv -T -- "$part" "$target"
sync -f "$base"
trap - EXIT
printf '{"status":"received","directory":"%s","copySha256":"%s"}\n' "$target" "$digest"
`;

/** The digest at the end of a copy. Opening the copy proved it. */
async function digestOf(copy: string) {
  const file = await open(copy, "r");
  try {
    const { size } = await file.stat(), end = Buffer.alloc(32);
    check(size > 32 && (await file.read(end, 0, 32, size - 32)).bytesRead === 32, "copy_incomplete");
    return { digest: end.toString("hex"), size };
  } finally { await file.close(); }
}

export async function sendReturn(input: { copy: string; privateKeyFile: string; work: string; server: string; site: string; ssh?: string }) {
  const { server, site } = input, work = resolve(input.work);
  check(SITE.test(site) && /^[A-Za-z0-9._@:-]+$/.test(server) && !server.startsWith("-"), "return_arguments_invalid");
  // It is removed at the end, so it must not hold anything of yours.
  check(!(await lstat(work).catch(() => undefined)), "return_work_folder_exists");
  const stopped = () => { rmSync(work, { recursive: true, force: true }); process.exit(1); };
  for (const signal of SIGNALS) process.once(signal, stopped);
  try {
    const opened = await openCopy({ copy: input.copy, privateKeyFile: input.privateKeyFile, folder: work });
    check(opened.site === site, "return_other_site", { site: opened.site });
    const { digest, size } = await digestOf(input.copy), release = await copiedRelease(work);
    const tar = spawn("tar", ["--create", "--file", "-", "--directory", work, "."], { stdio: ["ignore", "pipe", "inherit"] });
    // The script goes in the command, because the files are the standard input.
    const command = `sudo -n bash -c "$(printf %s ${Buffer.from(RECEIVE_SCRIPT).toString("base64")} | base64 -d)" -- ${site} ${digest} ${size} ${opened.files} ${opened.createdAt}`;
    const child = spawn(input.ssh ?? "/usr/bin/ssh", ["-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oClearAllForwardings=yes",
      "-oForwardAgent=no", "-oConnectTimeout=15", "-oServerAliveInterval=15", "-oServerAliveCountMax=8", "--", server, command],
    { stdio: ["pipe", "pipe", "pipe"] });
    child.stdin.on("error", () => {}); // The exit code tells.
    tar.stdout.pipe(child.stdin);
    child.once("close", () => { tar.kill(); }); // A refusal leaves tar with nobody to read it.
    let out = "", said = "";
    child.stdout.on("data", (part: Buffer) => { out += part; });
    child.stderr.on("data", (part: Buffer) => { said = (said + part).slice(-65536); });
    const end = (process: ChildProcess) => new Promise<number | null>((done, fail) => { process.once("error", fail); process.once("close", done); });
    const [sent, code] = await Promise.all([end(tar), end(child)]);
    let refusal: { error?: unknown } = {}, answer: Record<string, unknown> = {};
    try { refusal = JSON.parse(said.trim().split("\n").at(-1)!) as typeof refusal; } catch { /* SSH or sudo said it. */ }
    if (typeof refusal.error === "string") throw new Refused(refusal.error);
    try { answer = JSON.parse(out) as Record<string, unknown>; } catch { /* It did not finish. */ }
    check(sent === 0 && code === 0 && answer.status === "received" && answer.copySha256 === digest, "return_incomplete",
      { server: said.trim().slice(-500) });
    return { status: "sent", site, createdAt: opened.createdAt, release, notComplete: opened.notComplete, leftOut: opened.leftOut,
      returning: { directory: answer.directory, copySha256: digest },
      next: "Add `returning` to the choices file of setup, with the same choices as before and the release of the commit in `release`, and run setup at a terminal. It takes the Handshake and .eth names from the copy, with their keys." };
  } finally {
    for (const signal of SIGNALS) process.off(signal, stopped);
    await rm(work, { recursive: true, force: true }); // It holds every key in the clear.
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const names = ["copy", "private-key", "work", "server", "site"];
    let values: Record<string, unknown>;
    try { ({ values } = parseArgs({ options: Object.fromEntries(names.map((name) => [name, { type: "string" as const }])) })); }
    catch { throw new Refused("return_arguments_invalid"); }
    check(names.every((name) => values[name]), "return_arguments_invalid", { needed: names.map((name) => "--" + name) });
    const given = values as Record<string, string>;
    console.log(JSON.stringify(await sendReturn({ copy: given.copy!, privateKeyFile: given["private-key"]!, work: given.work!,
      server: given.server!, site: given.site! })));
  } catch (error) {
    const { message, code } = error as NodeJS.ErrnoException;
    console.error(JSON.stringify({ error: /^[a-z][a-z0-9_]{2,96}$/.test(message) ? message : "return_failed",
      ...(code ? { code } : {}), ...(error instanceof Refused ? error.detail : {}) }));
    process.exitCode = 1;
  }
}
