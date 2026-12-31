// The enrollment commands against a small committed-lock Wizard install, with
// an empty HOME. The install, chain and provider are synthetic. The package
// writer, dependency reader, verifier and both commands are the real ones.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFile, chmod, cp, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { directoryV3Build } from "../packages/community/web2-directory.ts";
import type { BootstrapTransport } from "../harness/enrollment-bootstrap.ts";

const repository = resolve("."), root = await mkdtemp(join(tmpdir(), "enrollment-lock-"));
const home = join(root, "home"), checkout = join(root, "checkout"), wizard = join(checkout, "apps/community-wizard");
const modules = join(wizard, "node_modules"), empty = join(root, "empty");
for (const path of [home, empty, modules]) await mkdir(path, { recursive: true, mode: 0o700 });
// The retained location is fixed when its module loads, so select HOME first.
process.env.HOME = home;
const { bootstrapCommand } = await import("../harness/enrollment-bootstrap.ts");
const { verifyStockPackage } = await import("../harness/enrollment-origin-package.ts");
const { terminal } = await import("../harness/launch-break-terminal.ts");
after(async () => { process.chdir(repository); await rm(root, { recursive: true, force: true }); });

const save = async (path: string, body: string) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, body, { mode: 0o600 });
};
// Tiny stand-ins for the four roots and the migration reader they lead to.
const files: Record<string, Record<string, string>> = {
  alchemy: { "index.js": "export {};" },
  "@alchemy.run/cloudflare": { "D1/Database.js": "export {};" },
  "@alchemy.run/sql": { "Migrations.js": `import { createHash } from "node:crypto";
    import { readFile, readdir } from "node:fs/promises";
    import { join } from "node:path";
    export const readMigrationRecords = dir => ({ pipe: step => step(async () => Promise.all((await readdir(dir)).sort()
      .map(async name => ({ name, hash: createHash("sha256").update(await readFile(join(dir, name))).digest("hex") })))) });` },
  "@effect/platform-node": { "NodeServices.js": "export const layer = {};" },
  effect: { "Effect.js": "export const provide = () => run => run; export const runPromise = run => run();" },
};
const roots = ["@alchemy.run/cloudflare", "@effect/platform-node", "alchemy", "effect"];
const locked = Object.fromEntries(Object.keys(files).map(name =>
  ["node_modules/" + name, { version: "1.0.0", resolved: "https://registry.example/" + name, integrity: "sha512-" + name }]));
for (const [name, bodies] of Object.entries(files)) {
  await save(join(modules, name, "package.json"), JSON.stringify({ name, version: "1.0.0", type: "module",
    dependencies: name === "@alchemy.run/cloudflare" ? { "@alchemy.run/sql": "1.0.0" } : {} }));
  for (const [file, body] of Object.entries(bodies)) await save(join(modules, name, file), body);
}
await save(join(wizard, "package.json"), JSON.stringify({ dependencies: Object.fromEntries(roots.map(name => [name, "1.0.0"])) }));
await save(join(wizard, "package-lock.json"), JSON.stringify({ packages: locked }));
await save(join(modules, ".package-lock.json"), JSON.stringify({ packages: locked }));
// Everything else is this repository's own source.
for (const [folder, own] of [[".", ["apps"]], ["apps", ["community-wizard"]],
  ["apps/community-wizard", ["node_modules", "package.json", "package-lock.json"]]] as const) {
  for (const name of await readdir(join(repository, folder))) {
    if (!(own as readonly string[]).includes(name)) await symlink(join(repository, folder, name), join(checkout, folder, name));
  }
}
const code = JSON.parse(await readFile("test/fixtures/pilot-unsigned-parent.json", "utf8")).artifacts.CommunityDirectoryV3.runtime;
process.chdir(checkout);

