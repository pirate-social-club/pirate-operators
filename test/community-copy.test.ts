import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, chown, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { basename, join } from "node:path";
import { test } from "node:test";
import { Miniflare } from "miniflare";
import { copyWriter, readPublicKey } from "../deploy/linux/community-copy-format.ts";
import { clearCopyWork, writeCommunityCopy } from "../deploy/linux/community-copy.ts";
import { signRecord } from "../deploy/linux/installed-records.ts";
import { createKey, openCopy, pull } from "../harness/community-copy.ts";

const SITE = "community-example";
const root = join(import.meta.dirname, "..");
/** Every one of these holds a marker, and none may be in a copy. */
const NEVER = {
  "state/wizard/telegram-bot/bot-token.secret": "token",
  "state/wizard/telegram-bot/webhook-secret-g1.secret": "token",
  // Left by a power cut between the write and the rename.
  "state/wizard/telegram-bot/.bot-token-g2.secret.4711.0a1b2c.tmp": "token",
  "state/wizard/ens-mirror/filebase-ipns.token": "token",
  "state/inputs/swarm-auth.txt": "token",
  // The policy names this one as a token, so its ordinary name does not help it.
  "state/inputs/drawing.hex": "token",
  "state/inputs/live-writer-token.txt": "unknown",
  "state/wizard/new-provider.json": "unknown",
  "state/plans/web2-new-record.json": "unknown",
  "keys/roles/new-provider.bin": "unknown",
  "keys/new-folder/note": "unknown",
  "setup/public/new-record.json": "unknown",
  // Only like the folder that setup unpacks its tools into.
  "setup/tools-note.json": "unknown",
  "setup/tools-k3_x9ab2-old/record.json": "unknown",
  "setup/tmp-note.json": "unknown",
};
const NEVER_FOLDERS = {
  "state/wizard/community-media-vault": "token",
  "state/wizard/community-speech-vault": "token",
  "state/maintenance/backups": "older database",
  "setup/attended": "work of setup, with the owner's link",
  "setup/tools-k3_x9ab2": "downloaded release",
};
const KEPT = {
  "state/installation-owner.json": "{}",
  "state/inputs/publisher.hex": "publisher-key",
  "state/wizard/telegram-bot/state.json": "{}",
  "state/plans/web2-original.json": "{\"original\":true}",
  "keys/issuer/issuer-ed25519.pkcs8.der": "issuer-key",
  "keys/gen-2-0123456789abcdef-1798067670/owner-approval.json": "{}",
  "keys/custom/signing.key": "a key at a path that only the policy names",
  "setup/public/identities.json": "{}",
};
const MARKER = "must-not-be-in-a-copy";

async function put(folder: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(folder, path, ".."), { recursive: true, mode: 0o700 });
    await writeFile(join(folder, path), text, { mode: 0o600 });
  }
}

