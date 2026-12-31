import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { Miniflare, Response as LocalResponse } from "miniflare";
import { renderFullNativeConfig, type NativeGraph } from "../deploy/linux/full-native-config.ts";
import { checkCollectorLoaded, expectedCollectorLoaded, renderWeb2Boot } from "../deploy/linux/web2-launch.ts";
import { signRecord } from "../deploy/linux/installed-records.ts";
import { nativeCanonical } from "../packages/community/native-business-binding.ts";
import { collectorLoaded } from "../services/linux-community.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

// A later file, a second embed, a previous generation or even the right
// activation with different whitespace cannot identify this running worker.
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const bootId = "a".repeat(64), other = "b".repeat(64);
const url = "http://private/loaded";
test("only the initialized private service reports the application bindings and active D1 generation", async t => {
  const root = await mkdtemp(join(tmpdir(), "loaded-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixture = await web2FirstSongFixture({ nativeOriginal: true, discussionRenewal: true, discussionUpgrade: true,
    authorizationVersion: 2, evidenceDirectory: join(root, "trace") });
  t.after(fixture.close);
  const { env, nextNativeRelease, db, jobs } = fixture.application;
  const first = env.NATIVE_APPLICATION_ORIGINAL_JSON! + "\n";
  const deployment = env.COMMUNITY_DEPLOYMENT_PROFILE_JSON!, recognition = env.RECOGNITION_PROFILE_JSON!;
  const grant = env.WEB2_PUBLISHING_ACTIVATION_JSON!;
  const initial = JSON.parse(first), scope = initial.durableScope;
  const originalBoot = { original: first, upgrade: null, generation: 1, upgradeDigest: undefined };
  // A fresh installation at a later generation has its own signed original
  // and grant. There is no upgrade record or active upgrade table.
  const keys = generateKeyPairSync("ed25519");
  const trust = { keyId: "reselected", spki: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64") };
  const sign = (body: unknown) => signRecord(body, trust, keys.privateKey.export({ type: "pkcs8", format: "der" }));
  const reselected = nativeCanonical({ ...initial, trust, record: sign({ ...initial.record.body, generation: 2 }),
    release: sign(initial.release.body) }) + "\n";
  const laterGrant = nativeCanonical(sign({ ...JSON.parse(grant).body, generation: 2 })) + "\n";
  const successor = nextNativeRelease! + "\n";
  const file = join(root, "web2-publishing-activation.json");
  const admission = join(root, "admission");
  const graph = {
    recognitionCollector: { generation: 1, targetDigest: other },
    installationId: initial.record.body.installationId, durableScope: scope, socket: "/run/site/control.sock", releaseRoot: "/release",
    schemaPath: "/release/workerd.capnp", stateRoots: { database: "/db", objects: "/objects", jobs: "/jobs",
      scheduler: "/scheduler", readiness: "/ready", reconciliation: "/cold" },
    applicationBindings: [{ name: "RECOGNITION_PROFILE_JSON", text: recognition },
      { name: "WEB2_PUBLISHING_ACTIVATION_JSON", file }],
    secretBindings: [], actors: [], requiredRoles: ["application"], queueConfiguration: { scope },
    maintenanceConfiguration: { scope }, directoryRuntimeBinding: deployment, allowedOrigins: [],
    listenAddress: "localhost:8443", tls: { keyFile: "/key", certificateFile: "/cert" },
    migrationPlanFile: "/migration", probePlanFile: "/probe", coldPlanFile: "/cold-plan", readbackKeyFile: "/readback",
  };
  const render = (g: NativeGraph, mode: "serve" | "initialize" | "cold-reconcile", practice?: string | null,
    upgrade?: string) => renderFullNativeConfig(g, mode, bootId, "/original", g.socket, false, false, false, false,
      upgrade && "/upgrade", undefined, undefined, undefined, practice);
  const { recognitionCollector: _, ...unselected } = graph;
  const suppressed = { ...graph, applicationBindings: graph.applicationBindings.slice(0, 1) };
  for (const mode of ["initialize", "cold-reconcile"] as const)
    assert.equal(render(graph, mode, null), render(unselected, mode));
  for (const g of [unselected, suppressed]) assert.equal(render(g, "serve", null), render(g, "serve"));
  for (const rows of [graph.applicationBindings.slice(1), ...graph.applicationBindings.map(b => [...graph.applicationBindings, b])])
    assert.throws(() => render({ ...graph, applicationBindings: rows }, "serve", null));
  assert.throws(() => render({ ...graph, secretBindings: [{ name: "COMMUNITY_DEPLOYMENT_PROFILE_JSON", path: "/shadow" }] },
    "serve", null));
  for (const g of [unselected, suppressed]) assert.equal(await expectedCollectorLoaded(g, "serve", bootId,
    originalBoot, null, admission), undefined);
  assert.equal(await expectedCollectorLoaded(graph, "initialize", bootId, originalBoot, null, admission), undefined);
  // Both peers reach the service only in a boot whose expected state was read. A server
  // whose folders cannot carry the socket still starts, and only collects nothing.
  const boot = (practiceDigest: string | null | undefined, readbackKeyFile = "/site/inputs/readback.key") =>
    renderWeb2Boot({ ...graph, readbackKeyFile, stateRoots: { ...graph.stateRoots, configuration: "/plans" } },
      { mode: "serve", bootId, socket: "/run/site/boot-abcdef/serve.sock", nativeOriginalFile: "/original", practiceDigest })
      .split('(name="COLLECTOR_AUTHORITY",service="collector-authority")').length - 1;
  assert.deepEqual([boot(null), boot(undefined), boot(null, "/site/other/readback.key")], [2, 0, 0]);
  const bundle = async (path: string) => (await build({ entryPoints: [path], bundle: true, write: false,
    platform: "browser", format: "esm", external: ["node:*", "cloudflare:workers"], logLevel: "silent" })).outputFiles[0]!.text;
  const app = await bundle("services/linux-community.ts"), startup = await bundle("deploy/linux/full-startup.worker.ts");
  const gateway = await readFile("deploy/linux/full-gateway.worker.mjs", "utf8");
  for (const release of [
    originalBoot,
    { ...originalBoot, original: reselected, generation: 2 },
    { ...originalBoot, upgrade: successor, generation: 2, upgradeDigest: sha(successor.trim()) },
  ]) {
    const { original, generation, upgrade } = release;
    const activation = original === reselected ? laterGrant : grant;
    await db.prepare("UPDATE native_application_original SET original_digest=?, original_json=? WHERE singleton=1")
      .bind(sha(original.trim()), original.trim()).run();
    if (upgrade) {
      await db.prepare("CREATE TABLE _pirate_web2_active_release(singleton INTEGER PRIMARY KEY,original_digest TEXT,generation INTEGER,upgrade_digest TEXT,release_sha256 TEXT,upgrade_json TEXT)").run();
      await db.prepare("INSERT INTO _pirate_web2_active_release VALUES(1,?,?,?,?,?)")
        .bind(sha(original.trim()), 2, sha(upgrade.trim()), JSON.parse(upgrade).releaseSha256, upgrade.trim()).run();
    }
    for (const practice of [false, true]) {
      const practiceProfile = practice ? '{"profile":"π"}' : null;
      const practiceActivationDigest = practice ? other : null, danceExpiry = practice ? "1800000000" : null;
      const selected = { ...graph, recognitionCollector: { ...graph.recognitionCollector, generation },
        applicationBindings: [...graph.applicationBindings, ...(practice ? [
          { name: "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON", text: practiceProfile! },
          { name: "WEB2_DANCE_OWNER_CONTEXT_EXPIRES_AT", text: danceExpiry! }] : [])] };
      const digest = sha(JSON.stringify(["pirate.linux-collector-loaded/1", bootId, generation, original, upgrade,
        deployment, activation, recognition, practiceProfile, danceExpiry, practiceActivationDigest]));
      const expected = JSON.stringify({ bootId, digest });
      await writeFile(file, activation, { mode: 0o600 });
      const capture = (candidate: Parameters<typeof expectedCollectorLoaded>[3] = release) =>
        expectedCollectorLoaded(selected, "serve", bootId, candidate, practiceActivationDigest, admission);
      assert.equal(await capture(), expected);
      for (const changed of [
        { ...release, generation: generation + 1 },
        { ...release, generation: 0 },
        { ...release, upgrade: upgrade ? null : successor },
        { ...release, upgradeDigest: upgrade ? undefined : sha(successor.trim()) },
        { ...release, upgradeDigest: other },
        { ...release, upgrade: successor, upgradeDigest: sha(successor.trim()), generation: 3 },
        { ...release, upgrade: null, upgradeDigest: undefined, generation: 3 },
      ]) await assert.rejects(capture(changed), /collector_loaded_invalid/);
      await assert.rejects(expectedCollectorLoaded(selected, "serve", bootId, release, practice ? null : other, admission),
        /collector_loaded_invalid/);
      const changedGrant = JSON.parse(activation);
      changedGrant.body.attachment.selection.grant.expiresAt++;
      await writeFile(file, JSON.stringify(changedGrant));
      await assert.rejects(capture(), /collector_loaded_invalid/);
      await writeFile(file, activation);
      const config = render(selected, "serve", practiceActivationDigest, upgrade ?? undefined);
      // Use the rendered service designator and text bindings as Miniflare inputs.
      const worker = (name: string) => config.split('(name="' + name + '",worker=(')[1]!.split("globalOutbound=")[0]!;
      const texts = (name: string): Record<string, string> => Object.fromEntries(Array.from(worker(name)
        .matchAll(/\(name="([A-Z][A-Z0-9_]*)",text=("(?:[^"\\]|\\.)*")\)/g), m => [m[1]!, JSON.parse(m[2]!)]));
      const [, binding, name, entrypoint] = worker("startup")
        .match(/\(name="([A-Z][A-Z0-9_]*)",service=\(name="([^"]+)",entrypoint="([^"]+)"\)\)/)!;
      const loaded: Record<string, string> = { ...texts("application"), NATIVE_APPLICATION_ORIGINAL_JSON: original,
        WEB2_PUBLISHING_ACTIVATION_JSON: await readFile(file, "utf8") };
      if (upgrade) loaded.NATIVE_APPLICATION_UPGRADE_JSON = upgrade;
      assert.equal(loaded.WEB2_DANCE_OWNER_CONTEXT_EXPIRES_AT, danceExpiry ?? undefined);
      assert.equal(loaded.COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON, practiceProfile ?? undefined);
      assert.equal(loaded.COMMUNITY_DEPLOYMENT_PROFILE_JSON, deployment);
      assert.equal(loaded.RECOGNITION_PROFILE_JSON, recognition);
      const answer = (change: Record<string, string | undefined> = {}, request = new Request(url)) =>
        collectorLoaded.fetch(request, { ...env, COMMUNITY_DEPLOYMENT_PROFILE_JSON: deployment, ...loaded, ...change });
      assert.equal(await (await answer()).text(), expected);
      const paired = '{"field": "\uD834\uDD1E"}\n';
      const pairedDigest = sha(JSON.stringify(["pirate.linux-collector-loaded/1", bootId, generation, original, upgrade,
        deployment, activation, paired, practiceProfile, danceExpiry, practiceActivationDigest]));
      assert.equal(await (await answer({ RECOGNITION_PROFILE_JSON: paired })).text(),
        JSON.stringify({ bootId, digest: pairedDigest }));
      assert.equal((await answer({ NATIVE_APPLICATION_UPGRADE_JSON: upgrade ? undefined : successor })).status, 503);
      if (practice) {
        assert.equal((await answer({ COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: undefined })).status, 503);
        assert.notEqual(await (await answer({ WEB2_DANCE_OWNER_CONTEXT_EXPIRES_AT: "1800000001" })).text(), expected);
      }
      for (const field of ["NATIVE_APPLICATION_ORIGINAL_JSON", "NATIVE_APPLICATION_UPGRADE_JSON",
        "WEB2_PUBLISHING_ACTIVATION_JSON", "COMMUNITY_DEPLOYMENT_PROFILE_JSON", "RECOGNITION_PROFILE_JSON",
        "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON", "WEB2_DANCE_OWNER_CONTEXT_EXPIRES_AT"]) {
        const value = loaded[field];
        if (value) assert.notEqual(await (await answer({ [field]: value + " " })).text(), expected);
      }
      assert.notEqual(await (await answer({ NATIVE_COLLECTOR_JSON: JSON.stringify({
        bootId: other, practiceActivationDigest }) })).text(), expected);
      if (practice) assert.notEqual(await (await answer({ NATIVE_COLLECTOR_JSON: JSON.stringify({
        bootId, practiceActivationDigest: bootId }) })).text(), expected);
      for (const change of [{ NATIVE_COLLECTOR_JSON: undefined }, { RECOGNITION_PROFILE_JSON: "" },
        { RECOGNITION_PROFILE_JSON: '{"field": "\uD834"}\n' }, { RECOGNITION_PROFILE_JSON: '{"field": "\uDD1E"}\n' },
        { WEB2_PUBLISHING_ACTIVATION_JSON: undefined }, { RECOGNITION_PROFILE_JSON: JSON.stringify({ field: "π".repeat(600000) }) },
        { NATIVE_COLLECTOR_JSON: JSON.stringify({ bootId, practiceActivationDigest, extra: 1 }) }]) {
        const refused = await answer(change);
        assert.equal(refused.status, 503);
        assert.equal(await refused.text(), "");
      }
      const options = { modules: true as const, compatibilityDate: "2026-08-06", compatibilityFlags: ["nodejs_compat"] };
      const runtime = new Miniflare({ cf: false, workers: [
        // Keep the Miniflare HTTP proxy's extra headers out of the private request.
        { ...options, name: "driver", serviceBindings: { PRIVATE: "startup" }, script: `
          export default { fetch(r, env) {
            const headers = r.headers.has("x-boot-id") ? { "x-boot-id": r.headers.get("x-boot-id") } : {};
            return env.PRIVATE.fetch(r.url, { method: r.method, headers, body: r.body });
          } };` },
        { ...options, name: "startup", script: startup, bindings: texts("startup"), durableObjects: { BOOT_STATE: "BootAdmission" },
          serviceBindings: { [binding!]: { name: name!, entrypoint: entrypoint! },
            QUEUE: async () => LocalResponse.json({ backlogCount: 0, backlogBytes: 0, deadCount: 0, retainedBytes: 0 }),
            SCHEDULER: async () => LocalResponse.json({ tick: "t", scheduledAt: 1, nextAt: 2, attempts: 0, inFlight: false }) } },
        { ...options, name: "application", script: app, bindings: loaded, d1Databases: ["DB"] },
        { ...options, name: "gateway", script: gateway, serviceBindings: { STARTUP: "startup", APPLICATION: "application" } },
      ] });
      try {
        const store = await runtime.getD1Database("DB", "application");
        await store.prepare("CREATE TABLE native_application_original(singleton INTEGER PRIMARY KEY,original_digest TEXT,original_json TEXT)").run();
        await store.prepare("INSERT INTO native_application_original VALUES(1,?,?)").bind(sha(original.trim()), original.trim()).run();
        if (upgrade) {
          await store.prepare("CREATE TABLE _pirate_web2_active_release(singleton INTEGER PRIMARY KEY,original_digest TEXT,generation INTEGER,upgrade_digest TEXT,release_sha256 TEXT,upgrade_json TEXT)").run();
          await store.prepare("INSERT INTO _pirate_web2_active_release VALUES(1,?,?,?,?,?)")
            .bind(sha(original.trim()), 2, sha(upgrade.trim()), JSON.parse(upgrade).releaseSha256, upgrade.trim()).run();
        }
        const privateWorker = await runtime.getWorker("driver");
        assert.equal((await privateWorker.fetch(url)).status, 503);
        const initialized = await privateWorker.fetch("http://private/initialize", { method: "POST" });
        assert.equal(initialized.status, 200);
        const prior = await initialized.text();
        await writeFile(file, "replaced");
        assert.equal(await (await privateWorker.fetch(url)).text(), expected);
        await assert.rejects(capture(), /collector_loaded_invalid/);
        assert.equal(await (await privateWorker.fetch("http://private/ready")).text(), prior);
        assert.equal((await privateWorker.fetch("http://private/collector", { method: "POST" })).status, 404);
        assert.equal((await privateWorker.fetch(url, { headers: { "x-boot-id": bootId } })).status, 404);
        assert.equal((await privateWorker.fetch(url + "?bootId=" + bootId)).status, 404);
        assert.equal((await privateWorker.fetch(url, { method: "POST", body: expected })).status, 404);
        assert.notEqual(await (await (await runtime.getWorker("gateway")).fetch(url)).text(), expected);
        await store.prepare(upgrade ? "UPDATE _pirate_web2_active_release SET generation=1" :
          "UPDATE native_application_original SET original_digest=''").run();
        const stale = await privateWorker.fetch(url);
        assert.equal(stale.status, 503);
        assert.equal(await stale.text(), "");
        assert.equal(await (await privateWorker.fetch("http://private/ready")).text(), prior);
        t.diagnostic(JSON.stringify({ generation, upgraded: !!upgrade, practice, digest }));
      } finally { await runtime.dispose(); }
    }
  }
  assert.equal(jobs.length, 0);
});

test("one private read requires the exact boot and digest with no extra bytes", async t => {
  const root = await mkdtemp(join(tmpdir(), "loaded-")), socket = join(root, "startup.sock");
  let body = "", calls = 0;
  const server = createServer((req, res) => {
    calls++;
    assert.equal(req.method, "GET");
    assert.equal(req.url, "/loaded");
    res.end(body);
  });
  await new Promise<void>(resolve => server.listen(socket, resolve));
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });
  const expected = JSON.stringify({ bootId, digest: other });
  const exited = new Promise<never>(() => {});
  body = expected;
  await checkCollectorLoaded(socket, expected, exited);
  for (body of [expected.replace(bootId, other), expected.replace(other, bootId), expected.toUpperCase(),
    "{}", expected + " ", expected + "x".repeat(1000), expected.slice(0, -1) + ',"extra":true}']) {
    const before = calls;
    await assert.rejects(checkCollectorLoaded(socket, expected, exited), /collector_loaded_mismatch/);
    assert.equal(calls, before + 1);
  }
});