const prefix = "pirate-lock-fixture", serviceOrigin = "https://" + prefix + ".fixture.workers.dev";
const now = 1_800_000_000, registrar = `0x${"2".repeat(40)}`;
const operation = join(root, "operation"), file = join(root, "request.json");
await mkdir(operation, { mode: 0o700 });
const ids = { accountId: "a".repeat(32), projectId: "11111111-1111-4111-8111-111111111111", registrarReference: "FIXTURE_REFERENCE" };
await save(file, JSON.stringify({ ...ids, directory: operation, prefix,
  rpcUrl: "https://rpc.example/", configurationGateway: "https://gateway.example/ipfs/", policy: {
    schema: "pirate.hosted-enrollment-policy/1", pilotId: "fixture", serviceOrigin,
    deployment: { schema: "pirate.web2-directory/3", chainId: 6343, directory: `0x${"1".repeat(40)}`,
      directoryCodeHash: directoryV3Build.runtimeCodeHash, directoryAbiSha256: directoryV3Build.abiSha256, sourceCommit: "4".repeat(40), deploymentBlock: "1" },
    registrar, funder: `0x${"5".repeat(40)}`, registrarRevision: "9", noticeSha256: `0x${"6".repeat(64)}`,
    inviteMaxSeconds: 3600, challengeSeconds: 1800, maxSafeBlockAgeSeconds: 300, broadcastRetrySeconds: 10, maxBroadcastAttempts: 1,
    registrationGas: "1500000", topupGas: "50000", maxFeePerGas: "2000000000", maxPriorityFeePerGas: "1000000000",
    extraFeeCeiling: "0", extraFeeField: "none", globalCeiling: "1000000000000000000", communityCeiling: "500000000000000000",
    recipientCeiling: "500000000000000000", controllerInitialWei: "0", publisherInitialWei: "0",
  } }));

let reads = 0;
const block = { number: 10n, hash: `0x${"7".repeat(64)}`, timestamp: BigInt(now), baseFeePerGas: 1n };
const listed = (empty: null | []) => ({ success: true, errors: empty, messages: empty, result: [],
  result_info: { page: 1, per_page: 100, count: 0, total_count: 0 } });
const transport: BootstrapTransport = {
  state: "synthetic", now: () => now,
  client: {
    async getChainId() { reads++; return 6343; }, async getBlock() { return block; }, async getCode() { return code; },
    async getBalance() { return 10n ** 18n; }, async getTransactionCount() { return 0; },
    async readContract() {
      return { account: registrar, revision: 9n, validUntil: BigInt(now + 86400), totalRegistered: 0n, totalLimit: 32n };
    },
  } as unknown as BootstrapTransport["client"],
  async get(path) {
    reads++;
    return path === "/workers/subdomain" ? { result: { subdomain: "fixture" } } : listed(path.startsWith("/workers/") ? null : []);
  },
  async scriptAbsent() {}, async originAbsent() {},
  async create() { throw Error("reached the provider boundary"); },
  async origin() { return assert.fail("no readback expected"); },
};
const plan = () => bootstrapCommand(["plan", file], { transport });
const actions = ["plan", "plan-and-arm", "arm-service", "observe", "observe-inclusion", "disarm"];