/** The database and object store of a community, in the runtime that it uses. */
const site = (state: string) => new Miniflare({
  modules: true, compatibilityDate: "2026-07-30",
  d1Databases: { DB: "community" }, d1Persist: join(state, "data/db"),
  r2Buckets: { MEDIA: "media" }, r2Persist: join(state, "data/objects"),
  script: `
    const hex = bytes => [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, "0")).join("");
    const sha = async bytes => hex(await crypto.subtle.digest("SHA-256", bytes));
    export default { async fetch(request, env) {
      const url = new URL(request.url), n = Number(url.searchParams.get("n"));
      if (url.pathname === "/begin") {
        await env.DB.batch(["CREATE TABLE credits(id INTEGER PRIMARY KEY AUTOINCREMENT, filler BLOB)",
          "CREATE TABLE media(key TEXT PRIMARY KEY, sha TEXT)",
          "CREATE TABLE debits(id INTEGER PRIMARY KEY AUTOINCREMENT, credit INTEGER)"].map(sql => env.DB.prepare(sql)));
        for (let i = 0; i < 16; i++) await env.DB.batch([
          env.DB.prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<500) INSERT INTO credits(filler) SELECT randomblob(4096) FROM n"),
          env.DB.prepare("INSERT INTO debits(credit) SELECT id FROM credits WHERE id NOT IN (SELECT credit FROM debits)")]);
        await env.DB.batch(["CREATE TABLE community_sessions(session_hash TEXT PRIMARY KEY, csrf_token TEXT)",
          "CREATE TABLE login_challenges(challenge_id TEXT PRIMARY KEY, message TEXT)",
          "INSERT INTO community_sessions VALUES('one','${MARKER}')", "INSERT INTO login_challenges VALUES('one','${MARKER}')"].map(sql => env.DB.prepare(sql)));
        if (url.searchParams.has("empty")) return new Response("done");
        const upload = await env.MEDIA.createMultipartUpload("large"), part = new Uint8Array(5 * 1024 ** 2).fill(7);
        await upload.complete([await upload.uploadPart(1, part), await upload.uploadPart(2, new Uint8Array(1000).fill(8))]);
      }
      if (url.pathname === "/write") await env.DB.batch([
        env.DB.prepare("INSERT INTO credits(filler) VALUES(randomblob(4096))"),
        env.DB.prepare("INSERT INTO debits(credit) SELECT max(id) FROM credits")]);
      if (url.pathname === "/media") {
        // As the site does: a row always has its object, first written and last removed.
        const bytes = crypto.getRandomValues(new Uint8Array(20000)), hash = await sha(bytes);
        await env.MEDIA.put("song-" + n, bytes, { customMetadata: { sha: hash } });
        await env.DB.prepare("INSERT INTO media VALUES(?,?)").bind("song-" + n, hash).run();
        await env.DB.prepare("DELETE FROM media WHERE key=?").bind("song-" + (n - 20)).run();
        await env.MEDIA.delete("song-" + (n - 20));
      }
      if (url.pathname === "/check") {
        const objects = [];
        for (const { key } of (await env.MEDIA.list()).objects) {
          const found = await env.MEDIA.get(key), bytes = await found.arrayBuffer();
          objects.push({ key, sha: found.customMetadata?.sha, size: bytes.byteLength, right: key === "large" || await sha(bytes) === found.customMetadata.sha });
        }
        const { results: media } = await env.DB.prepare("SELECT key, sha FROM media").all();
        return Response.json({ objects, media, ...await env.DB.prepare(
          "SELECT (SELECT count(*) FROM credits) AS credits, (SELECT max(id) FROM credits) AS last, (SELECT count(*) FROM debits) AS debits, " +
          "(SELECT count(*) FROM debits JOIN credits ON credits.id=debits.credit) AS pairs, " +
          "(SELECT count(*) FROM community_sessions)+(SELECT count(*) FROM login_challenges) AS signedIn").first() });
      }
      return new Response("done");
    } }`,
});

async function call(running: Miniflare, path: string) {
  const answer = await running.dispatchFetch("http://site" + path);
  const text = await answer.text();
  assert.equal(answer.status, 200, text);
  return text;
}

