// Diagnostic only. Never merge. The real guard must reject BOTH originals.
// Only the fixture below can enter this comparison. No package writer or deployment.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { version } from "esbuild";
import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { preparedDeliveryModule } from "../harness/managed-configuration-delivery.ts";
import {
  buildManagedWeb2DeliveryModules, buildManagedWeb2WorkerBundle,
  MANAGED_WEB2_WORKER_ENTRIES, type ManagedWeb2WorkerKind as Kind,
} from "../harness/managed-package.ts";
import {
  hashWorkerSources, loadWorkerBuild, saveWorkerBuild, workerSources,
} from "../harness/managed-worker-prebundle.ts";
import { managedMigrations } from "../harness/package-migrations.ts";
import { canonical } from "../packages/community/common.ts";

const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const refused = { message: "reviewed_application_bundle_changed" };
const guard = "harness/managed-configuration-delivery.ts";
const publishing = {
  schema: "pirate.managed-publishing-service/1", origin: "https://fixture.invalid",
  journal: { epoch: "0x" + "1".repeat(64), restoreAnchorSha256: "0x" + "2".repeat(64) },
  registrations: [], disabledAdmissionReferences: [],
};
const recognition = { schema: "pirate.shared-recognition-service/1", fixture: true };
const proposals = {
  publishing: {
    metafile: "b4b532f215cdccffc666bf124d3c03e715ec340f76e31e825cddf35eec2a90b0",
    bytes: 965132, local: "Jst", stale: "zst", path: "worker/worker.mjs",
    original: "9f13a867257196ba538284091daf7ff2773f9ab6ff33af97eabce9a05183ddb0",
    configuration: "0xbe7abb40986e355ec31101ed57335b66f539c79ec5d6469391a7ba00edf28ec2",
    names: ["default", "operatorSigningClosure", "operatorSigningClosureSha256"],
  },
  recognition: {
    metafile: "5aab54db9204404a36bef3b9e3d6c2ed85d5dbdb493aefbdc99daecd72d327d2",
    bytes: 749363, local: "tme", stale: "dpe", path: "worker/recognition.mjs",
    original: "95bdcd0c3c0c127764b17a82eb377de9a429c18c0a5e03392d436e29d112f51f",
    configuration: "0x68561b0b8f2d2780b3a071eb95def1d330bcc51ebe186af8affe6d8dd0fd21a6",
    names: ["default", "recognitionWorker"],
  },
};

function fixture(kind: Kind, original: string, local: string) {
  const expected = proposals[kind];
  assert(sha(original) === expected.original && Buffer.byteLength(original) === expected.bytes &&
    local === expected.local, "unexpected_candidate");
  const list = /^export\{([^{}]+)\};?\s*$/.exec(original.slice(original.lastIndexOf("export{")));
  assert(list);
  const defaults = list[1]!.split(",").filter(item => item.endsWith(" as default"));
  assert.deepEqual(defaults, [local + " as default"]);
  const configuration: Record<string, string> = { MANAGED_PUBLISHING_CONFIGURATION_JSON: canonical(publishing) };
  if (kind === "recognition") configuration.RECOGNITION_CONFIGURATION_JSON = canonical(recognition);
  const digest = "0x" + sha(canonical(configuration));
  assert.equal(digest, expected.configuration);
  // Literal delivery suffix from f1309368adaa523910afc5a0e636cbdb3c3a333e, fixture local only.
  const suffix = `
;{
  const selected = Object.freeze(${JSON.stringify(configuration)});
  const bound = new WeakMap();
  function environment(env) {
    if (env.MANAGED_CONFIGURATION_DIGEST !== ${JSON.stringify(digest)}) throw new Error("managed_configuration_delivery_mismatch");
    let result = bound.get(env);
    if (result) return result;
    result = Object.create(Object.getPrototypeOf(env), Object.getOwnPropertyDescriptors(env));
    for (const [key, value] of Object.entries(selected)) {
      if (key in env) throw new Error("ambiguous_managed_configuration_delivery");
      Object.defineProperty(result, key, {value, enumerable:true});
    }
    bound.set(env, result);
    return result;
  }
  const application = ${expected.local};
  for (const event of ["fetch", "scheduled", "queue"]) {
    const originalHandler = application[event];
    if (typeof originalHandler !== "function") throw new Error("managed_application_handler_changed");
    application[event] = function(message, env, ...context) {
      return originalHandler.call(this, message, environment(env), ...context);
    };
  }
}
`;
  return { bytes: Buffer.from(original + suffix), digest, keys: Object.keys(configuration) };
}

