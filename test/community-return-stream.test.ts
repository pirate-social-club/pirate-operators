import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, open, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import { test } from "node:test";
import { copyWriter, readPublicKey, REPORT } from "../deploy/linux/community-copy-format.ts";
import { createKey } from "../harness/community-copy.ts";
import { sendReturn } from "../harness/community-return.ts";

// A second lookup can fail or attach another copy's receipt to these files.
// Counting only frames drops the header and trailer. A cut stream must never start transport.
test("return sends the files, trailer and full length of the same opened stream", async t => {
  const root = await mkdtemp(join(tmpdir(), "return-stream-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const site = "return-test", work = join(root, "work"), ssh = join(root, "transport");
  const { privateKey, publicKey } = await createKey(join(root, "key"));
  const recipient = readPublicKey(await readFile(publicKey));
  const report = Buffer.from(JSON.stringify({ notComplete: [], leftOut: [] }));
  async function archive(name: string, body: Buffer) {
    const path = join(root, name), out = createWriteStream(path);
    const writer = copyWriter(out, site, recipient);
    await writer.file("payload", body.length, [body]);
    await writer.file(REPORT, report.length, [report]);
    await writer.finish({});
    out.end();
    await finished(out);
    return readFile(path);
  }
  const payload = Buffer.alloc(1024 ** 2 + 17, 42);
  const original = await archive("original", payload);
  const digest = createHash("sha256").update(original.subarray(0, -32)).digest("hex");
  assert.equal(original.subarray(-32).toString("hex"), digest);
  const other = await archive("other", Buffer.from("different"));
  const otherDigest = other.subarray(-32).toString("hex");
  assert.notEqual(otherDigest, digest);
  assert.notEqual(other.length, original.length);

  // Capture the request and actual tar member without running the remote command.
  await writeFile(ssh, `#!/bin/bash
set -eu
printf '%s\\n' "\${@: -1}" > "$0.command"
tar -xOf - ./payload > "$0.body"
cat "$0.reply"
`, { mode: 0o700 });
  const reply = (copySha256: string) => writeFile(ssh + ".reply",
    JSON.stringify({ status: "received", directory: "received", copySha256 }));
  const send = (copy: string, folder = work) => sendReturn({ copy, privateKeyFile: privateKey, work: folder, server: "receiver", site, ssh });
  const absent = (path: string) => assert.rejects(stat(path), { code: "ENOENT" });
  async function received(sent: Awaited<ReturnType<typeof send>>) {
    assert.equal(sent.returning.copySha256, digest);
    const command = await readFile(ssh + ".command", "utf8");
    assert.deepEqual(command.trim().split(" ").slice(-4), [site, digest, String(original.length), "2"]);
    assert.deepEqual(await readFile(ssh + ".body"), payload);
    await absent(work);
    await rm(ssh + ".command");
  }

  await reply(digest);
  await received(await send(join(root, "original")));

  const cut = join(root, "cut");
  await writeFile(cut, original.subarray(0, -32));
  await assert.rejects(send(cut), /copy_incomplete/);
  await absent(ssh + ".command");
  await absent(work);

  // Opening the writer waits for the reader. Replace the path before giving
  // that reader any bytes, so there is no timing window or second writer.
  const pipe = join(root, "pipe");
  execFileSync("mkfifo", [pipe]);
  async function feed(pipe: string, from: string, to: string) {
    const writer = await open(pipe, "w");
    try {
      await rename(from, to);
      await writer.writeFile(original);
    } finally { await writer.close(); }
  }
  const [sent] = await Promise.all([send(pipe), feed(pipe, join(root, "other"), pipe)]);
  await received(sent);
  assert.deepEqual(await readFile(pipe), other);

  // Both paths cross one link. Moving it while the reader waits for bytes
  // must not switch the release, tar contents or the folder we remove.
  const current = join(root, "current"), next = join(root, "next");
  const alternate = join(root, "alternate"), existing = join(alternate, "work");
  const installation = join(existing, "state/service/web2-local-installation.json");
  const record = JSON.stringify({ release: { body: { sourceHead: "a".repeat(40) } } });
  await mkdir(join(existing, "state/service"), { recursive: true });
  await writeFile(installation, record);
  await writeFile(join(existing, "payload"), "keep");
  await symlink(root, current);
  await symlink(alternate, next);
  const shared = join(root, "shared");
  execFileSync("mkfifo", [shared]);
  const linkedWork = join(current, "work");
  const [rotated] = await Promise.all([send(join(current, "shared"), linkedWork), feed(shared, next, current)]);
  await received(rotated);
  assert.equal(rotated.release, null);
  assert.equal(await readFile(installation, "utf8"), record);
  assert.equal(await readFile(join(existing, "payload"), "utf8"), "keep");

  // A failed attempt to create the now occupied destination owns nothing.
  await assert.rejects(send(join(root, "original"), linkedWork), /return_work_folder_exists/);
  await absent(ssh + ".command");
  assert.equal(await readFile(installation, "utf8"), record);
  assert.equal(await readFile(join(existing, "payload"), "utf8"), "keep");

  await reply(otherDigest);
  await assert.rejects(send(join(root, "original")), /return_incomplete/);
  await absent(work);
});