test("a copy of a community that never stops writing is whole, private and opens again", { timeout: 300_000 }, async t => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "community-copy-")));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const state = join(folder, "state"), copies = join(folder, "copies");
  const marked = [...Object.keys(NEVER), ...Object.keys(NEVER_FOLDERS).map(name => name + "/file")];
  await put(folder, { ...KEPT, ...Object.fromEntries(marked.map(name => [name, MARKER])) });
  const { privateKey, publicKey } = await createKey(join(folder, "copy-key"));

  // As SSH, it gets the remote command last: sudo -n bash -s -- SITE KEY
  const ssh = async (name: string, line: string) => {
    const file = join(folder, name);
    await writeFile(file, `#!/bin/bash
cat >/dev/null
set -- \${@: -1}
site=$6 key=$7
copy() { "${process.execPath}" "${root}/test/fixtures/community-copy-server.ts" "${folder}" "$site" "$key" "$@"; }
${line}
`, { mode: 0o700 });
    return file;
  };
  const run = (program: string) => pull({ server: "admin@server.example", site: SITE, publicKeyFile: publicKey, folder: copies, ssh: program });

  const live = site(state);
  t.after(() => live.dispose());
  await call(live, "/begin");
  let writing = true, written = 0, media = 0;
  const writers = [0, 1, 2].map(async () => { while (writing) { await call(live, "/write"); written++; } });
  for (let i = 0; i < 3; i++) writers.push((async () => { while (writing) await call(live, `/media?n=${media++}`); })());
  while (written < 20 || media < 60) await new Promise(done => setTimeout(done, 20));
  const before = written;
  const done = await run(await ssh("ssh-good", "copy")) as { copy: string; objects: number; notComplete: unknown[]; leftOut: { path: string; reason: string }[] };
  assert.deepEqual(done.notComplete, [], "what the site removes meanwhile is not missing");
  const during = written - before;
  writing = false;
  await Promise.all(writers);
  assert(during > 0, "the site must have written during the copy");
  t.diagnostic(`${during} transactions and ${media} media writes; ${done.objects} objects copied`);

  assert.match(done.copy, new RegExp(`/copies/${SITE}-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}Z\\.copy$`));
  assert.deepEqual(await readdir(copies), [done.copy.slice(copies.length + 1)]);
  assert.equal((await stat(done.copy)).mode & 0o777, 0o600);
  const leftovers = async () => (await readdir(state)).filter(name => name.startsWith("copy-work"));
  assert.deepEqual(await leftovers(), [], "nothing stays on the server");

  const opened = join(folder, "opened");
  const about = await openCopy({ copy: done.copy, privateKeyFile: privateKey, folder: opened });
  assert.equal(about.site, SITE);
  assert.equal(`${SITE}-${about.createdAt.slice(0, 19).replaceAll(":", "-")}Z.copy`, basename(done.copy));
  for (const [path, text] of Object.entries(KEPT)) assert.equal(await readFile(join(opened, path), "utf8"), text);
  assert.equal(await readFile(join(opened, "setup/steps.json"), "utf8"), "{\"choices\":1}");
  // Neither a token, nor an unknown file, nor a session is in it, under any name,
  // and the result lists each file with its reason.
  const search = spawnSync("grep", ["-rlaF", MARKER, opened], { encoding: "utf8" });
  assert.equal(search.status, 1, search.stdout + search.stderr);
  assert.deepEqual(Object.fromEntries(done.leftOut.map(row => [row.path, row.reason])), { ...NEVER, ...NEVER_FOLDERS });

  // The runtime starts on the copy. Every transaction in it is whole, none that
  // was finished before the copy is missing, and each object has its own bytes.
  const returned = site(join(opened, "state"));
  t.after(() => returned.dispose());
  const found = JSON.parse(await call(returned, "/check")) as
    { objects: { key: string; sha?: string; size: number; right: boolean }[]; media: { key: string; sha: string }[]; credits: number; last: number; debits: number; pairs: number; signedIn: number };
  assert.equal(found.signedIn, 0);
  assert.equal(found.credits, found.last);
  assert.equal(found.debits, found.credits);
  assert.equal(found.pairs, found.credits);
  assert(found.credits >= 8000 + before && found.credits <= 8000 + written, `${found.credits} rows, ${before} to ${written} written`);
  assert(found.objects.length > 10 && found.objects.every(row => row.right), JSON.stringify(found.objects.filter(row => !row.right)));
  // The database and the media are of one moment: each row still has its object.
  const kept = new Map(found.objects.map(row => [row.key, row.sha]));
  assert(found.media.length > 10);
  assert.deepEqual(found.media.filter(row => kept.get(row.key) !== row.sha), []);
  assert.equal(found.objects.find(row => row.key === "large")!.size, 5 * 1024 ** 2 + 1000);

  // Nothing that failed or is cut off gets a name, and the good copy stays.
  const names = await readdir(copies);
  const failing: [name: string, line: string, code: string][] = [
    // The connection ends early and says nothing, or it breaks after the last byte.
    ["ssh-cut", "copy 2>/dev/null | head -c 3000000", "copy_incomplete"],
    ["ssh-lost", "copy; exit 255", "copy_incomplete"],
    ["ssh-full", "copy 1000000000", "copy_space_insufficient"],
    // What arrived is not what the server says it sent.
    ["ssh-other", `copy 2> >(sed 's/"bytes":/"bytes":1/' >&2)`, "copy_not_what_the_server_sent"],
  ];
  for (const [name, line, code] of failing) {
    await assert.rejects(run(await ssh(name, line)), (error: Error) => error.message === code, name);
    assert.deepEqual(await readdir(copies), names, name);
    assert.deepEqual(await leftovers(), [], name);
  }

  // No copy while an upgrade or a restore is unfinished.
  for (const name of ["state/plans/web2-upgrade-journal.json", "state/plans/web2-restore-journal.json",
    "state/maintenance/maintenance-guard.json", "state/control/active-web2-service.json"]) {
    await put(folder, { [name]: "{\"ownerKind\":\"web2-upgrade-cli\"}" });
    await assert.rejects(run(await ssh("ssh-good", "copy")), /copy_upgrade_unfinished/, name);
    await rm(join(folder, name));
  }

  // The policy names a key that is in none of the folders.
  await rm(join(folder, "keys/custom"), { recursive: true });
  await assert.rejects(run(await ssh("ssh-good", "copy")), /copy_key_outside_folders/);

  // The site's start removes what a killed copy left, and not a copy that runs.
  const running = spawn("bash", ["-c", "sleep 30; :", "community-copy"], { stdio: "ignore" });
  try {
    const mine = `copy-work-${running.pid}`;
    await put(state, { [`${mine}/0`]: "", "copy-work-999999999/0": "" });
    await clearCopyWork(state);
    assert.deepEqual(await leftovers(), [mine]);
  } finally { running.kill(); }

  // One changed bit, a missing end and another key are each noticed.
  const bytes = await readFile(done.copy), bad = join(folder, "bad.copy");
  bytes[bytes.length >> 1]! ^= 1;
  await writeFile(bad, bytes);
  await assert.rejects(openCopy({ copy: bad, privateKeyFile: privateKey, folder: join(folder, "bad-1") }), /copy_changed/);
  bytes[bytes.length >> 1]! ^= 1;
  await writeFile(bad, bytes.subarray(0, bytes.length - 40));
  await assert.rejects(openCopy({ copy: bad, privateKeyFile: privateKey, folder: join(folder, "bad-2") }), /copy_incomplete/);
  const other = await createKey(join(folder, "other-key"));
  await assert.rejects(openCopy({ copy: done.copy, privateKeyFile: other.privateKey, folder: join(folder, "bad-3") }), /copy_made_for_another_key/);
  // Only the digest at the end is wrong, or something follows it.
  const digest = Buffer.from(bytes);
  digest[digest.length - 1]! ^= 1;
  for (const [name, content] of [["bad-4", digest], ["bad-5", Buffer.concat([bytes, Buffer.of(0)])]] as const) {
    await writeFile(bad, content);
    await assert.rejects(openCopy({ copy: bad, privateKeyFile: privateKey, folder: join(folder, name) }), /copy_incomplete/);
  }
  assert.deepEqual((await readdir(folder)).filter(name => /^bad-/.test(name)), [], "no keys stay where opening failed");
});