const base = ["0001_managed.sql", "0002_release_operations.sql", "0003_owner_curated.sql", "0004_owner_budget_windows.sql"];
const migrations = [
  ...base.map(name => ["migrations/" + name, "apps/managed-moderation/migrations/" + name] as const),
  ["migrations/0005_managed_publishing_admission.sql", "packages/release/schema/managed-publishing-admission.sql"],
  ["migrations/0006_managed_publishing_admission_window_rotation.sql", "packages/release/schema/managed-publishing-admission-window-rotation.sql"],
  ["recognition-migrations/0001_shared_recognition.sql", "packages/recognition/schema.sql"],
  ["recognition-migrations/0002_recognition_operations.sql", "packages/recognition/operations-schema.sql"],
] as const;

async function compile() {
  const bundles = await Promise.all(MANAGED_WEB2_WORKER_ENTRIES.map(({entry}) => buildManagedWeb2WorkerBundle(entry)));
  const [publishing, recognition] = bundles.map((bundle, i) => {
    assert.equal(bundle.outputFiles.length, 1);
    const file = bundle.outputFiles[0]!;
    assert(Buffer.from(file.contents).equals(Buffer.from(file.text)));
    const outputs = Object.values(bundle.metafile.outputs);
    assert.equal(outputs.length, 1);
    const { kind, entry } = MANAGED_WEB2_WORKER_ENTRIES[i]!;
    assert.equal(sha(canonical(bundle.metafile)), proposals[kind].metafile);
    assert.equal(outputs[0]!.entryPoint, entry);
    assert.deepEqual([...outputs[0]!.exports].sort(), proposals[kind].names);
    return file.text;
  });
  const paths = await workerSources(bundles);
  return { publishing, recognition, sources: hashWorkerSources(paths) };
}

type Pair = Awaited<ReturnType<typeof loadWorkerBuild>>;
function checkSources(sources: Pair["sources"]) {
  const paths = Object.keys(sources).sort();
  assert.equal(paths.length, 185);
  assert(paths.includes("harness/package-migrations.ts") && paths.includes(guard));
  const current = hashWorkerSources(paths);
  for (const path of paths) assert(current[path] === sources[path], "stale_fixture_source");
  const map = Object.fromEntries(paths.map(path => [sha(path), sources[path]]));
  assert.equal(sha(JSON.stringify(map)), "109caaf01eca59b55ef067bc23fd49849f22fc0a72bff9380dce885cfb6e8025");
}

const change = (text: string) => (text[0] === "!" ? "?" : "!") + text.slice(1);

async function prebuilt(dir: string, source: Pair) {
  const path = join(dir, "workers.json");
  const { publishing, recognition, sources } = source;
  const { sha256 } = await saveWorkerBuild(path, { publishing, recognition }, Object.keys(sources));
  const bytes = await readFile(path);
  assert.equal(sha(bytes), sha256);
  await assert.rejects(loadWorkerBuild({ path, sha256: "0".repeat(64) }), { message: "install_prebundle_changed" });
  const loaded = await loadWorkerBuild({ path, sha256 });
  assert(canonical(loaded) === canonical(source));
  for (const target of ["publishing", "recognition", "guard"] as const) {
    const modified = JSON.parse(bytes.toString("utf8"));
    if (target === "guard") modified.sourceHashes[guard] = "0x" + "0".repeat(64);
    else modified.workers[target] = change(loaded[target]);
    const altered = JSON.stringify(modified) + "\n";
    const copy = join(dir, target + ".json");
    await writeFile(copy, altered, { mode: 0o600, flag: "wx" });
    const next = await loadWorkerBuild({ path: copy, sha256: sha(altered) });
    if (target === "guard") assert.throws(() => checkSources(next.sources), /stale_fixture_source/);
    else {
      assert.throws(() => prepare(target, next[target]), refused);
      assert.throws(() => fixture(target, next[target], proposals[target].local), /unexpected_candidate/);
    }
  }
  return { loaded, sha256 };
}