test("enrollment uses only the dependencies its package records", async t => {
  await t.test("a missing install is refused before any chain or provider read", async () => {
    await rename(modules, modules + ".away");
    try {
      await assert.rejects(plan(), { message: "bootstrap_dependencies_unavailable" });
      assert.equal(reads, 0);
      assert.deepEqual(await readdir(operation), []);
    } finally { await rename(modules + ".away", modules); }
  });

  const planned = await plan();
  const manifest = join(planned.deployment, "managed-web2-package.json"), original = await readFile(manifest, "utf8");
  const verify = () => verifyStockPackage(planned.deployment, planned.packageDigest, false);
  // Every command verifies the package before it opens custody. With no
  // Infisical CLI on PATH, that login failure proves the package was accepted.
  const journal = join(root, "journal"), request = join(root, "registration.json");
  await mkdir(journal, { mode: 0o700 });
  await save(request, JSON.stringify({ deployment: planned.deployment, journal, selection: {},
    target: { ...ids, workerId: "b".repeat(32), databaseId: ids.projectId, packageDigest: planned.packageDigest } }));
  const commands = () => actions.map(action => {
    const args = [join(repository, "harness/enrollment-origin-cli.ts"), action, request, ...(action.startsWith("plan") ? [] : [hashText("review")])];
    const result = spawnSync(process.execPath, args, { cwd: checkout, encoding: "utf8", env: { PATH: empty, HOME: home, TMPDIR: tmpdir() } });
    return [action, result.status, JSON.parse(result.stdout).error];
  });
  const all = (error: string) => actions.map(action => [action, 2, error]);

  await t.test("a fresh checkout plans, reopens and hands over its own locked package", async () => {
    assert.equal(planned.phase, "planned");
    const selection = JSON.parse(original).dependencies.selection;
    assert.equal(selection.kind, "owned-committed-lock");
    assert.equal(selection.modules, modules);
    assert.deepEqual(await plan(), planned);
    await assert.rejects(bootstrapCommand(["create", file, planned.review], { transport }), /reached the provider boundary/);
    assert(!(await readdir(operation)).includes("intent.json"));
    assert.deepEqual(commands(), all("managed_infisical_login_failed"));
    assert.deepEqual(await readdir(home), []);
  });

  // The check before registration is opened by hand has to refuse what `disarm`
  // refuses, and nothing that it accepts. Another tools folder has other modules,
  // and another release can have another stack file.
  await t.test("the check of the handoff accepts and refuses the same packages as disarm", async () => {
    const registrar = () => terminal.registrar(planned.deployment, planned.packageDigest);
    const disarm = () => commands().find(([action]) => action === "disarm")![2];
    await registrar();
    assert.equal(disarm(), "managed_infisical_login_failed");
    const other = join(root, "other-tools"), otherWizard = join(other, "apps/community-wizard");
    await mkdir(otherWizard, { recursive: true });
    await cp(modules, join(otherWizard, "node_modules"), { recursive: true });
    for (const name of ["package.json", "package-lock.json"]) await cp(join(wizard, name), join(otherWizard, name));
    process.chdir(other);
    try { await assert.rejects(registrar(), { message: "stock_dependencies_changed" }); }
    finally { process.chdir(checkout); }
    const stack = join(planned.deployment, "alchemy.run.ts"), body = await readFile(stack);
    await writeFile(stack, "// another release\n");
    try {
      await assert.rejects(registrar(), { message: "stock_stack_changed" });
      assert.equal(disarm(), "stock_stack_changed");
    } finally { await writeFile(stack, body); }
    await registrar();
  });

  await t.test("without TMPDIR both commands make, use and remove a private folder of their own", async () => {
    // The first program that the login starts records the folder it was given.
    const programs = join(root, "programs"), seen = join(root, "seen"), chosen = join(root, "chosen");
    await mkdir(programs, { mode: 0o700 });
    await mkdir(chosen, { mode: 0o700 });
    await writeFile(join(programs, "infisical"),
      `#!/bin/sh\n/usr/bin/stat -c '%a %u %n' "$TMPDIR" >> '${seen}'\n: > "$TMPDIR/left-behind"\nexit 1\n`);
    await chmod(join(programs, "infisical"), 0o700);
    const bootstrap = ["enrollment-bootstrap.ts", "create", file, planned.review];
    const origin = ["arm-service", "disarm"].map(action => ["enrollment-origin-cli.ts", action, request, hashText("review")]);
    const invoke = ([script, ...args]: string[], env: Record<string, string>) => {
      const result = spawnSync(process.execPath, [join(repository, "harness", script!), ...args],
        { cwd: checkout, encoding: "utf8", env: { PATH: programs, HOME: home, ...env } });
      return [result.status, result.stdout];
    };
    const leftovers = async () => (await readdir("/tmp")).filter(name => name.startsWith("pirate-enrollment-"));
    const before = await leftovers(), refused = [2, '{"error":"managed_infisical_login_failed"}\n'];
    for (const command of [bootstrap, ...origin]) {
      await writeFile(seen, "");
      assert.deepEqual(invoke(command, {}), refused);
      const [mode, owner, folder] = (await readFile(seen, "utf8")).trim().split("\n")[0]!.split(" ");
      assert.deepEqual([mode, owner], ["700", String(process.getuid!())], command[1]);
      assert.match(folder!, /^\/tmp\/pirate-enrollment-[^/]+$/);
      assert.deepEqual(await leftovers(), before);
      // A folder that the operator chose is used as it is and kept.
      await writeFile(seen, "");
      assert.deepEqual(invoke(command, { TMPDIR: chosen }), refused);
      assert.equal((await readFile(seen, "utf8")).trim().split("\n")[0], `700 ${owner} ${chosen}`);
      assert.deepEqual(await readdir(chosen), ["left-behind"]);
      assert.deepEqual(await leftovers(), before);
    }
    // Past the login, the registrar change has its own environment check. The
    // synthetic install has no Alchemy program, so passing it ends at that import.
    const { changeRegistrar } = await import("../harness/enrollment-origin-alchemy.ts");
    const { operatorEnvironment } = await import("../apps/community-wizard/server/operator.ts");
    const { withPrivateTemporaryFolder } = await import("../harness/private-temporary-folder.ts");
    const pkg = await verifyStockPackage(planned.deployment, planned.packageDigest, false);
    const change = () => changeRegistrar({ directory: planned.deployment, pkg, armed: false, access: "synthetic",
      before: { versionId: "synthetic", armed: true },
      target: { ...ids, prefix, workerId: "b".repeat(32), databaseId: ids.projectId, packageDigest: planned.packageDigest },
      clean: operatorEnvironment(process.env), custody: { state: "synthetic" },
    } as unknown as Parameters<typeof changeRegistrar>[0]);
    const outer = process.env.TMPDIR;
    delete process.env.TMPDIR;
    try {
      await assert.rejects(change(), { message: "operator_environment_required" });
      await assert.rejects(withPrivateTemporaryFolder(change), { code: "ERR_MODULE_NOT_FOUND" });
      assert.equal(process.env.TMPDIR, undefined);
    } finally { if (outer !== undefined) process.env.TMPDIR = outer; }
    assert.deepEqual(await leftovers(), before);
    assert(!(await readdir(operation)).includes("intent.json"));
  });

  await t.test("changed, unlocked, shadowed or relocated dependencies are refused until restored", async () => {
    const edit = (path: string, change: (body: string) => string) => async () => {
      const body = await readFile(path, "utf8");
      await writeFile(path, change(body));
      return () => writeFile(path, body);
    };
    const add = (path: string) => async () => { await save(path, "export {};"); return () => rm(path); };
    const cases: [string, () => Promise<() => Promise<unknown>>, string][] = [
      ["changed byte", edit(join(modules, "effect/Effect.js"), body => body + "\n"), "stock_dependencies_changed"],
      ["added file", add(join(modules, "effect/extra.js")), "stock_dependencies_changed"],
      ["changed manifest", edit(join(wizard, "package.json"), body => body + "\n"), "stock_dependencies_changed"],
      ["changed lock", edit(join(wizard, "package-lock.json"), body => body + "\n"), "stock_dependencies_changed"],
      ["other locked version", edit(join(wizard, "package-lock.json"), body => body.replace('"version":"1.0.0"', '"version":"1.0.1"')),
        "owned_dependency_lock_mismatch"],
      ["other installed integrity", edit(join(modules, ".package-lock.json"), body => body.replace("sha512-effect", "sha512-other")),
        "owned_dependency_lock_mismatch"],
      ["unlocked dependency", async () => {
        const undo = await edit(join(modules, "alchemy/package.json"), body => body.replace('"dependencies":{}', '"dependencies":{"unlocked":"1.0.0"}'))();
        await save(join(modules, "unlocked/package.json"), JSON.stringify({ name: "unlocked", version: "1.0.0" }));
        return async () => { await undo(); await rm(join(modules, "unlocked"), { recursive: true }); };
      }, "invalid_object"],
      ["resolution shadow", add(join(modules, "effect.js")), "owned_dependency_unregistered_shadow"],
      ["relocated modules", async () => {
        await rename(modules, join(root, "relocated"));
        await symlink(join(root, "relocated"), modules);
        return async () => { await rm(modules); await rename(join(root, "relocated"), modules); };
      }, "invalid_object"],
    ];
    for (const [label, change, message] of cases) {
      const undo = await change();
      try { await assert.rejects(verify(), { message }, label); } finally { await undo(); }
      await verify();
    }
    await appendFile(join(modules, "effect/Effect.js"), "\n");
    try { assert.deepEqual(commands(), all("stock_dependencies_changed")); }
    finally { await writeFile(join(modules, "effect/Effect.js"), files.effect!["Effect.js"]!); }
  });

  await t.test("edited pins never select another dependency source", async () => {
    const { dependencies, ...rest } = JSON.parse(original), { selection } = dependencies;
    const retained = join(home, ".local/state/pirate-first-song-managed-20261105/retained-dependencies/managed-moderation/node_modules");
    for (const [label, changed] of Object.entries({
      "tree digest": { ...dependencies, selection: { ...selection, treeSha256: "0".repeat(64) } },
      "unknown kind": { ...dependencies, verifier: "other", selection: { ...selection, kind: "other" } },
      "verifier label": { ...dependencies, verifier: "historical-retained" },
      "retained label on the owned tree": { ...dependencies, verifier: "historical-retained", selection: { ...selection, kind: "historical-retained" } },
      "retained tree that is absent": { ...dependencies, verifier: "historical-retained",
        selection: { ...selection, kind: "historical-retained", modules: retained } },
    })) {
      const body = { ...rest, dependencies: changed };
      try {
        await writeFile(manifest, canonical(body));
        await assert.rejects(verifyStockPackage(planned.deployment, hashJson(body), false),
          label.startsWith("retained tree") ? { code: "ENOENT" } : { message: "stock_dependencies_changed" }, label);
      } finally { await writeFile(manifest, original); }
    }
    await verify();
  });
});