/** Copies the folders in this process, and opens the copy. */
async function copyAndOpen(folder: string, readSpace: () => Promise<{ device: number; free: number }>) {
  const { privateKey, publicKey } = await createKey(join(folder, "copy-key")), copy = join(folder, "a.copy"), opened = join(folder, "opened");
  const done = await writeCommunityCopy({ site: SITE, publicKey: readPublicKey(await readFile(publicKey)), out: createWriteStream(copy),
    state: join(folder, "state"), keys: join(folder, "keys"), setup: join(folder, "setup"), steps: Buffer.from("{}"),
    policy: { keys: [], tokens: [] }, readSpace });
  await openCopy({ copy, privateKeyFile: privateKey, folder: opened });
  return { opened, done };
}
const roomy = async () => ({ device: 1, free: 2 ** 50 });

/** One row is missing from its index. Only the full check of SQLite sees that. */
async function damagedDatabase(file: string) {
  await mkdir(join(file, ".."), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE jobs(n INTEGER); CREATE INDEX jobs_n ON jobs(n) WHERE n<200");
  db.exec("WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM c WHERE n<300) INSERT INTO jobs SELECT n FROM c");
  db.close();
  const bytes = await readFile(file);
  bytes.write("n<999", bytes.indexOf("n<200"));
  await writeFile(file, bytes);
  const found = new DatabaseSync(file, { readOnly: true });
  try { assert.equal(found.prepare("PRAGMA quick_check(1)").get()!.quick_check, "ok"); } finally { found.close(); }
}

test("a damaged database is named, on the server and when a copy is opened, and opening keeps the rest", async t => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "community-copy-")));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const name = "state/data/jobs/queue.sqlite", file = join(folder, name);
  await put(folder, KEPT);
  await damagedDatabase(file);
  await assert.rejects(copyAndOpen(folder, roomy), (error: Error & { detail?: unknown }) => {
    assert.equal(error.message, "copy_database_damaged");
    assert.deepEqual(error.detail, { path: name });
    return true;
  });
  assert.deepEqual((await readdir(join(folder, "state"))).filter(entry => entry.startsWith("copy-work")), []);

  const { privateKey, publicKey } = await createKey(join(folder, "key")), copy = join(folder, "b.copy"), opened = join(folder, "kept");
  const writer = copyWriter(createWriteStream(copy), SITE, readPublicKey(await readFile(publicKey))), bytes = await readFile(file);
  await writer.file(name, bytes.length, [bytes]);
  await writer.file("keys/after", 3, [Buffer.from("key")]);
  await writer.finish({});
  await assert.rejects(openCopy({ copy, privateKeyFile: privateKey, folder: opened }), (error: Error & { detail?: { damaged?: string[]; folder?: string } }) => {
    assert.equal(error.message, "copy_database_damaged");
    assert.deepEqual([error.detail?.damaged, error.detail?.folder], [[name], opened]);
    return true;
  });
  assert(bytes.equals(await readFile(join(opened, name))));
  assert.equal(await readFile(join(opened, "keys/after"), "utf8"), "key");
});