function prepare(kind: Kind, text: string) {
  return preparedDeliveryModule(text, kind, publishing, recognition);
}

async function dispatch(dir: string, kind: Kind, projection: ReturnType<typeof fixture>) {
  const file = join(dir, kind + ".mjs");
  await writeFile(file, projection.bytes, { mode: 0o600, flag: "wx" });
  assert((await readFile(file)).equals(projection.bytes));
  const url = pathToFileURL(file).href;
  const loaded = await import(url);
  assert.deepEqual(Object.keys(loaded).sort(), proposals[kind].names);
  const app = loaded.default;
  const env = {
    MANAGED_CONFIGURATION_DIGEST: projection.digest, SERVICE_CONFIGURATION_TRUST_JSON: "{}",
    MANAGED_PUBLISHING_PROFILE: "managed-web2",
  };
  for (const event of ["fetch", "queue", "scheduled"]) {
    assert.equal(typeof app[event], "function");
    const call = (bindings: object) => app[event](undefined, bindings);
    assert.throws(() => call({ ...env, MANAGED_CONFIGURATION_DIGEST: "wrong" }),
      { message: "managed_configuration_delivery_mismatch" });
    for (const key of projection.keys)
      assert.throws(() => call({ ...env, [key]: "" }), { message: "ambiguous_managed_configuration_delivery" });
  }

  // A second import and a reopened journal must give the same decisions.
  const db = join(dir, "journal.sqlite");
  for (const restart of [false, true]) {
    const handler = restart ? (await import(url + "?restart")).default : app;
    if (restart) assert.notEqual(handler, app);
    if (kind === "publishing") {
      const DB = openSqliteD1(db);
      try {
        if (!restart) {
          for (const [name, path] of migrations)
            if (name.startsWith("migrations/")) await DB.exec(await readFile(path, "utf8"));
          await DB.prepare("INSERT INTO managed_publishing_installation VALUES (?,?,?)")
            .bind(publishing.origin, publishing.journal.epoch, publishing.journal.restoreAnchorSha256).run();
        }
        const bindings = Object.freeze({ ...env, DB });
        const response = await handler.fetch(new Request(publishing.origin + "/health"), bindings);
        assert.equal(response.status, 403);
        assert.deepEqual(await response.json(), { error: "managed_scoped_health_required" });
        const retries: unknown[] = [];
        const message = { body: { admissionId: "0x" + "3".repeat(64) }, retry: (value: unknown) => retries.push(value) };
        await handler.queue({ messages: [message] }, bindings);
        assert.deepEqual(retries, [{ delaySeconds: 60 }]);
        await handler.scheduled({}, bindings);
        if (restart) {
          await DB.exec("DELETE FROM managed_publishing_installation");
          await assert.rejects(handler.scheduled({}, bindings), { message: "managed_installation_unqualified" });
        }
        for (const key of projection.keys) assert(!(key in bindings));
      } finally { DB.close(); }
    } else {
      // The embedded unsigned object reaches the real record validator. No trust material.
      const bindings = Object.freeze({ ...env });
      const response = await handler.fetch(new Request(publishing.origin + "/v1/reservations/status"), bindings);
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { error: "recognition_configuration_unavailable" });
      const body = { kind: "recording", recordingId: "0x" + "4".repeat(64) };
      await assert.rejects(handler.queue({ messages: [{ body }] }, bindings), { message: "invalid_fields" });
      await assert.rejects(handler.scheduled({}, bindings), { message: "invalid_fields" });
      await assert.rejects(handler.queue({ messages: [{ body: { ...body, recordingId: "" } }] }, bindings),
        { message: "invalid_recognition_wake" });
      for (const key of projection.keys) assert(!(key in bindings));
    }
  }
}

