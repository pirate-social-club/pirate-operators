import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { generatePrivateKey, privateKeyToAddress } from "viem/accounts";
import { openSqliteD1 } from "../../deploy/linux/d1-sqlite.ts";
import { canonical, hashText } from "../../packages/community/common.ts";
import { primaryMigration } from "../../packages/community/hosted-enrollment-store.ts";
import worker from "../worker.ts";

const example = JSON.parse(readFileSync("central/prepare-v1.json", "utf8"));
const origin = example.policy.serviceOrigin;
const first = "a".repeat(40), second = "b".repeat(40);
const digest = "8c7a8d47c93f3f441c0aa473bc0df4be8cd8fd6864eceb7ecb7044568149b45d";
const release = (sourceHead: string) => ({ sourceHead, files: { "service-interface.json": digest } });
const now = example.now;
const url = (head: string) => origin + "/install/v1/" + head;

async function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: now * 1000 });
  const db = openSqliteD1(":memory:"), local = openSqliteD1(":memory:");
  t.after(() => { db.close(); local.close(); });
  const schema = readFileSync("packages/community/schema/hosted-enrollment.sql", "utf8");
  const migrations = [{ name: "0001_hosted_enrollment.sql", sql: schema }, primaryMigration]
    .map(({ name, sql }) => ({ name, hash: hashText(sql).slice(2) }));
  await db.exec(schema + primaryMigration.sql + `
    CREATE TABLE _cf_METADATA ( key INTEGER PRIMARY KEY, value BLOB );
    CREATE TABLE "__alchemy_migrations" ( id INTEGER PRIMARY KEY, hash text NOT NULL, created_at numeric, name text, applied_at TEXT );`);
  for (const m of migrations) await db.prepare("INSERT INTO __alchemy_migrations(hash,name,applied_at) VALUES(?,?,datetime('now'))")
    .bind(m.hash, m.name).run();
  await local.exec(readFileSync("central/availability-route/store.sql", "utf8"));
  const key = generatePrivateKey();
  const primaryPair = generateKeyPairSync("ed25519");
  const verifierId = "testnet-fixture-verifier";
  const verifierConfig = JSON.stringify({
    network: "testnet", verifierId, endpoint: "https://verifier.invalid/observe",
  });
  const verifierKeys = JSON.stringify({
    verifierId, requestKey: randomBytes(32).toString("hex"), answerKey: randomBytes(32).toString("hex"),
  });
  const configuration = canonical({
    schema: "pirate.hosted-community-runtime/1",
    schemaContext: { schema: "pirate.hosted-schema-alchemy/1", table: "__alchemy_migrations", migrations },
    policy: { ...example.policy, registrar: privateKeyToAddress(key).toLowerCase() },
    rpcUrl: "https://rpc.invalid/", configurationGateway: "https://gateway.invalid/ipfs/",
    primary: {
      keyId: "fixture",
      spki: primaryPair.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
      routes: [],
      shared: true,
    },
  });
  const env: Parameters<typeof worker.fetch>[1] = {
    DB: db as unknown as D1Database, COMMUNITIES: db as unknown as D1Database,
    NETWORK: "testnet", DAILY_SETTINGS_READS: "2", HOSTED_COMMUNITY_PROFILE: "hosted-enrollment",
    HOSTED_COMMUNITY_CONFIGURATION_JSON: configuration, HOSTED_COMMUNITY_CONFIGURATION_SHA256: hashText(configuration),
    HOSTED_REGISTRAR_PRIVATE_KEY: key, HOSTED_REGISTRAR_UNTIL: String(now + 120),
    HOSTED_PRIMARY_KEYS: JSON.stringify({
      privateKey: primaryPair.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
    }),
    INSTALLATION_VERIFIER: { async fetch() { throw Error("unexpected verifier call"); } },
    INSTALLATION_VERIFIER_CONFIG: verifierConfig,
    INSTALLATION_VERIFIER_KEYS: verifierKeys,
    INSTALL_AVAILABILITY: local as unknown as D1Database,
    INSTALL_APPROVED_RELEASES: JSON.stringify([release(first), release(second)]),
  };
  const values = { registration: "open", capacity: 1, signing: true, publishing: true, recognition: true };
  type Condition = keyof typeof values;
  const conditions = Object.keys(values) as Condition[];
  async function observe(condition: Condition, patch: object | null = {}) {
    const record = patch && JSON.stringify({
      condition, value: values[condition], chainId: 6343, serviceOrigin: origin,
      configurationSha256: hashText(configuration), serviceInterfaceSha256: digest,
      observedAt: now - 5, validUntil: now + 90, ...patch,
    });
    await local.prepare(`UPDATE install_state SET ${condition}=?`).bind(record).run();
  }
  for (const condition of conditions) await observe(condition);
  const collect = () => worker.scheduled({} as ScheduledController, env);
  const get = (head = first) => worker.fetch(new Request(url(head)), env);
  return { env, db, local, get, collect, observe, conditions };
}

