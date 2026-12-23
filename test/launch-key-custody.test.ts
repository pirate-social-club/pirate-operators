// Lab only, with disposable keys. Registration and recognition run the stock
// commands. Seal runs a stand-in for the launcher and its child. Every test has
// its own private folder in place of /dev/shm. None uses the live place.
//
// Ways the custody command could fail, written before it:
// 1. The key file or folder stays after success, refusal or a signal.
// 2. It removes the key while a process of the run is still alive, or leaves one.
// 3. It starts although files from an earlier run exist, or it removes them.
// 4. It starts a command with a key that is not the recorded one.
// 5. It lets the caller choose the program, the role or the key path.
// 6. It prints a key, or passes on what the command printed.
// 7. It gives the launcher's login to the key reader, or any login to a local signer.
// 8. It reports success when the command's result was not clear.
// 9. The test place reaches the real command, or is used with the real store or
//    with a folder that others can write to.
// 10. The key of a killed run stays, is removed while its command still needs
//    it, or is removed together with something that the run did not make.
// 11. A crash writes the key into a memory dump.
import assert from "node:assert/strict";
import { chmod, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { canonicalDigest } from "../deploy/linux/installed-records.ts";
import { hashJson } from "../packages/community/common.ts";
import { custodyLab, failure, loginEnv, machineEnv, missing, opened, openedWithLogin, receipt, refused, running } from "./fixtures/launch-key-custody-lab.ts";
import { finished, root, syntheticCommunity } from "./fixtures/synthetic-launch-signing.ts";

test("one key file exists for one command and is gone after success or refusal", async (t) => {
  const s = await custodyLab(t, "private"), { files, folder, service, inputs } = s, c = await syntheticCommunity();

  // Case 1, registration and recognition with the stock commands.
  const trust = await files.save("trust.json", service.trust), registration = files.path("registration.json");
  const registrationArgs = (input: string, output = registration) => ["--input", input, "--trust", trust, "--output", output];
  const input = await files.save("input.json", c.registrationInput);
  const first = await s.run("registration", registrationArgs(input));
  assert.equal(first.stderr, "");
  const signed = JSON.parse(await readFile(registration, "utf8"));
  assert.equal(first.stdout, receipt("registration", "serviceIssuer", hashJson(signed)));
  assert(await missing(folder));
  assert.deepEqual(await opened(first.store), openedWithLogin);
  const verified = await finished(process.execPath,
    [join(root, "harness/managed-registration-cli.ts"), "verify", "--record", registration, "--trust", trust]);
  assert.equal(verified.code, 0, verified.stderr);

  const body = c.recognitionBody(signed), recognition = files.path("recognition.json");
  const second = await s.run("recognition", ["--trust", trust, "--trust-digest", hashJson(service.trust),
    "--registration", registration, "--registration-digest", hashJson(signed),
    "--body", await files.save("body.json", body), "--body-digest", canonicalDigest(body),
    "--binding-digest", c.bindingDigest, "--community", c.communityId, "--project-id", "1", "--bucket-id", "2", "--output", recognition]);
  assert.equal(second.stderr, "");
  assert.equal(second.stdout, receipt("recognition", "serviceIssuer", hashJson(JSON.parse(await readFile(recognition, "utf8")))));
  assert(await missing(folder));
  await s.sealSucceeds();

  // Case 2, a wrong or damaged key. The command must not start.
  const unused = files.path("unused.json");
  const wrong = await s.run("registration", registrationArgs(input, unused), { SERVICE_ISSUER_KEY: inputs.der.toString("base64") });
  assert.deepEqual([wrong.code, wrong.stdout, wrong.stderr], [1, "", failure("custody_key_mismatch", "registration", "serviceIssuer")]);
  const damaged = await s.sealArgs("success");
  const bad = await s.run("seal", damaged.args, { MANAGED_INPUTS_KEY: inputs.der.toString("base64") + "\n" });
  assert.equal(bad.stderr, failure("custody_key_mismatch", "seal", "managedInputs"));
  assert(await missing(unused) && await missing(damaged.log) && await missing(folder));

  // Case 2, a refusal by the command itself.
  const invalid = await files.save("invalid-input.json", { ...c.registrationInput, schema: "other" });
  const stock = await s.run("registration", registrationArgs(invalid, unused));
  assert.deepEqual([stock.code, stock.stdout, stock.stderr],
    [1, "", failure("custody_command_failed", "registration", "serviceIssuer", "registration_input_schema_invalid")]);
  for (const [mode, error, code] of [["refuse", "custody_command_failed", "machine_approval_required"],
    ["noisy", "custody_command_failed", null], ["unclear", "custody_outcome_unconfirmed", null]] as const) {
    const next = await s.sealArgs(mode), result = await s.run("seal", next.args);
    assert.deepEqual([result.code, result.stdout, result.stderr], [1, "", failure(error, "seal", "managedInputs", code)], mode);
    for (const pid of JSON.parse(await readFile(next.log, "utf8")).pids) assert.equal(await running(pid), false, mode);
    assert(await missing(folder), mode);
  }
  assert(await missing(unused));
});

test("seal uses the site and environment of the approved plan and refuses a login from another place", async (t) => {
  const target = { siteUrl: "https://eu.infisical.com", environment: "production" }, s = await custodyLab(t, "private", target);
  const stated = (site: string, environment: string) => ["--infisical-url", site, "--infisical-environment", environment];
  await s.sealSucceeds();
  await s.sealSucceeds([], "init-seal");
  await s.sealSucceeds(stated(target.siteUrl, target.environment));
  const { args, log } = await s.sealArgs("success");
  for (const [extra, code] of [
    [stated("https://app.infisical.com", target.environment), "custody_input_invalid"],
    [stated(target.siteUrl, "staging"), "custody_input_invalid"],
    [["--infisical-url", target.siteUrl, "--infisical-url", target.siteUrl], "launch_arguments_invalid"],
  ] as const) {
    const result = await s.run("seal", [...args, ...extra]);
    assert.deepEqual([result.code, result.stdout, result.stderr], [1, "", refused(code)]);
    assert(await missing(result.store + ".opened") && await missing(log) && await missing(s.folder));
  }
});

test("a signal stops every process of the run and then removes the key", async (t) => {
  const s = await custodyLab(t, "private");
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    await t.test(signal, () => s.interrupt(signal, "wait"));
  await t.test("a process that ignores the first signal", () => s.interrupt("SIGINT", "stubborn"));
  await t.test("while the key is being read", () => s.interrupt("SIGTERM", "wait", { MANAGED_INPUTS_KEY: "never" }));
});

test("a folder left by an earlier run blocks both roles and is not touched", async (t) => {
  await (await custodyLab(t, "private")).leftoverBlocks();
});

test("the key of a killed run is removed once its command has ended", async (t) => {
  await (await custodyLab(t, "private")).killed();
});

test("a test place must be a private folder outside /dev/shm, and never comes with the real store", async (t) => {
  const s = await custodyLab(t, "private"), { log, args } = await s.sealArgs("success");
  const open = s.files.path("open");
  await mkdir(open);
  await chmod(open, 0o755);
  // The command in the temporary tree, called as a test client would call it.
  // No case reaches a store, and the /dev/shm path is refused by name.
  const client = async (lab: string) => {
    const code = `import { main } from ${JSON.stringify(join(s.tree, "harness/launch-key-custody.ts"))};
      import { openInfisicalCli } from ${JSON.stringify(join(s.tree, "harness/launch-deploy.ts"))};
      const unused = async () => { throw new Error("the store was opened"); };
      await main(process.argv.slice(1), process.env, ${lab});`;
    const result = s.clean(await finished(process.execPath,
      ["--input-type=module", "--eval", code, "--", "seal", ...s.pins, ...args], { cwd: s.tree, env: machineEnv }));
    assert.deepEqual([result.code, result.stdout], [1, ""]);
    return result.stderr;
  };
  const place = (parent: string) => `{ open: unused, parent: ${JSON.stringify(parent)} }`;
  for (const parent of [open, "", "/dev/shm", "/dev/shm/synthetic"])
    assert.equal(await client(place(parent)), refused("custody_memory_folder_unavailable"), parent);
  assert.equal(await client(`{ open: openInfisicalCli, parent: ${JSON.stringify(s.files.path("memory"))} }`),
    refused("custody_environment_refused"));
  assert(await missing(s.folder) && await missing(join(open, "pirate-launch-signing")) && await missing(log));
});

test("the real command has no option for a program, role or place and checks its pins first", async (t) => {
  const s = await custodyLab(t, "private"), { log, args } = await s.sealArgs("success");
  const changed = (index: number, value: string) => s.pins.map((item, i) => i === index ? value : item);
  // Every case is refused before the command looks at the live place or a login.
  const real = async (argv: string[], env: NodeJS.ProcessEnv = machineEnv) => {
    const result = s.clean(await finished(process.execPath, [join(s.tree, "harness/launch-key-custody.ts"), ...argv], { cwd: s.tree, env }));
    assert.deepEqual([result.code, result.stdout], [1, ""]);
    return result.stderr;
  };
  const wrong = "1".repeat(64), place = s.files.path("memory");
  for (const [name, argv, env, code] of [
    ["another action", ["deploy", ...s.pins, ...args], machineEnv, "custody_command_unknown"],
    ["an inherited property name", ["constructor", ...s.pins, ...args], machineEnv, "custody_command_unknown"],
    ["a program", ["seal", ...s.pins, ...args, "--script", log], machineEnv, "launch_arguments_invalid"],
    ["a role", ["seal", ...s.pins, ...args, "--role", "serviceIssuer"], machineEnv, "launch_arguments_invalid"],
    ["a key path", ["seal", ...s.pins, ...args, "--signer", log], machineEnv, "launch_arguments_invalid"],
    ["a place", ["seal", ...s.pins, ...args, "--parent", place], machineEnv, "launch_arguments_invalid"],
    ["a place as a variable", ["seal", ...s.pins, ...args], { ...machineEnv, CUSTODY_PARENT: place }, "custody_environment_refused"],
    ["a relative path", ["seal", ...s.pins, "--config", "config.json", ...args.slice(2)], machineEnv, "custody_input_invalid"],
    ["another plan digest", ["seal", ...changed(3, "0x" + wrong), ...args], machineEnv, "custody_input_invalid"],
    ["another identities digest", ["seal", ...changed(7, wrong), ...args], machineEnv, "custody_input_invalid"],
    ["an extra variable", ["seal", ...s.pins, ...args], { ...machineEnv, HTTPS_PROXY: "http://127.0.0.1:9" }, "custody_environment_refused"],
    ["no launcher login for seal", ["seal", ...s.pins, ...args], loginEnv, "custody_environment_refused"],
    ["a launcher login for a local signer", ["registration", ...s.pins, "--input", log, "--trust", log, "--output", log], machineEnv, "custody_environment_refused"],
    ["no profile", ["seal", ...s.pins, ...args], { ...machineEnv, INFISICAL_PROFILE: "" }, "custody_environment_refused"],
  ] as const) assert.equal(await real([...argv], env), refused(code), name);
  assert(await missing(s.folder) && await missing(log));
});
