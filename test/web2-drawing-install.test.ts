import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, link, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { keccak256, stringToHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { verifyWeb2DrawingKeyCustody, verifyWeb2DrawingKeySelection } from "../deploy/linux/web2-drawing-key.ts";
import { requirePaidLivePlan } from "../deploy/linux/web2-live-paid-ledger.ts";
import {
  applyWeb2PrivatePracticeToGraph, buildWeb2PrivatePracticeFromPolicy, type Web2PrivatePracticePolicySelection,
} from "../deploy/linux/web2-private-practice-release.ts";
import { validateWeb2PolicyFeatures, type Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import { validateFeatureContinuity } from "../deploy/linux/web2-state-preserving-upgrade.ts";
import { validatePolicyContinuityPreStop } from "../deploy/linux/web2-upgrade-prepare.ts";
import { buildCompleteLinuxArtifacts } from "../harness/linux-full-target/build-complete-artifacts.ts";
import { installationMigrationSelection } from "../harness/linux-full-target/build-local-installation.ts";
import { communityMigrations } from "../harness/package-migrations.ts";
import { hashText } from "../packages/community/common.ts";
import { installedAuthorityFixture } from "./quicknet-authority-fixture.ts";

// Public throwaway constants. Nothing here is provisioned, funded or sent.
const testKey = keccak256(stringToHex("pirate drawing install public test constant"));
const otherKey = keccak256(stringToHex("pirate drawing install other public test constant"));
const wallet = privateKeyToAccount(testKey).address.toLowerCase();
const otherWallet = privateKeyToAccount(otherKey).address.toLowerCase();

const web2 = { profile: "web2-first-song/1", live: true } as const;
const base = { rewards: true, ownerPublishing: true, v4: true, rewardClosure: true, media: true, dance: true };
const migrationDir = "apps/community-wizard/infra/migrations";
const study = "0028_study_grader_v5.sql", live = "0029_live.sql", quicknet = "0030_quicknet.sql",
  paid = "0031_live_paid_orders.sql", drawing = "0032_drawing_sender.sql", song = "0033_song_engagement.sql", order = "0034_song_publication_order.sql";
type Row = { name: string; sql: string; sha256: string; statements: string[] };
const hash = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const rows: Row[] = JSON.parse(execFileSync("python3", ["-IB", "deploy/linux/split-migrations.py", migrationDir,
  JSON.stringify([study, live, quicknet, paid, drawing])], { encoding: "utf8" }));
const pick = (...names: string[]) => names.map(name => rows.find(row => row.name === name)!);
function release(plan: Row[], inventory = plan) {
  const bytes = Buffer.from(JSON.stringify({ schema: "pirate.linux-migration-plan/1", migrations: plan }));
  const files: Record<string, string> = Object.fromEntries(inventory.map(row => ["sql/" + row.name, row.sha256]));
  files["migration-plan.json"] = hash(bytes);
  files["operator.mjs"] = hash("operator");
  return { files, bytes };
}
const altered = (row: Row): Row => {
  const sql = row.sql.replace("CREATE TABLE", "CREATE  TABLE");
  assert.notEqual(sql, row.sql);
  return { ...row, sql, sha256: hash(sql), statements: [sql] };
};

test("the selection file admits the drawing sender only as true, on Web2, with Quicknet", async () => {
  const names = await readdir(migrationDir);
  const select = (extra: object, target: Parameters<typeof installationMigrationSelection>[1] = web2) =>
    installationMigrationSelection({ ...base, ...extra }, target);
  const late = (extra: object) => communityMigrations(names, select(extra)).filter(name => name >= "0028");

  assert.deepEqual(late({ quicknet: true, drawingSender: true }), [study, quicknet, drawing, song, order]);
  assert.deepEqual(late({ quicknet: true, drawingSender: true, liveSwarm: true, livePaid: true }),
    [study, live, quicknet, paid, drawing, song, order]);
  // Both song migrations also ship without the drawing sender.
  assert.deepEqual(late({}), [study, song, order]);
  assert.deepEqual(late({ quicknet: true }), [study, quicknet, song, order]);
  assert.deepEqual(late({ quicknet: true, liveSwarm: true, livePaid: true }), [study, live, quicknet, paid, song, order]);
  assert.deepEqual(select({}, {}), base);

  const refused = /explicit_drawing_sender_schema_required/;
  for (const drawingSender of [false, null, 1, "true"])
    assert.throws(() => select({ quicknet: true, drawingSender }), refused);
  assert.throws(() => select({ drawingSender: true }), refused);
  assert.throws(() => select({ drawingSender: true, liveSwarm: true, livePaid: true }), refused);
  assert.throws(() => select({ drawingSender: true }, {}), refused);
  assert.throws(() => select({ quicknet: true, drawing: true }), /explicit_migration_selection_required/);
});

test("the artifact builder refuses a drawing selection whose plan omits its migration", async () => {
  const migrations = { ...base, studyGraderV5: true, quicknet: true, drawingSender: true };
  const build = (names: string[], change: object = {}) => buildCompleteLinuxArtifacts({
    profile: "web2-first-song/1", web2Schema: {}, migrations: { ...migrations, ...change },
    migrationPlan: names.map(name => ({ name })), actorModules: [], sourceRoot: "/nonexistent",
  } as unknown as Parameters<typeof buildCompleteLinuxArtifacts>[0]);
  const names = communityMigrations(await readdir(migrationDir), migrations);
  await assert.rejects(build(names.filter(name => name !== drawing)), /drawing_sender_schema_required/);
  await assert.rejects(build(names, { quicknet: undefined }), /web2_drawing_sender_schema_required/);
  // An intact plan gets past the schema checks and stops at the absent checkout.
  await assert.rejects(build(names), { code: "ENOENT" });
});

test("a paid Live ledger accepts the drawing sender last and pins it independently", () => {
  const check = (plan: Row[], inventory = plan) => {
    const r = release(plan, inventory);
    requirePaidLivePlan(r.files, r.bytes);
  };
  const full = pick(study, live, quicknet, paid, drawing), row = full[4]!;
  check(full);
  check(pick(study, live, quicknet, paid));
  check(pick(study, live, paid));

  const without = full.slice(0, -1);
  const refused: [string, Row[], Row[]?][] = [
    ["planned but absent from the inventory", full, without],
    ["in the inventory but unplanned", without, full],
    ["without Quicknet", pick(study, live, paid, drawing)],
    ["before the paid ledger", pick(study, live, quicknet, drawing, paid)],
    ["twice", [...full, row]],
    ["consistently altered SQL", [...without, altered(row)]],
    ["altered SQL under the reviewed hash", [...without, { ...altered(row), sha256: row.sha256 }]],
    ["altered statements", [...without, { ...row, statements: ["SELECT 1;"] }]],
    ["split statements", [...without, { ...row, statements: [row.sql.slice(0, 1), row.sql.slice(1)] }]],
    ["no statements", [...without, { ...row, statements: [] }]],
  ];
  for (const [label, plan, inventory] of refused)
    assert.throws(() => check(plan, inventory), /web2_live_paid_ledger_required/, label);
});

function selection(drawingWallet?: string, drawingKeyFile?: string): Web2PrivatePracticePolicySelection {
  const f = installedAuthorityFixture();
  return { schema: "pirate.web2-private-practice-policy/1", learning: f.learning,
    rewards: { profile: { ...f.profile, ...(drawingWallet && { drawingWallet: drawingWallet as `0x${string}` }) },
      ...(drawingKeyFile && { drawingKeyFile }) } };
}
function policy(generation: number, privatePractice?: Web2PrivatePracticePolicySelection, template = false) {
  const { baseGraph } = installedAuthorityFixture();
  return { schema: "pirate.web2-runtime-binding-policy/1", generation, installationId: baseGraph.installationId,
    target: { installationId: baseGraph.installationId, containers: [],
      allowedWritableRoots: ["/var/lib/pirate"] },
    preassignedCommunityKey: "0x" + "11".repeat(32), bindingDirectory: "/var/lib/pirate/bind",
    graph: { ...baseGraph, stateRoots: { ...baseGraph.stateRoots, configuration: "/var/lib/pirate/bind" } },
    ...(privatePractice && { [template ? "privatePracticeTemplate" : "privatePractice"]: privatePractice }),
  } as unknown as Web2RuntimeBindingPolicy;
}

test("every generation that names a drawing wallet needs the exact 0032 in its release", async () => {
  const check = (generation: number, plan: Row[], inventory = plan, wallet_: string | undefined = wallet, template = false) => {
    const r = release(plan, inventory);
    return validateWeb2PolicyFeatures(policy(generation, selection(wallet_, wallet_ && "/run/pirate/drawing.key"), template),
      { files: r.files } as never, r.bytes);
  };
  const full = pick(study, quicknet, drawing), row = full[2]!, without = full.slice(0, -1);
  const refused = /web2_drawing_migration_required/;
  for (const generation of [1, 2, 5]) for (const template of [false, true]) {
    await check(generation, full, full, wallet, template);
    await assert.rejects(check(generation, without, without, wallet, template), refused);
    await assert.rejects(check(generation, without, full, wallet, template), refused);
    await assert.rejects(check(generation, full, without, wallet, template), refused);
    for (const bad of [altered(row), { ...altered(row), sha256: row.sha256 }, { ...row, statements: ["SELECT 1;"] }])
      await assert.rejects(check(generation, [...without, bad], full, wallet, template), refused);
    await assert.rejects(check(generation, [...full, row], full, wallet, template), refused);
  }
  // Without a drawing wallet nothing is asked about 0032. Every generation needs 0030.
  const legacy = selection();
  for (const generation of [1, 2, 5]) for (const template of [false, true]) {
    const ask = (plan: Row[], inventory = plan) => {
      const r = release(plan, inventory);
      return validateWeb2PolicyFeatures(policy(generation, legacy, template), { files: r.files } as never, r.bytes);
    };
    await ask(without);
    const old = pick(study), missing: [Row[], Row[]][] = [[old, old], [old, without], [without, old]];
    for (const [plan, inventory] of missing) await assert.rejects(ask(plan, inventory), /web2_quicknet_migration_required/);
  }
});

test("an upgrade cannot add, drop or replace the drawing sender of a saved program", () => {
  const key = "/run/pirate/drawing.key";
  const legacy = selection(), held = selection(wallet, key), other = selection(otherWallet, key);
  const fresh = selection(wallet, key);
  fresh.rewards!.profile.programId = hashText("another-program");
  const recased = selection(wallet, "/run/pirate/moved.key");
  recased.rewards!.profile.programId = ("0x" + recased.rewards!.profile.programId.slice(2).toUpperCase()) as `0x${string}`;
  const boot = { artifactDigest: "0xa", sourceDigest: "0xb" };
  const paths = {
    web2_upgrade: validateFeatureContinuity,
    web2_prepare(prior: Web2RuntimeBindingPolicy, next: Web2RuntimeBindingPolicy) {
      Object.assign(next, { bootstrapArtifactDigest: boot.artifactDigest, bootstrapSourceDigest: boot.sourceDigest });
      try { validatePolicyContinuityPreStop(prior, next, { ...boot, root: next.graph.releaseRoot } as never, prior.installationId); }
      catch (error) {
        // These policies list no containers, which is checked after every feature.
        if ((error as { code?: string }).code !== "web2_prepare_container_topology_changed") throw error;
      }
    },
  };
  for (const [prefix, check] of Object.entries(paths)) {
    const code = prefix + "_drawing_sender_changed";
    for (const [before, after] of [[legacy, held], [held, legacy], [held, other]] as const) {
      assert.throws(() => check(policy(1, before), policy(2, after)), { code });
      assert.throws(() => check(policy(1, before, true), policy(2, after, true)), { code });
      assert.throws(() => check(policy(1, before), policy(2, after, true)), { code });
    }
    check(policy(1, legacy), policy(2, legacy));
    check(policy(1, held), policy(2, held));
    check(policy(1, held, true), policy(2, held, true));
    check(policy(1, held), policy(2, recased));
    check(policy(1, legacy), policy(2, fresh)); // Its schema is checked separately, above.
    check(policy(1), policy(2));
  }
});

async function host(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "drawing-key-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ["state", "release", "secrets"]) await mkdir(join(root, name), { mode: 0o700 });
  const f = installedAuthorityFixture();
  const graph = { ...f.baseGraph, releaseRoot: join(root, "release"),
    schemaPath: join(root, "release/workerd.capnp"),
    stateRoots: { ...f.baseGraph.stateRoots, database: join(root, "state") } };
  const produce = (path: string, held = wallet) =>
    buildWeb2PrivatePracticeFromPolicy(f.deployment, "a".repeat(64), selection(held, path));
  return { root, f, graph, produce, file: join(root, "secrets/drawing.key") };
}

test("a fresh setup starts with one private key file that signs for the drawing wallet only", async t => {
  const h = await host(t);
  await writeFile(h.file, testKey, { mode: 0o600 });
  const { graph } = applyWeb2PrivatePracticeToGraph(h.graph, h.produce(h.file));
  await verifyWeb2DrawingKeyCustody(graph);
  await verifyWeb2DrawingKeySelection(h.graph, selection(wallet, h.file));
  // Payouts have their own wallet and no key anywhere in the service graph.
  const { payoutWallet, operatorWallet } = h.f.profile;
  assert.equal(new Set([wallet, payoutWallet.toLowerCase(), operatorWallet.toLowerCase()]).size, 3);
  assert(!graph.secretBindings.some(b => /PAYOUT/i.test(b.name)));
  for (const taken of [payoutWallet, operatorWallet])
    assert.throws(() => h.produce(h.file, taken), { code: "reward_drawing_wallet_role" });
  // Ordinary installations hold no such key and are not asked for one.
  await verifyWeb2DrawingKeyCustody(h.graph);
  await verifyWeb2DrawingKeyCustody(applyWeb2PrivatePracticeToGraph(h.graph, h.f.produced).graph);
  await verifyWeb2DrawingKeySelection(h.graph, undefined);
  await verifyWeb2DrawingKeySelection(h.graph, selection());
});

test("a missing, exposed, linked, misplaced or wrong key file is refused without repeating it", async t => {
  const h = await host(t);
  const { graph } = applyWeb2PrivatePracticeToGraph(h.graph, h.produce(h.file));
  const refuses = async (code: string) => {
    for (const run of [() => verifyWeb2DrawingKeyCustody(graph),
      () => verifyWeb2DrawingKeySelection(h.graph, selection(wallet, h.file))])
      await assert.rejects(run(), (error: Error) => {
        assert.equal(error.message, code);
        const seen = JSON.stringify(error, Object.getOwnPropertyNames(error).filter(name => name !== "stack"));
        for (const secret of [h.root, testKey.slice(2), otherKey.slice(2)]) assert(!seen.includes(secret));
        return true;
      });
  };
  const unsafe = "web2_drawing_key_private_file_required", wrong = "web2_drawing_key_mismatch";
  await refuses(unsafe);
  for (const mode of [0o640, 0o604, 0o620]) {
    await writeFile(h.file, testKey);
    await chmod(h.file, mode);
    await refuses(unsafe);
  }
  await chmod(h.file, 0o600);
  await link(h.file, h.file + ".alias");
  await refuses(unsafe);
  await rm(h.file);
  await symlink(h.file + ".alias", h.file);
  await refuses(unsafe);
  await rm(h.file);
  for (const [content, code] of [[otherKey, wrong], ["", wrong], [testKey.slice(2), wrong], ["0x" + "0".repeat(64), wrong],
    [testKey.slice(0, -1) + "\n", wrong], [testKey + "\n", unsafe]] as const) {
    await writeFile(h.file, content, { mode: 0o600 });
    await refuses(code);
  }
  // Captured and published roots never hold the key, whether by plan or on disk.
  for (const inside of ["state/drawing.key", "state/a/../drawing.key", "release/drawing.key"]) {
    const path = h.root + "/" + inside;
    assert.throws(() => applyWeb2PrivatePracticeToGraph(h.graph, h.produce(join(path))), /web2_drawing_key_location_refused/);
    await assert.rejects(verifyWeb2DrawingKeySelection(h.graph, selection(wallet, path)), /web2_drawing_key_location_refused/);
  }
  const twice = structuredClone(graph);
  twice.secretBindings.push({ name: "DRAWING_SIGNER_PRIVATE_KEY", path: h.file });
  await assert.rejects(verifyWeb2DrawingKeyCustody(twice), /web2_drawing_key_conflict/);
  const none = { ...graph, secretBindings: graph.secretBindings.filter(b => b.name !== "DRAWING_SIGNER_PRIVATE_KEY") };
  await assert.rejects(verifyWeb2DrawingKeyCustody(none), /web2_drawing_key_conflict/);
});