async function closed(response: Response) {
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(await response.text(), "");
}

test("only a private collection opens the Worker, without consuming capacity or consulting custody on GET", async t => {
  const network = t.mock.method(globalThis, "fetch", () => { throw Error("unexpected network"); });
  const { env, get, collect, local, db } = await fixture(t);
  await closed(await get());
  await collect();
  const changes = () => Promise.all([local, db].map(store => store.prepare("SELECT total_changes()").first()));
  const before = await changes();
  const changed = { ...env };
  let reads = 0;
  for (const secret of ["HOSTED_REGISTRAR_PRIVATE_KEY", "HOSTED_PRIMARY_KEYS", "INSTALLATION_VERIFIER_KEYS"] as const) {
    Object.defineProperty(env, secret, { get() { reads++; throw Error("private"); } });
  }
  for (const sourceHead of [first, second, first]) {
    const r = await get(sourceHead);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.deepEqual(await r.json(), { ready: true, sourceHead, chainId: 6343, serviceInterfaceSha256: digest });
  }
  assert.equal(reads, 0);
  assert.deepEqual(await changes(), before);
  await closed(await get("c".repeat(40)));
  for (const request of [new Request(url(first) + "?ready=true"), new Request(url(first), { method: "POST" }),
    new Request(url(first), { headers: { authorization: "untrusted" } })])
    assert.equal((await worker.fetch(request, env)).status, 404);
  for (const change of [
    { NETWORK: "mainnet" }, { HOSTED_REGISTRAR_UNTIL: String(now + 121) },
    { HOSTED_REGISTRAR_UNTIL: undefined }, { HOSTED_COMMUNITY_CONFIGURATION_JSON: "{}" },
    { INSTALL_AVAILABILITY: undefined }, { INSTALL_APPROVED_RELEASES: undefined },
    { INSTALL_APPROVED_RELEASES: JSON.stringify([release(first), { ...release(first), files: {} }]) },
    { INSTALL_APPROVED_RELEASES: JSON.stringify([release(first), release(first)]) },
    { INSTALLATION_VERIFIER: undefined }, { INSTALLATION_VERIFIER_CONFIG: undefined },
    { INSTALLATION_VERIFIER_CONFIG: JSON.stringify({ network: "mainnet", verifierId: "testnet-fixture-verifier", endpoint: "https://verifier.invalid/observe" }) },
    { INSTALLATION_VERIFIER_KEYS: undefined }, { HOSTED_PRIMARY_KEYS: undefined },
  ]) await closed(await worker.fetch(new Request(url(first)), { ...changed, ...change }));
  // Incomplete or mismatched verifier/primary secrets must also prevent scheduled refresh.
  for (const broken of [
    { INSTALLATION_VERIFIER: undefined },
    { INSTALLATION_VERIFIER_KEYS: JSON.stringify({ verifierId: "wrong-id", requestKey: "a".repeat(64), answerKey: "b".repeat(64) }) },
    { INSTALLATION_VERIFIER_KEYS: JSON.stringify({ verifierId: "testnet-fixture-verifier", requestKey: "a".repeat(64), answerKey: "a".repeat(64) }) },
    { HOSTED_PRIMARY_KEYS: JSON.stringify({ privateKey: generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "der" }).toString("base64") }) },
  ]) {
    const brokenEnv = { ...changed, ...broken };
    await worker.scheduled({} as ScheduledController, brokenEnv);
    await closed(await worker.fetch(new Request(url(first)), brokenEnv));
  }
  await worker.scheduled({} as ScheduledController, changed);
  assert.equal((await worker.fetch(new Request(url(first)), changed)).status, 200);
  assert.equal(network.mock.callCount(), 0);
  await local.exec("DROP TABLE install_state");
  await closed(await get());
});

test("one missing, foreign, expired or failed observation invalidates the whole snapshot", async t => {
  const { get, collect, conditions, observe } = await fixture(t);
  for (const condition of conditions) {
    await collect();
    assert.equal((await get()).status, 200);
    for (const patch of [null, { value: condition === "capacity" ? 0 : false }, { condition: "unknown" },
      { observedAt: now - 60 }, { observedAt: now + 1 }, { validUntil: now }, { chainId: 1 },
      { configurationSha256: "0x" + "1".repeat(64) }, { serviceOrigin: "https://foreign.invalid" },
      { serviceInterfaceSha256: "f".repeat(64) }]) {
      await observe(condition, patch);
      await closed(await get());
      await collect();
      await closed(await get());
    }
    await observe(condition);
  }
  const pending = collect();
  await observe("capacity", { value: 0.5 });
  await pending;
  await closed(await get());
  await collect();
  await closed(await get());
});

