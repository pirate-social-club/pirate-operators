// Ways the enrollment commands could use the wrong secret store, written first:
// 1. The login goes to one site or environment and a secret comes from another.
// 2. A record from another environment is accepted.
// 3. An unsafe value in the request reaches a login or claims the directory.
// 4. A request without the new fields no longer means the default store.
// 5. The review digest hides the store, or changes for a request without one.
import assert from "node:assert/strict";
import { mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bootstrapCommand } from "../harness/enrollment-bootstrap.ts";
import { nativeTransport } from "../harness/enrollment-bootstrap-alchemy.ts";
import { managedCustody } from "../harness/enrollment-origin-alchemy.ts";
import { originProvider, originProviderCustodyAndToken, originTarget } from "../harness/enrollment-origin-provider.ts";
import { hashJson } from "../packages/community/common.ts";
import { infisicalTarget } from "../packages/community/infisical-target.ts";

const projectId = "11111111-2222-3333-4444-555555555555", accountId = "a".repeat(32);
const clean = { PATH: "/usr/bin:/bin", TMPDIR: tmpdir() };
const other = { siteUrl: "https://eu.infisical.com", environment: "production" };
const verify = async () => ({ status: 200, redirected: false, json: async () => ({ success: true, errors: [], result: { id: "token", status: "active" } }) });

/** The real reader and record checks over an in-memory store in one environment. */
function store(environment: string, returned = environment) {
  const logins: unknown[] = [], reads: string[] = [];
  const openCustody: typeof managedCustody = (project, env, target) => managedCustody(project, env, target, async ({ env: login }) => {
    logins.push(login.INFISICAL_SITE_URL);
    return { secrets: () => ({ async getSecret(at) {
      assert.equal(at.environment, environment);
      reads.push(at.secretPath + "/" + at.secretName);
      return { secretKey: at.secretName, type: "shared", environment: returned, workspace: at.projectId, secretPath: at.secretPath,
        secretValueHidden: false, secretValue: "synthetic-" + at.secretName.padEnd(32, "x") };
    } }) };
  });
  return { logins, reads, openCustody };
}

test("both enrollment commands read the state password and runner token at the requested site and environment", async () => {
  const names = ["/runner/PIRATE_WIZARD_STATE_PASSWORD", "/runner/CLOUDFLARE_API_TOKEN"];
  const scope = { directory: "/unused", accountId, projectId, registrarReference: "REGISTRAR", prefix: "pirate-fixture", rpcUrl: "https://rpc.invalid" };
  for (const target of [undefined, other]) {
    const { siteUrl, environment } = target ?? infisicalTarget();
    const origin = store(environment);
    await originProviderCustodyAndToken(projectId, accountId, clean, { openCustody: origin.openCustody, verify }, target);
    const bootstrap = store(environment);
    await nativeTransport({ ...scope, ...(target ? { infisicalUrl: siteUrl, infisicalEnvironment: environment } : {}) },
      { openCustody: bootstrap.openCustody, verify });
    for (const { logins, reads } of [origin, bootstrap]) assert.deepEqual([logins, reads], [[siteUrl], names]);
  }
  await assert.rejects(store("production", "staging").openCustody(projectId, clean, other), { code: "enrollment_reference_mismatch" });
});

test("an unsafe site or environment in a request stops before any login or file", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "enrollment-target-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = { accountId, workerId: "b".repeat(32), databaseId: projectId, projectId, registrarReference: "REGISTRAR", packageDigest: "0x" + "1".repeat(64) };
  const fields = { directory: root, accountId, projectId, registrarReference: "REGISTRAR", prefix: "pirate-fixture", policy: {},
    rpcUrl: "https://rpc.invalid/", configurationGateway: "https://gateway.invalid/" };
  const request = join(root, "request.json");
  for (const [change, code] of [
    ...["http://eu.infisical.com", "https://user:pass@eu.infisical.com", "https://eu.infisical.com/", "https://eu.infisical.com#x", "", null]
      .map(infisicalUrl => [{ infisicalUrl }, "infisical_url_invalid"] as const),
    ...["Production", "prod/other", "", null].map(infisicalEnvironment => [{ infisicalEnvironment }, "infisical_environment_invalid"] as const),
    [{ infisicalSite: other.siteUrl }, "invalid_fields"] as const,
  ]) {
    await assert.rejects(originProvider(root, { ...target, ...change }, false), { code });
    await writeFile(request, JSON.stringify({ ...fields, ...change }), { mode: 0o600 });
    await assert.rejects(bootstrapCommand(["plan", request]), { code });
  }
  assert.deepEqual(await readdir(root), ["request.json"]);
});

test("the review digest covers a requested site and environment and is unchanged without them", () => {
  const fields = { accountId, workerId: "b".repeat(32), databaseId: projectId, projectId, registrarReference: "REGISTRAR",
    prefix: "pirate-fixture", packageDigest: "0x" + "1".repeat(64) };
  const target = (source: Record<string, unknown>) =>
    originTarget(fields, source, infisicalTarget(source.infisicalUrl, source.infisicalEnvironment));
  // The digest of these fields at the base commit.
  const before = "0xf17ec9bca7b298de20d9646856757cc7bebd98608b8a97e770967407a45a261c";
  assert.deepEqual(target({}), fields);
  assert.equal(hashJson(target({})), before);
  const { siteUrl: infisicalUrl, environment: infisicalEnvironment } = other;
  const usual = infisicalTarget();
  const sources = [{ infisicalUrl }, { infisicalEnvironment }, { infisicalUrl, infisicalEnvironment },
    { infisicalUrl: "https://us.infisical.com" }, { infisicalUrl: usual.siteUrl }, { infisicalEnvironment: usual.environment }];
  for (const source of sources) assert.deepEqual(target(source), { ...fields, ...source });
  assert.equal(new Set([before, ...sources.map(source => hashJson(target(source)))]).size, sources.length + 1);
});
