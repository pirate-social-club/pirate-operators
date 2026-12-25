// The guide's own commands for a copy of the writer's key, run as they are written.
// Ways this can fail:
// 1. sudo wants a password, and the copy is an encrypted file with nothing in it.
// 2. Any of the seven required writer files is missing or empty, and the operator is not told.
// 3. The check shows a secret, or a failed attempt leaves a file that looks like a copy.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);

test("the copy of the writer's key is proved to hold the key, or there is none", async t => {
  const guide = await readFile(join(import.meta.dirname, "../docs/BARE-SERVER-GUIDE.md"), "utf8");
  const block = guide.split("```sh\n").map(part => part.split("```")[0]!).filter(part => part.includes("pirate-writer-bee/keys"));
  assert.equal(block.length, 1);
  const base = await mkdtemp(join(tmpdir(), "copy-")), server = join(base, "server"), bin = join(base, "bin"), gnupg = join(base, "g");
  const env = { ...process.env, PATH: bin + ":/usr/bin:/bin", GNUPGHOME: gnupg };
  t.after(async () => {
    await run("gpgconf", ["--kill", "all"], { env }).catch(() => undefined);
    await rm(base, { recursive: true, force: true });
  });
  const address = "ab".repeat(20), key = `{"address":"${address}","crypto":{"ciphertext":"synthetic-key"}}`;
  const files = {
    "var/lib/pirate-writer-bee/keys/swarm.key": key,
    "var/lib/pirate-writer-bee/keys/libp2p_v2.key": "synthetic-libp2p-key",
    "var/lib/pirate-writer-bee/keys/pss.key": "synthetic-pss-key",
    "etc/pirate-writer/bee.password": "synthetic-password",
    "var/lib/pirate-writer-bindings/batch-bindings.json": '{"schema":"pirate.bee-proxy-batch-bindings/1","bindings":{}}',
    "var/lib/pirate-writer-setup/binding-file.json": '{"schema":"pirate.bee-writer-binding-file/1"}',
    "var/lib/pirate-writer-setup/node.json": JSON.stringify({ address: `0x${address}` }),
  };
  for (const [name, text] of Object.entries(files)) {
    await mkdir(join(server, name, ".."), { recursive: true });
    await writeFile(join(server, name), text);
  }
  for (const folder of [bin, gnupg]) await mkdir(folder, { mode: 0o700 });
  // Only the way to the server is a stand-in. tar and gpg are the real ones.
  const program = async (name: string, text: string) => {
    await writeFile(join(bin, name), "#!/bin/bash\n" + text);
    await chmod(join(bin, name), 0o755);
  };
  await program("ssh", 'shift\nexec "$@"\n');
  const sudo = `[ "$1 $2 $3 $4" = "-n tar -C /" ] || exit 9\nshift 4\nexec tar -C "${server}" "$@"\n`;
  await writeFile(join(gnupg, "password"), "synthetic");
  await writeFile(join(gnupg, "gpg.conf"), `batch\npinentry-mode loopback\npassphrase-file ${join(gnupg, "password")}\n`);
  let round = 0;
  const copy = async () => {
    const cwd = join(base, "operator-" + round++);
    await mkdir(cwd);
    const said = await run("bash", ["-c", block[0]!], { cwd, env }).then(done => ({ code: 0, ...done }), error => error as { code: number; stdout: string; stderr: string });
    return { ...said, cwd, files: await readdir(cwd) };
  };

  await program("sudo", 'echo "sudo: a password is required" >&2\nexit 1\n');
  const refused = await copy();
  assert.notEqual(refused.code, 0);
  assert.match(refused.stderr, /NO COPY WAS MADE/);
  assert.deepEqual([refused.files, refused.stdout], [[], ""]);

  await program("sudo", sudo);
  const good = await copy();
  assert.equal(good.code, 0, good.stderr);
  assert.equal(good.stdout, `The copy holds the key of 0x${address}\n`);
  assert.doesNotMatch(good.stdout + good.stderr, /synthetic|NO COPY/);
  assert.equal(good.files.length, 1);
  await run("bash", ["-c", 'gpg --decrypt "$1" | tar -xzf - -C "$2"', "open", join(good.cwd, good.files[0]!), bin], { env });
  for (const [name, text] of Object.entries(files)) assert.equal(await readFile(join(bin, name), "utf8"), text);

  for (const name of Object.keys(files)) {
    await rm(join(server, name));
    const missing = await copy();
    assert.notEqual(missing.code, 0, `${name} missing`);
    assert.deepEqual(missing.files, [], `${name} missing`);
    assert.doesNotMatch(missing.stdout + missing.stderr, /synthetic/, `${name} missing`);
    await writeFile(join(server, name), "");
    const empty = await copy();
    assert.notEqual(empty.code, 0, `${name} empty`);
    assert.deepEqual(empty.files, [], `${name} empty`);
    assert.doesNotMatch(empty.stdout + empty.stderr, /synthetic/, `${name} empty`);
    await writeFile(join(server, name), files[name as keyof typeof files]);
  }
});