test("an object whose file is missing or too short on the server is named, and the rest is copied", { timeout: 120_000 }, async t => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "community-copy-")));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await put(folder, KEPT);
  const media = async (state: string) => (await readdir(join(state, "data/objects"), { recursive: true })).filter(path => /\/blobs\/[0-9a-f]+$/.test(path));
  const state = join(folder, "state"), live = site(state);
  t.after(() => live.dispose());
  await call(live, "/begin?empty");
  await call(live, "/media?n=1");
  const [gone, ...others] = await media(state);
  assert(gone && !others.length);
  await call(live, "/media?n=2");
  await rm(join(state, "data/objects", gone));
  const cut = (await media(state)).at(-1)!;
  await call(live, "/media?n=3");
  await call(live, "/media?n=4");
  const empty = (await media(state)).filter(path => path !== cut);
  await truncate(join(state, "data/objects", cut), 100);
  await truncate(join(state, "data/objects", empty[0]!), 0);
  const { opened, done } = await copyAndOpen(folder, roomy);
  const reasons = new Map(done.notComplete.map(row => [row.object, row.reason]));
  assert.equal(reasons.get("song-1"), "its file is missing on the server");
  assert.equal(reasons.get("song-2"), "its file has another length than the index says");
  // One of these two is empty and the other is whole.
  assert.equal(["song-3", "song-4"].filter(name => reasons.get(name) === "its file has another length than the index says").length, 1);
  assert.equal(reasons.size, 3);
  assert.equal(done.objects, 3);
  const kept = (await media(state)).sort();
  assert.equal(kept.length, 3);
  assert.deepEqual((await media(join(opened, "state"))).sort(), kept);
});

for (const upload of [false, true]) test(`a community without media can be copied${upload ? ", also when its first upload comes meanwhile" : ""}`, { timeout: 120_000 }, async t => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "community-copy-")));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await put(folder, KEPT);
  const live = site(join(folder, "state"));
  t.after(() => live.dispose());
  await call(live, "/begin?empty");
  // The free room is asked for after the first look at the folders.
  let uploads = 0;
  const { opened, done } = await copyAndOpen(folder, async () => {
    if (upload && !uploads++) await call(live, "/media?n=1");
    return { device: 1, free: 2 ** 50 };
  });
  const returned = site(join(opened, "state"));
  t.after(() => returned.dispose());
  const found = JSON.parse(await call(returned, "/check")) as { objects: { key: string; right: boolean }[]; credits: number };
  assert.equal(found.credits, 8000);
  assert.deepEqual(done.notComplete, []);
  assert.deepEqual(found.objects.map(row => [row.key, row.right]), upload ? [["song-1", true]] : []);
});

