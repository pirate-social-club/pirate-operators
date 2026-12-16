// Lab only, with disposable keys and a private folder per test, like
// launch-key-custody.test.ts. It covers the corrections in READ-custody.md.
//
// Ways the custody command could fail, written before the corrections:
// 1. A trust file with the right public key and another key ID is passed on, and
//    the wrong ID is signed into the record.
// 2. The output turns out to exist, or to be unsafe, only after a key was read.
// 3. A key read, a command or an open output pipe holds the key file for ever.
// 4. The receipt says that processes stopped when one left the process group.
// 5. A record was signed, but the failure receipt does not say so.
import assert from "node:assert/strict";
import { chmod, mkdir, readFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { canonicalDigest } from "../deploy/linux/installed-records.ts";
import { hashJson } from "../packages/community/common.ts";
import { custodyLab, failure, missing, refused, running, sealDigest } from "./fixtures/launch-key-custody-lab.ts";
import { disposableIssuer, finished, root, syntheticCommunity } from "./fixtures/synthetic-launch-signing.ts";

test("a wrong trust record or an unusable output is refused before any login", async (t) => {
  const s = await custodyLab(t, "private"), { files, service, inputs } = s;
  const trust = await files.save("trust.json", service.trust), absent = files.path("absent.json");
  const renamed = { ...service.trust, keyId: "synthetic-other" }, other = disposableIssuer(service.trust.keyId).trust;
  const renamedFile = await files.save("renamed-trust.json", renamed), otherFile = await files.save("other-trust.json", other);
  const exposed = files.path("exposed");
  await mkdir(exposed);
  await chmod(exposed, 0o755);
  const link = files.path("link"), dangling = files.path("dangling.json");
  await symlink(files.path("memory"), link);
  await symlink(files.path("nowhere"), dangling);

  const registration = (trustFile: string, output = absent) => ["--input", trust, "--trust", trustFile, "--output", output];
  const digest = "0x" + "1".repeat(64);
  const recognition = (trustFile: string, trustDigest: string, output = absent) => ["--trust", trustFile, "--trust-digest", trustDigest,
    "--registration", trust, "--registration-digest", digest, "--body", trust, "--body-digest", "1".repeat(64),
    "--binding-digest", digest, "--community", digest, "--project-id", "1", "--bucket-id", "2", "--output", output];
  const seal = async (change: Record<string, unknown>) => (await s.sealArgs("success", change)).args;
  const sealed = await s.sealArgs("success"), otherCommitment = await s.sealArgs("success");
  await files.save(`${sealed.stateDir.slice(files.directory.length + 1)}/sealed.json`, { synthetic: "earlier packet" });

  const wrongTrust = "custody_trust_mismatch", wrongOutput = "custody_output_refused";
  const cases: [string, string, string[], string][] = [
    ["the right key with another key ID", "registration", registration(renamedFile), wrongTrust],
    ["another key with the right key ID", "registration", registration(otherFile), wrongTrust],
    ["no trust file", "registration", registration(absent), wrongTrust],
    ["another key ID with its own digest", "recognition", recognition(renamedFile, hashJson(renamed)), wrongTrust],
    ["the right trust with another digest", "recognition", recognition(trust, hashJson(renamed)), wrongTrust],
    ["another key ID in the config", "seal", await seal({ inputsTrust: { ...inputs.trust, keyId: "synthetic-other" } }), wrongTrust],
    ["the service issuer in the config", "seal", await seal({ inputsTrust: service.trust }), wrongTrust],
    ["no inputsTrust in the config", "seal", await seal({ inputsTrust: undefined }), wrongTrust],
    ["another commitment", "seal", sealed.args.map((value) => value === sealed.commitment ? otherCommitment.commitment : value), wrongTrust],
    ["an existing output", "registration", registration(trust, renamedFile), wrongOutput],
    ["a broken link as output", "registration", registration(trust, dangling), wrongOutput],
    ["an output folder others can read", "recognition", recognition(trust, hashJson(service.trust), join(exposed, "record.json")), wrongOutput],
    ["an output folder behind a link", "registration", registration(trust, join(link, "record.json")), wrongOutput],
    ["an output that is not JSON", "registration", registration(trust, files.path("record.txt")), wrongOutput],
    ["an output in the custody folder", "registration", registration(trust, join(s.folder, "record.json")), wrongOutput],
    ["an existing sealed packet", "seal", sealed.args, wrongOutput],
    ["a state folder others can read", "seal", await seal({ stateDir: exposed }), wrongOutput],
    ["no state folder in the config", "seal", await seal({ stateDir: undefined }), wrongOutput],
  ];
  for (const [name, command, args, code] of cases) {
    const result = await s.run(command, args);
    assert.deepEqual([result.code, result.stdout, result.stderr], [1, "", refused(code)], name);
    assert(await missing(result.store + ".opened"), `${name}: the secret store was opened`);
    assert(await missing(s.folder), name);
  }
  assert(await missing(absent) && await missing(sealed.log));
});

test("a slow key read or command is stopped, and the key and its processes are gone", async (t) => {
  const s = await custodyLab(t, "private");
  const unread = await s.sealArgs("success");
  const slowRead = await s.run("seal", unread.args, { MANAGED_INPUTS_KEY: "never" }, { keyMs: 500 });
  assert.equal(slowRead.stderr, failure("custody_time_limit", "seal", "managedInputs", null, { commandProcesses: "none" }));
  assert(await missing(unread.log) && await missing(s.folder));

  // The command has already reported a digest. The receipt must keep it. The
  // limit leaves time for the stand-in to start.
  const signed = await s.sealArgs("signed"), slow = await s.run("seal", signed.args, {}, { commandMs: 10_000 });
  assert.deepEqual([slow.code, slow.stdout, slow.stderr],
    [1, "", failure("custody_time_limit", "seal", "managedInputs", null, { digest: sealDigest })]);
  for (const pid of JSON.parse(await readFile(signed.log, "utf8")).pids) assert.equal(await running(pid), false);
  assert(await missing(s.folder));
});

test("cleanup that cannot be confirmed is reported, with the digest", async (t) => {
  const s = await custodyLab(t, "private");
  const left = await s.sealArgs("escaped");
  try {
    const result = await s.run("seal", left.args, {}, { closeMs: 1_000 });
    assert.deepEqual([result.code, result.stdout, result.stderr], [1, "", failure("custody_cleanup_unconfirmed", "seal",
      "managedInputs", null, { digest: sealDigest, commandProcesses: "unconfirmed" })]);
    const { pids, escaped } = JSON.parse(await readFile(left.log, "utf8"));
    assert.equal(await running(escaped), true, "this case needs a live process outside the group");
    for (const pid of pids) assert.equal(await running(pid), false);
    assert(await missing(s.folder), "the key stayed because a process could not be confirmed as stopped");
  } finally {
    const { escaped } = JSON.parse(await readFile(left.log, "utf8").catch(() => "{}"));
    if (escaped) try { process.kill(escaped, "SIGKILL"); } catch { /* It has ended. */ }
  }

  // Last, because an unexpected file keeps the folder, which blocks later runs.
  const extra = await s.sealArgs("extra"), kept = await s.run("seal", extra.args);
  assert.equal(kept.stderr, failure("custody_cleanup_unconfirmed", "seal", "managedInputs", null, { digest: sealDigest, keyRemoved: false }));
  assert(await missing(s.keyFile) && !await missing(join(s.folder, "unexpected")));
});

test("a suspend request ends the run, and a refused recognition run leaves nothing behind", async (t) => {
  const s = await custodyLab(t, "private"), { files, service } = s;
  await s.interrupt("SIGTSTP", "wait");

  const c = await syntheticCommunity(), trust = await files.save("trust.json", service.trust);
  const key = await files.save("service.der", service.der), registration = files.path("registration.json"), output = files.path("recognition.json");
  const made = await finished(process.execPath, [join(root, "harness/managed-registration-cli.ts"), "generate",
    "--input", await files.save("input.json", c.registrationInput), "--trust", trust, "--key", key, "--output", registration]);
  assert.equal(made.code, 0, made.stderr);
  const signed = JSON.parse(await readFile(registration, "utf8")), body = c.recognitionBody(signed);
  const result = await s.run("recognition", ["--trust", trust, "--trust-digest", hashJson(service.trust),
    "--registration", registration, "--registration-digest", hashJson(signed),
    "--body", await files.save("body.json", body), "--body-digest", canonicalDigest(body),
    "--binding-digest", "0x" + "1".repeat(64), "--community", c.communityId, "--project-id", "1", "--bucket-id", "2", "--output", output]);
  assert.equal(result.stderr, failure("custody_command_failed", "recognition", "serviceIssuer", "recognition_sign_binding_refused"));
  assert(await missing(output) && await missing(s.folder));
});