async function comparePackage(dir: string, pair: Pair) {
  checkSources(pair.sources);
  assert.deepEqual(managedMigrations(true), base);
  const paths = [...new Set([
    ...Object.keys(pair.sources), ...migrations.map(([, path]) => path),
    "apps/managed-moderation/alchemy.run.ts", "apps/managed-moderation/encrypted-state.ts",
    "apps/managed-moderation/protected-data.ts", "apps/managed-moderation/package.json",
    "apps/managed-moderation/package-lock.json", "docs/self-hosting/managed-first-song-services.md",
  ])].sort();
  const sourceHashes = hashWorkerSources(paths);
  for (const path of paths) {
    assert.equal(sourceHashes[path], "0x" + sha(await readFile(path)));
    if (Object.hasOwn(pair.sources, path)) assert.equal(sourceHashes[path], pair.sources[path]);
  }
  const modules = [], bundles = [];
  for (const { kind } of MANAGED_WEB2_WORKER_ENTRIES) {
    const original = pair[kind], expected = proposals[kind];
    assert.throws(() => prepare(kind, original), refused);
    for (const altered of [change(original), original + "\n"]) {
      assert.throws(() => prepare(kind, altered), refused);
      assert.throws(() => fixture(kind, altered, expected.local), /unexpected_candidate/);
    }
    assert.throws(() => fixture(kind, original, expected.stale), /unexpected_candidate/);
    const projected = fixture(kind, original, expected.local);
    assert(projected.bytes.subarray(0, expected.bytes).equals(Buffer.from(original)));
    await dispatch(dir, kind, projected);
    modules.push(projected.bytes);
    bundles.push({ kind, path: expected.path, original: sha(original), originalBytes: Buffer.byteLength(original),
      local: expected.local, names: expected.names, configuration: projected.digest,
      bytes: projected.bytes.length, wrapped: sha(projected.bytes) });
  }
  const sql = await Promise.all(migrations.map(([, path]) => readFile(path)));
  const ledger = migrations.map(([name], i) => ({ name, sha256: sha(sql[i]!) }));
  assert.equal(sha(canonical(ledger)), "00ce5fb0f998b1199ecf96f2a156f5c864405a550010efbb546ac80b56ed0a66");
  const profile = canonical({ schema: "test-only-worker-comparison/1", sourceHashes, ledger, bundles,
    publishing, recognition, compatibilityDate: "2026-11-15" });
  return { profile, modules, sql, evidence: { bundles, sources: paths.length, guard: sourceHashes[guard],
    sourceMap: sha(canonical(sourceHashes)), migrations: sha(canonical(ledger)), fixtureProfile: sha(profile) } };
}

test("isolated Worker fixture packages agree while production refuses both originals", { timeout: 150_000 }, async t => {
  assert.equal(version, "0.28.2");
  assert.deepEqual(MANAGED_WEB2_WORKER_ENTRIES.map(item => item.kind), ["publishing", "recognition"]);
  await assert.rejects(buildManagedWeb2DeliveryModules(publishing, recognition), refused);
  const dir = await mkdtemp(join(tmpdir(), "worker-comparison-"));
  try {
    const fresh = await comparePackage(await mkdtemp(join(dir, "fresh-")), await compile());
    const saved = await prebuilt(dir, await compile());
    const reloaded = await comparePackage(await mkdtemp(join(dir, "prebuilt-")), saved.loaded);
    assert(fresh.profile === reloaded.profile);
    assert.equal(fresh.modules.length, 2);
    for (const [i, bytes] of fresh.modules.entries()) assert(bytes.equals(reloaded.modules[i]!));
    for (const [i, bytes] of fresh.sql.entries()) assert(bytes.equals(reloaded.sql[i]!));
    t.diagnostic("worker-fixture-v1 " + canonical({ ...fresh.evidence, prebundle: saved.sha256,
      node: process.version, esbuild: version, production: "refused-both" }));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