test("a copy of any length opens, also one that ends exactly with a frame", async t => {
  const folder = await mkdtemp(join(tmpdir(), "community-copy-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const { privateKey, publicKey } = await createKey(join(folder, "key"));
  const FRAME = 1024 ** 2, around = 4 + JSON.stringify({ path: "file", size: FRAME }).length + 4 + JSON.stringify({ end: true }).length;
  for (const total of [FRAME - 1, FRAME, FRAME + 1, FRAME + around, 2 * FRAME - 1, 2 * FRAME, 2 * FRAME + 1]) {
    const copy = join(folder, `${total}.copy`), opened = join(folder, String(total)), out = createWriteStream(copy);
    const body = Buffer.alloc(total - around, total % 251), writer = copyWriter(out, SITE, readPublicKey(await readFile(publicKey)));
    await writer.file("file", body.length, [body]);
    await writer.finish({});
    await openCopy({ copy, privateKeyFile: privateKey, folder: opened });
    assert(body.equals(await readFile(join(opened, "file"))), String(total));
  }
});

test("the server's script finds the installation, takes its lock and works as the service account", {
  timeout: 120_000, skip: process.getuid!() !== 0 && "needs root, for a private mount namespace",
}, async t => {
  // The service account cannot enter root's temporary folder. /run is in memory and
  // can have less room than a copy leaves free.
  const folder = await mkdtemp("/var/tmp/community-copy-");
  t.after(() => rm(folder, { recursive: true, force: true }));
  await chmod(folder, 0o755);
  const owner = await stat(root), user = execFileSync("stat", ["-c", "%U", root], { encoding: "utf8" }).trim();
  const state = join(folder, "state"), release = join(folder, "release"), service = join(state, "service/web2-local-installation.json");
  const { privateKey: signer, publicKey: anchor } = generateKeyPairSync("ed25519");
  const spki = anchor.export({ format: "der", type: "spki" }), pkcs8 = signer.export({ format: "der", type: "pkcs8" });
  const trust = { keyId: "sha256:" + createHash("sha256").update(spki).digest("hex"), spki: spki.toString("base64") };
  const signed = (body: unknown) => signRecord(body, trust, pkcs8);
  await put(folder, {
    "state/service/web2-local-installation.json": JSON.stringify({ trust, release: signed({ root: release }) }),
    "state/service/service-secrets/backend.json": JSON.stringify({ bindingPolicy: signed({
      target: { stateRoot: state }, graph: { stateRoots: { database: join(state, "data/db") }, secretBindings: [
        { name: "COMMUNITY_PUBLISHER_PRIVATE_KEY", path: join(state, "inputs/publisher.hex") }] },
      live: { enabled: true, feedKeyFile: join(state, "inputs/feed.key"), nodeAuthTokenFile: join(state, "inputs/writer.txt") } }) }),
    "state/inputs/feed.key": "feed-key", "state/inputs/writer.txt": MARKER,
    "state/inputs/publisher.hex": "publisher-key-marker",
    [`keys/${SITE}/issuer/issuer-ed25519.pkcs8.der`]: "issuer-key-marker",
    [`setup/${SITE}/public/identities.json`]: "{\"hostname\":1}",
    [`setup/${SITE}/steps.json`]: "{\"choices\":1}", [`setup/${SITE}/lock`]: "",
    [`setup/${SITE}/attended/output`]: "owner-link-marker",
    // Left by a setup that was killed. The service account cannot look into it.
    [`setup/${SITE}/tmpk3_x9ab2/caddy`]: "{}",
    [`setup/${SITE}/tools-k3_x9ab2/.pirate-stage-marker.json`]: "{}",
    [`setup/${SITE}/tools-k3_x9ab2/release/source/package.json`]: "{}",
  });
  for (const part of ["state", `keys/${SITE}`]) execFileSync("chown", ["-R", `${owner.uid}:${owner.gid}`, join(folder, part)]);
  execFileSync("chown", ["-R", `${owner.uid}:${owner.gid}`, join(folder, "setup", SITE, "public")]);
  for (const part of ["setup", `setup/${SITE}`]) await chmod(join(folder, part), 0o755);
  await chown(join(folder, "keys"), 0, 0); await chmod(join(folder, "keys"), 0o755);
  await mkdir(join(release, "toolchain/node_modules/tsx"), { recursive: true });
  await symlink(process.execPath, join(release, "toolchain/node"));
  await symlink(join(root, "apps/community-wizard/node_modules/tsx/dist"), join(release, "toolchain/node_modules/tsx/dist"));
  await mkdir(join(release, "source"));
  await mkdir(join(folder, "units"));
  const unit = join(folder, "units", `pirate-web2-${SITE}.service`);
  const unitText = (name: string) => (
    `[Service]\nUser=${name}\nExecStart=${release}/toolchain/node --import x ${release}/source/deploy/linux/web2-service-boot.ts ${service}\n`);
  await writeFile(unit, unitText(user));
  const programs = await mkdtemp(join(tmpdir(), "community-copy-ssh-")), ssh = join(programs, "ssh");
  t.after(() => rm(programs, { recursive: true, force: true }));
  await writeFile(ssh, `#!/bin/bash
export COMMAND="\${@: -1}"
exec unshare --mount bash -ec '
  mount -t tmpfs none /var/lib
  mkdir /var/lib/pirate-web2-setup /var/lib/pirate-web2-keys
  mount --bind ${folder}/setup /var/lib/pirate-web2-setup
  mount --bind ${folder}/keys /var/lib/pirate-web2-keys
  mount --bind ${folder}/units /etc/systemd/system
  mount --bind ${root} ${release}/source
  eval "$COMMAND"'
`, { mode: 0o700 });
  const { privateKey, publicKey } = await createKey(join(folder, "copy-key"));
  const run = (name = SITE) => pull({ server: "server.example", site: name, publicKeyFile: publicKey, folder: join(folder, "copies"), ssh });

  const done = await run() as { copy: string; leftOut: { path: string; reason: string }[] };
  const opened = join(folder, "opened");
  await openCopy({ copy: done.copy, privateKeyFile: privateKey, folder: opened });
  assert.equal(await readFile(join(opened, "keys/issuer/issuer-ed25519.pkcs8.der"), "utf8"), "issuer-key-marker");
  assert.equal(await readFile(join(opened, "state/inputs/publisher.hex"), "utf8"), "publisher-key-marker");
  assert.equal(await readFile(join(opened, "state/inputs/feed.key"), "utf8"), "feed-key");
  assert.equal(await readFile(join(opened, "setup/steps.json"), "utf8"), "{\"choices\":1}");
  assert.equal(await readFile(join(opened, "setup/public/identities.json"), "utf8"), "{\"hostname\":1}");
  assert.deepEqual(Object.fromEntries(done.leftOut.map(row => [row.path, row.reason])), {
    "state/inputs/writer.txt": "token", "setup/attended": "work of setup, with the owner's link", "setup/lock": "made again",
    "setup/tools-k3_x9ab2": "downloaded release", "setup/tmpk3_x9ab2": "work of a setup that was stopped" });
  const unreadable = await stat(join(folder, "setup", SITE, "tmpk3_x9ab2"));
  assert.deepEqual([unreadable.uid, unreadable.mode & 0o777], [0, 0o700]);

  await assert.rejects(run("another-example"), /site_not_found/);
  // Its boot unit ends for good if it meets the lock, so the copy keeps away, and
  // says so before it says that the lock is taken.
  const boot = join(folder, "units", `community-upgrade-${SITE}.service`);
  await writeFile(boot, "");
  await assert.rejects(run(), /upgrade_unfinished/);
  await rm(boot);
  // The program never runs as root, and root reads no file of the service account.
  for (const text of [unitText("root"), unitText(user) + `User=${user}\n`]) {
    await writeFile(unit, text);
    await assert.rejects(run(), /installed_unit_unknown/);
  }
  await writeFile(unit, unitText(user));
  const steps = join(folder, "setup", SITE, "steps.json");
  await chown(steps, owner.uid, owner.gid);
  await assert.rejects(run(), /root_files_unsafe/);
  await chown(steps, 0, 0);
  const lock = join(folder, "setup", SITE, "lock");
  const held = execFileSync("bash", ["-c", `exec 9<"$1"; flock -n 9; (sleep 30) >/dev/null 2>&1 & echo $!`, "-", lock], { encoding: "utf8" }).trim();
  try { await assert.rejects(run(), /setup_or_upgrade_running/); } finally { process.kill(Number(held)); }
});