test("refresh preserves the oldest observation, earliest expiry and actual registrar window", async t => {
  const { env, collect, get, observe } = await fixture(t);
  await observe("capacity", { observedAt: now - 59 });
  await collect();
  assert.equal((await get()).status, 200);
  t.mock.timers.tick(1000);
  await collect();
  await closed(await get());
  await observe("capacity", { validUntil: now + 2 });
  await collect();
  assert.equal((await get()).status, 200);
  t.mock.timers.tick(1000);
  await closed(await get());
  await observe("capacity");
  env.HOSTED_REGISTRAR_UNTIL = String(now + 3);
  await collect();
  assert.equal((await get()).status, 200);
  t.mock.timers.tick(1000);
  await closed(await get());
});

test("saved preparation readiness is independent and a disarmed registrar cannot refresh success", async t => {
  const { env, db, collect, get } = await fixture(t);
  const { enrollmentId, expiresAt, typedData: { message } } = example.reply;
  const { profile, config, uri, noticeSha256 } = example.request;
  const { registrar, registrarRevision } = example.policy;
  const body = { schema: example.reply.schema, id: enrollmentId, expiresAt, policyHash: message.policyHash,
    noticeSha256, inviteId: null, allowanceId: null,
    plan: { profile, config, uri, registrar, registrarRevision, commitment: message.registrationCommitment } };
  await db.prepare("INSERT INTO hosted_preparations(id,request_hash,body,policy) VALUES(?,?,?,?)")
    .bind(enrollmentId, enrollmentId, canonical(body), canonical(example.policy)).run();
  const post = async () => (await worker.fetch(new Request(origin + "/readiness", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ enrollmentId }),
  }), env)).json();
  const reply = { schema: "pirate.hosted-enrollment-readiness/1", enrollmentId };
  assert.deepEqual(await post(), { ...reply, registration: "open" });
  await closed(await get());
  await collect();
  assert.equal((await get()).status, 200);
  const saved = env.HOSTED_REGISTRAR_PRIVATE_KEY;
  delete env.HOSTED_REGISTRAR_PRIVATE_KEY;
  await closed(await get());
  await collect();
  env.HOSTED_REGISTRAR_PRIVATE_KEY = saved;
  await closed(await get());
  delete env.HOSTED_REGISTRAR_PRIVATE_KEY;
  await closed(await get());
  assert.deepEqual(await post(), { ...reply, registration: "closed" });
});

test("installer parses both Worker releases and refuses withdrawal, outage and partial evidence", {
  skip: !process.env.INSTALL_BOOTSTRAP && "set INSTALL_BOOTSTRAP to a reviewed bootstrap.py",
}, async t => {
  const { env, collect, get, observe } = await fixture(t);
  const replies: unknown[] = [];
  async function capture(head: string, expected: number) {
    const r = await get(head);
    assert.equal(r.status, expected);
    replies.push([url(head), head, expected, await r.text()]);
  }
  await collect();
  await capture(first, 200);
  await capture(second, 200);
  env.INSTALL_APPROVED_RELEASES = JSON.stringify([release(second)]);
  await capture(first, 503);
  await capture(second, 200);
  await observe("publishing", { value: false });
  await collect();
  await capture(second, 503);
  await observe("publishing");
  await observe("recognition", null);
  await collect();
  await capture(second, 503);
  const check = spawnSync("/usr/bin/python3", ["-IB", "-c", `
import hashlib, io, json, runpy, subprocess, sys
from pathlib import Path
from unittest.mock import patch
# Only the reviewed legacy bootstrap exits on refusal and returns None on success.
legacy = hashlib.sha256(Path(sys.argv[1]).read_bytes()).hexdigest() == "bb34ea4c1a2769279f342d4476d65f5bfb4acad465adf0bb9b4faf31fd1960a4"
readiness = runpy.run_path(sys.argv[1])["readiness"]
for url, head, status, body in json.loads(sys.argv[2]):
    data = (body + str(status)).encode()
    with patch.object(subprocess, "Popen") as popen, patch.object(subprocess, "run") as run:
        request = popen.return_value.__enter__.return_value
        request.stdout = io.BytesIO(data)
        request.wait.return_value = 0
        run.return_value = subprocess.CompletedProcess([], 0, data)
        try:
            ready = readiness(url, head)
        except SystemExit as error:
            if not legacy or status == 200 or "unavailable" not in str(error):
                raise AssertionError("unexpected installer exit") from error
        else:
            if legacy:
                assert status == 200 and ready is None
            else:
                assert ready is (status == 200), (head, status, ready)
        (run if legacy else popen).assert_called_once()
`, process.env.INSTALL_BOOTSTRAP!, JSON.stringify(replies)], { encoding: "utf8", timeout: 10000 });
  if (check.error) throw check.error;
  assert.equal(check.status, 0, check.stderr);
});
