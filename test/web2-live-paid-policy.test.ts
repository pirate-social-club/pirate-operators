import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { inspectInstalledLiveReadiness } from "../deploy/linux/web2-live-preflight.ts";
import { requireLiveContinuity, validateLiveTarget, applyWeb2LiveToGraph, validateWeb2LivePolicy, verifyWeb2LiveSecretCustody, liveUpgradeOrigins, type Web2LivePolicySelection } from "../deploy/linux/web2-live-release.ts";
import { validateWeb2PolicyFeatures, type Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";

const base = {
  schema: "pirate.web2-live-policy/1", enabled: true,
  hostWallet: "0x" + "11".repeat(20), swarmNodeUrl: "https://writer.example",
  swarmGatewayUrl: "https://gateway.example", feedKeyFile: "/run/live/feed",
  paidOwner: "0x" + "22".repeat(20), gnosisRpcUrls: ["https://left.example", "https://right.example"],
} as const;
const graph = () => ({
  stateRoots: {}, requiredRoles: [], applicationBindings: [], actors: [], secretBindings: [],
  maintenanceConfiguration: { intervalSeconds: 60 },
  allowedOrigins: [base.swarmNodeUrl, ...base.gnosisRpcUrls],
});
const policy = () => ({
  generation: 1, graph: graph(), live: { ...base }, target: {},
} as unknown as Web2RuntimeBindingPolicy);

test("remote Live exposes only the selected paid owner and independent readers in a fresh signed graph", async t => {
  const dir = await mkdtemp(join(tmpdir(), "remote-live-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const feedKeyFile = join(dir, "feed");
  const nodeAuthTokenFile = join(dir, "writer-token");
  await writeFile(feedKeyFile, "0x" + "33".repeat(32), { mode: 0o600 });
  await writeFile(nodeAuthTokenFile, "synthetic-writer", { mode: 0o600 });
  const paid = { ...base, feedKeyFile, nodeAuthTokenFile } satisfies Web2LivePolicySelection;
  const g = { ...policy().graph, directoryRuntimeBinding: "{}" };
  const { graph: live, liveEnabled } = applyWeb2LiveToGraph(g, paid);
  assert.equal(liveEnabled, true);
  assert.deepEqual(g.applicationBindings, []);
  assert.deepEqual(Object.fromEntries(live.applicationBindings.map(x => [x.name, x.text])), {
    LIVE_HOST_WALLET: base.hostWallet, LIVE_SWARM_NODE_URL: base.swarmNodeUrl,
    LIVE_SWARM_GATEWAY_URL: base.swarmGatewayUrl, LIVE_PAID_OWNER: base.paidOwner,
    LIVE_PAID_RPC_A: base.gnosisRpcUrls[0], LIVE_PAID_RPC_B: base.gnosisRpcUrls[1],
  });
  await verifyWeb2LiveSecretCustody(live);
  for (const o of base.gnosisRpcUrls) {
    const missing = { ...g, allowedOrigins: g.allowedOrigins.filter(i => i !== o) };
    assert.throws(() => applyWeb2LiveToGraph(missing, paid), /live.*origin/);
    await assert.rejects(verifyWeb2LiveSecretCustody({ ...live, allowedOrigins: missing.allowedOrigins }), /live.*origin/);
  }
  const mixed = structuredClone(live);
  mixed.applicationBindings.push({ name: "LIVE_SWARM_POSTAGE_BATCH_ID", text: "44".repeat(32) });
  await assert.rejects(verifyWeb2LiveSecretCustody(mixed), /web2_live_/);
  assert.throws(() => liveUpgradeOrigins({ ...policy(), live: undefined }, paid), /web2_live_/);
  for (const change of [
    { postageBatchId: "55".repeat(32) }, { postageBatchId: undefined },
    { paidOwner: base.hostWallet }, { paidOwner: "0x" + "00".repeat(20) },
    { paidOwner: undefined }, { gnosisRpcUrls: undefined }, { gnosisRpcUrls: [] },
    { gnosisRpcUrls: ["https://left.example", "https://left.example/path"] },
    { gnosisRpcUrls: ["https://left.example", "https://writer.example"] },
    { gnosisRpcUrls: ["https://left.example", "http://right.example"] },
    { gnosisRpcUrls: ["https://left.example", "https://right.example?key=x"] },
    { gnosisRpcUrls: ["https://left.example", "https://right.example", "https://other.example"] },
  ]) assert.throws(() => validateWeb2LivePolicy({ ...base, ...change } as unknown as Web2LivePolicySelection), /web2_live_/);
});

test("the signed graph must explicitly allow the paid writer before signing", () => {
  const missing = policy();
  missing.graph.allowedOrigins = [...base.gnosisRpcUrls];
  assert.throws(() => validateLiveTarget(missing), /web2_live_selection_origin/);
});

test("a successor cannot silently replace a paid writer with a fixed batch", () => {
  const prior = policy();
  const { paidOwner: _, gnosisRpcUrls: __, ...fixed } = base;
  const next = { ...policy(), generation: 2, live: { ...fixed, postageBatchId: "55".repeat(32) } };
  assert.throws(() => requireLiveContinuity(prior, next), /web2_live_paid_fresh_only/);
});

type Row = { name: string; sql: string; sha256: string; statements: string[] };
const hash = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
function plans(): Row[] {
  const rows: Row[] = JSON.parse(execFileSync("python3", [
    "-IB", "deploy/linux/split-migrations.py", "apps/community-wizard/infra/migrations",
    JSON.stringify(["0028_study_grader_v5.sql", "0029_live.sql", "0030_quicknet.sql", "0031_live_paid_orders.sql"]),
  ], { encoding: "utf8" }));
  return rows;
}

test("installed paid readiness checks the actual executable plan and matching release inventory", async t => {
  const dir = await mkdtemp(join(tmpdir(), "live-plan-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const feedKeyFile = join(dir, "key");
  const migrationPlanFile = join(dir, "plan.json");
  const releaseManifestFile = join(dir, "manifest.json");
  const graphFile = join(dir, "graph.json");
  await writeFile(feedKeyFile, "0x" + "33".repeat(32), { mode: 0o600 });
  const g = applyWeb2LiveToGraph({ ...policy().graph, directoryRuntimeBinding: "{}", migrationPlanFile }, { ...base, feedKeyFile }).graph;
  await writeFile(graphFile, JSON.stringify(g));
  const all = plans();
  const write = async (rows: Row[], inventory = rows) => {
    const bytes = JSON.stringify({ schema: "pirate.linux-migration-plan/1", migrations: rows });
    await writeFile(migrationPlanFile, bytes);
    const files = Object.fromEntries(inventory.map(row => ["sql/" + row.name, row.sha256]));
    await writeFile(releaseManifestFile, JSON.stringify({ files: { ...files, "migration-plan.json": hash(bytes) } }));
    return inspectInstalledLiveReadiness({ graphFile, releaseManifestFile });
  };
  for (const rows of [all, all.filter(row => !row.name.startsWith("0030"))]) {
    const valid = await write(rows);
    assert.equal(valid.ok, true);
    const missing = rows.slice(0, -1);
    for (const bad of [await write(missing), await write(rows, missing), await write(missing, rows),
      await write([...missing, { ...all[3], statements: ["SELECT 1;"] }])]) {
      assert.equal(bad.migrations.ok, false);
      assert.equal(bad.ok, false);
    }
    await write(rows);
    await writeFile(migrationPlanFile, "[]");
    assert.equal((await inspectInstalledLiveReadiness({ graphFile, releaseManifestFile })).ok, false);
  }
});

test("paid selection requires the executable paid order ledger with or without Quicknet", async () => {
  const rows = plans();
  function check(plan: Row[], inventory = plan, p = policy()) {
    const data = Buffer.from(JSON.stringify({ schema: "pirate.linux-migration-plan/1", migrations: plan }));
    const files = Object.fromEntries(inventory.map(row => ["sql/" + row.name, row.sha256]));
    files["migration-plan.json"] = hash(data);
    return validateWeb2PolicyFeatures(p, { files } as never, data);
  }
  const [study, live, quick, paid] = rows;
  for (const candidate of [[study, live, paid], rows]) {
    await check(candidate);
    await assert.rejects(check(candidate.slice(0,-1), candidate), /web2_live_paid/);
    await assert.rejects(check(candidate, candidate.slice(0,-1)), /web2_live_paid/);
    const late = policy();
    late.generation = 2;
    await assert.rejects(check(candidate, candidate, late), /web2_live_paid/);
    const slow = policy();
    slow.graph.maintenanceConfiguration = { ...slow.graph.maintenanceConfiguration!, intervalSeconds: 300 };
    await assert.rejects(check(candidate, candidate, slow), /web2_live_paid/);
  }
  for (const invalid of [
    [study, live, quick, quick, paid], [study, live, paid, quick],
    [study, live, { ...paid, sql: "SELECT 1;", sha256: hash("SELECT 1;"), statements: ["SELECT 1;"] }],
    [study, live, { ...paid, statements: [paid.sql.slice(0,1), paid.sql.slice(1)] }],
    [study, live, { ...paid, statements: ["SELECT 1;"] }],
  ]) await assert.rejects(check(invalid), /web2_live_paid/);
});
