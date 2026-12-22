// Lab only. The secret service is an in-memory fake behind the SDK reads and the
// one POST. Every key is made here and thrown away. Parsing, key generation,
// stock signing checks, reply checks and files are real. The real HTTPS request
// is covered by create-install-roles-transport.test.ts.
//
// Ways the command could fail, written before the test:
// 1. It replaces a key that already exists, or one that appears after the check.
// 2. It sends a create twice, or carries on after a failed, limited or lost one.
// 3. It takes an approval request or an unclear reply as a created secret.
// 4. It reports success when the stored value differs or replaced an older one.
// 5. A private value or the login token reaches a file, a result or an error.
// 6. It stores a key that the stock key checks refuse.
// 7. It loses track of which roles exist after a partial run or a failed record.
// 8. It opens the store for a plan that was changed or that the launcher would refuse.
// 9. It runs with inherited settings, another site or a login profile nobody chose.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { assertIndependentTrustAnchors, canonicalPublicKeyIdentity, signRecord, verifyRecord } from "../deploy/linux/installed-records.ts";
import { createInstallRoles, infisicalRoleStore, ROLES, type PostOnce, type RoleLocation, type RoleSdk } from "../harness/create-install-roles.ts";
import { managedPrefix } from "../harness/managed-package.ts";
import { CommunityError, hashJson } from "../packages/community/common.ts";
import { managedDigest, requireDedicatedManagedSigner } from "../packages/release/managed-publishing-admission.ts";

const projectId = "11111111-2222-3333-4444-555555555555", automationProjectId = "99999999-2222-3333-4444-555555555555";
const prefix = "pirate-roles-test", folder = "/services/" + prefix + "/bootstrap", token = "fixture-login-token";
const plan = {
  schema: "pirate.install-role-plan/2", prefix, projectId, automationProjectId,
  roles: {
    managedInputs: { secretPath: folder + "/inputs", secretName: "MANAGED_INPUTS_KEY", keyId: "inputs-test" },
    serviceIssuer: { secretPath: folder + "/issuer", secretName: "SERVICE_ISSUER_KEY", keyId: "issuer-test" },
    moderationSigner: { secretPath: folder, secretName: "MODERATION_SIGNER_PRIVATE_KEY" },
    recognitionSigner: { secretPath: folder, secretName: "RECOGNITION_SIGNER_PRIVATE_KEY" },
  },
};
const key = (at: RoleLocation) => at.secretPath + "/" + at.secretName;
const refused = (code: string) => (error: unknown) =>
  error instanceof CommunityError && error.code === code && error.message === code && error.cause === undefined;

type Reply = Awaited<ReturnType<PostOnce>>;
const reply = (status: number, body: unknown): Reply => ({ status, body: JSON.stringify(body) });

class FakeService {
  readonly saved = new Map<string, { value: string; version: number }>();
  readonly posts: string[] = [];
  readonly sent: string[] = [];
  reads = 0;
  site = "https://app.infisical.com";
  environment = "staging";
  /** Replaces the reply for one secret. The default is a service that refuses duplicates. */
  fail?: { at: string; run(value: string, normal: () => Reply): Reply };
  onRead?: () => Promise<void>;

  item(at: RoleLocation) {
    const { value, version } = this.saved.get(key(at))!;
    return { secretKey: at.secretName, environment: this.environment, secretPath: at.secretPath, type: "shared",
      workspace: projectId, secretValue: value, secretValueHidden: false, version };
  }
  readonly sdk: RoleSdk = {
    auth: () => ({ getAccessToken: () => token }),
    secrets: () => ({
      listSecrets: async ({ secretPath, ...rest }) => {
        assert.deepEqual(rest, { projectId, environment: this.environment, viewSecretValue: false, recursive: false,
          includeImports: false, expandSecretReferences: false });
        return { secrets: [...this.saved.keys()].filter((name) => name.slice(0, name.lastIndexOf("/")) === secretPath)
          .map((name) => ({ secretKey: name.slice(name.lastIndexOf("/") + 1) })) };
      },
      getSecret: async ({ secretPath, secretName, ...rest }) => {
        assert.deepEqual(rest, { projectId, environment: this.environment, viewSecretValue: true,
          includeImports: false, expandSecretReferences: false });
        this.reads++;
        await this.onRead?.();
        return this.item({ secretPath, secretName });
      },
    }),
  };
  readonly post: PostOnce = async (url, headers, text) => {
    const { secretPath, secretValue, ...rest } = JSON.parse(text), secretName = url.slice(url.lastIndexOf("/") + 1);
    assert.equal(url, this.site + "/api/v4/secrets/" + secretName);
    assert.equal(headers.authorization, "Bearer " + token);
    assert.deepEqual(rest, { projectId, environment: this.environment, type: "shared" });
    const at = { secretPath, secretName };
    this.posts.push(key(at));
    this.sent.push(secretValue);
    const normal = () => {
      if (this.saved.has(key(at))) return reply(400, { message: "exists " + secretValue });
      this.saved.set(key(at), { value: secretValue, version: 1 });
      return reply(200, { secret: this.item(at) });
    };
    return this.fail?.at === key(at) ? this.fail.run(secretValue, normal) : normal();
  };
  open = async (id: string, target?: { siteUrl: string; environment: string }) => {
    assert.equal(id, projectId);
    if (target) assert.deepEqual(target, { siteUrl: this.site, environment: this.environment });
    return infisicalRoleStore(this.sdk, id, this.post, target);
  };
}

async function setup(t: TestContext, document: unknown = plan) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "install-roles-")));
  t.after(() => rm(root, { recursive: true }));
  const file = join(root, "plan.json"), output = join(root, "output");
  await writeFile(file, JSON.stringify(document), { mode: 0o600 });
  await mkdir(output, { mode: 0o700 });
  return { root, request: { plan: file, approval: hashJson(document), output } };
}
const record = async (directory: string, name: string) => JSON.parse(await readFile(join(directory, name + ".json"), "utf8"));

async function assertPublic(directory: string, values: string[], result: unknown = "") {
  let text = JSON.stringify(result);
  for (const name of await readdir(directory)) text += await readFile(join(directory, name), "utf8");
  assert(!text.includes(token));
  for (const value of values) {
    const hex = value.startsWith("0x") ? value.slice(2) : Buffer.from(value, "base64").toString("hex");
    assert(!text.includes(value) && !text.includes(hex));
  }
}

test("four new keys are stored once and pass the stock key checks", async (t) => {
  const { root, request } = await setup(t), service = new FakeService();
  const result = await createInstallRoles(request, service.open);
  assert.deepEqual(service.posts, ROLES.map((role) => key(plan.roles[role])));
  assert.equal(new Set(service.sent).size, 4);
  const { roles } = await record(request.output, "role-identities");
  assert.deepEqual(Object.keys(roles), [...ROLES]);

  for (const role of ["managedInputs", "serviceIssuer"] as const) {
    const { trust, publicKeyDigest, trustDigest } = roles[role];
    const der = Buffer.from(service.saved.get(key(plan.roles[role]))!.value, "base64");
    const body = { schema: "fixture/1", role };
    assert.equal(der.length, 48);
    assert.deepEqual(verifyRecord(signRecord(body, trust, der), trust), body);
    assert.deepEqual(Object.keys(trust).sort(), ["keyId", "spki"]);
    assert.equal(trust.keyId, plan.roles[role].keyId);
    assert.equal(publicKeyDigest, canonicalPublicKeyIdentity(trust));
    assert.equal(trustDigest, hashJson(trust));
  }
  assertIndependentTrustAnchors(roles.managedInputs.trust, roles.serviceIssuer.trust);
  for (const role of ["moderationSigner", "recognitionSigner"] as const) {
    const { value } = service.saved.get(key(plan.roles[role]))!;
    const account = requireDedicatedManagedSigner(managedDigest(value), "https://unused.invalid");
    assert.deepEqual(roles[role], { address: account.address.toLowerCase() });
  }
  const outcome = await record(request.output, "role-outcome");
  assert.equal(outcome.state, "verified");
  assert.deepEqual(outcome.roles, Object.fromEntries(ROLES.map((role) => [role, "verified"])));
  await assertPublic(request.output, service.sent, result);

  // A repeat is refused by the claimed directory, and by the store elsewhere.
  const before = structuredClone(service.saved);
  await assert.rejects(createInstallRoles(request, async () => assert.fail("store opened")), refused("roles_already_claimed"));
  const output = join(root, "second");
  await mkdir(output, { mode: 0o700 });
  await assert.rejects(createInstallRoles({ ...request, output }, service.open), refused("roles_name_exists"));
  assert.deepEqual(await readdir(output), []);
  assert.equal(service.posts.length, 4);
  assert.deepEqual(service.saved, before);
});

test("the approved plan alone selects another site and environment", async (t) => {
  const { request } = await setup(t, { ...plan, siteUrl: "https://eu.infisical.com", environment: "production" }), service = new FakeService();
  service.site = "https://eu.infisical.com";
  service.environment = "production";
  await createInstallRoles(request, service.open);
  assert.equal(service.posts.length, 4);
  assert.equal((await record(request.output, "role-outcome")).state, "verified");
  // A plan approved without these fields does not approve the same plan with them.
  const other = await setup(t, { ...plan, siteUrl: "https://eu.infisical.com" });
  await assert.rejects(createInstallRoles({ ...other.request, approval: hashJson(plan) }, async () => assert.fail("store opened")),
    refused("roles_approval_changed"));
});

test("any existing name stops the run before anything is sent or saved", async (t) => {
  for (const role of ROLES) {
    const { request } = await setup(t), service = new FakeService();
    service.saved.set(key(plan.roles[role]), { value: "original", version: 3 });
    await assert.rejects(createInstallRoles(request, service.open), refused("roles_name_exists"));
    assert.deepEqual(service.posts, []);
    assert.deepEqual(await readdir(request.output), []);
    assert.deepEqual([...service.saved.values()], [{ value: "original", version: 3 }]);
  }
});

test("an unclear create stops at that role after one request", async (t) => {
  const at = plan.roles.serviceIssuer, second = key(at), original = { value: "original", version: 1 };
  type Run = (value: string, normal: () => Reply, service: FakeService) => Reply;
  const failures: [string, Run][] = [
    ["lost response after creation", (value, normal) => { normal(); throw Error(value); }],
    ["no connection", (value) => { throw Error(value); }],
    ["duplicate that appeared after the check", (_value, normal, service) => { service.saved.set(second, original); return normal(); }],
    ["rate limit", () => reply(429, {})],
    ["server error", () => reply(500, {})],
    ["redirect", () => reply(302, {})],
    ["held for approval", () => reply(200, { approval: { id: "fixture" } })],
    ["approval beside a secret", (_value, normal) => {
      const { status, body } = normal();
      return reply(status, { ...JSON.parse(body), approval: { id: "fixture" } });
    }],
    ["success without a secret", () => reply(200, {})],
    ["secret with another status", (_value, normal) => ({ ...normal(), status: 201 })],
    ["reply that is not JSON", (_value, normal) => ({ ...normal(), body: "<html>" })],
    ["another secret's reply", (_value, normal) => { normal(); return reply(200, { secret: { secretKey: "OTHER", version: 1 } }); }],
    ["replacement reported by the reply", (value, _normal, service) => {
      service.saved.set(second, { value, version: 2 });
      return reply(200, { secret: service.item(at) });
    }],
    ["replacement found by the read", (value, normal, service) => {
      const result = normal();
      service.saved.set(second, { value, version: 2 });
      return result;
    }],
    ["different value found by the read", (_value, normal, service) => {
      const result = normal();
      service.saved.set(second, { value: "changed", version: 1 });
      return result;
    }],
    ["nothing found by the read", (_value, normal, service) => {
      const result = normal();
      service.saved.delete(second);
      return result;
    }],
  ];
  for (const [name, run] of failures) await t.test(name, async (t) => {
    const { request } = await setup(t), service = new FakeService();
    service.fail = { at: second, run: (value, normal) => run(value, normal, service) };
    await assert.rejects(createInstallRoles(request, service.open), refused("roles_outcome_unconfirmed"));
    assert.deepEqual(service.posts, [key(plan.roles.managedInputs), second]);
    const outcome = await record(request.output, "role-outcome");
    assert.equal(outcome.state, "unconfirmed");
    assert.deepEqual(outcome.roles, { managedInputs: "verified", serviceIssuer: "unconfirmed",
      moderationSigner: "not-attempted", recognitionSigner: "not-attempted" });
    assert.deepEqual(Object.keys((await record(request.output, "role-identities")).roles), [...ROLES]);
    if (name.startsWith("duplicate")) assert.deepEqual(service.saved.get(second), original);
    await assertPublic(request.output, service.sent);
  });
});

test("a result that cannot be saved is never reported as success", async (t) => {
  const { request } = await setup(t), service = new FakeService();
  service.onRead = async () => {
    if (service.reads === 4) await writeFile(join(request.output, "role-outcome.json"), "{}", { mode: 0o600, flag: "wx" });
  };
  await assert.rejects(createInstallRoles(request, service.open), refused("roles_record_unconfirmed"));
  assert.equal(service.posts.length, 4);
  assert.equal(service.saved.size, 4);
  assert.deepEqual(Object.keys((await record(request.output, "role-identities")).roles), [...ROLES]);
  assert.deepEqual(await record(request.output, "role-outcome"), {});
  await assertPublic(request.output, service.sent);
});

test("an unsafe or changed plan never opens the store", async (t) => {
  const change = (role: keyof typeof plan.roles, fields: object) =>
    ({ ...plan, roles: { ...plan.roles, [role]: { ...plan.roles[role], ...fields } } });
  const { automationProjectId: _omitted, ...single } = plan;
  // Every path follows the prefix, so only the stock refusal of it can stop this plan.
  const historical = JSON.parse(JSON.stringify(plan).replaceAll(prefix, managedPrefix));
  const invalid: [string, unknown][] = [
    ["extra field", { ...plan, value: "fixture-sensitive" }],
    ["value beside a role", change("serviceIssuer", { secretValue: "fixture-sensitive" })],
    ["no automation project", single],
    ["one project for both", { ...plan, automationProjectId: projectId }],
    ["prefix that stock never packages", historical],
    ["shared location", change("recognitionSigner", { secretName: "MODERATION_SIGNER_PRIVATE_KEY" })],
    ["shared key ID", change("serviceIssuer", { keyId: "inputs-test" })],
    ["automation folder", change("serviceIssuer", { secretPath: "/services/" + prefix + "/automation" })],
    ["folder with a similar name", change("serviceIssuer", { secretPath: folder + "-old" })],
    ["another installation", change("moderationSigner", { secretPath: "/services/pirate-other/bootstrap" })],
    ...["http://eu.infisical.com", "https://user:pass@eu.infisical.com", "https://eu.infisical.com/", "https://eu.infisical.com?x=1", "", null]
      .map((siteUrl): [string, unknown] => ["site " + siteUrl, { ...plan, siteUrl }]),
    ...["Production", "prod/other", "", null].map((environment): [string, unknown] => ["environment " + environment, { ...plan, environment }]),
    ["parent folder", change("moderationSigner", { secretPath: "/services/" + prefix })],
  ];
  const closed = async () => assert.fail("store opened");
  for (const [name, document] of invalid) {
    const { request } = await setup(t, document);
    await assert.rejects(createInstallRoles(request, closed), refused("roles_input_invalid"), name);
  }
  const { request } = await setup(t);
  await assert.rejects(createInstallRoles({ ...request, approval: hashJson("other") }, closed), refused("roles_approval_changed"));
  await assert.rejects(createInstallRoles(request, async () => { throw Error("fixture-sensitive"); }), refused("roles_store_unavailable"));
  assert.deepEqual(await readdir(request.output), []);
});

test("a readback must name the exact shared secret", async () => {
  const at = plan.roles.moderationSigner, service = new FakeService();
  service.saved.set(key(at), { value: "fixture-sensitive", version: 1 });
  const item = service.item(at);
  let found: object = item;
  service.item = () => found as typeof item;
  const store = await service.open(projectId);
  assert.deepEqual(await store.read(at), { value: "fixture-sensitive", version: 1 });
  for (const changed of [{ workspace: "other" }, { workspaceId: "other" }, { type: "personal" }, { secretPath: "/other" },
    { environment: "prod" }, { secretKey: "OTHER" }, { secretValueHidden: true }, { version: undefined }]) {
    found = { ...item, ...changed };
    await assert.rejects(store.read(at), refused("roles_store_unavailable"));
  }
});

test("the command needs a named profile and accepts no other provider or setting", async (t) => {
  const { root, request } = await setup(t), profile = { INFISICAL_PROFILE: "fixture-sensitive" };
  const valid = ["--plan", request.plan, "--approval", request.approval, "--output", request.output];
  // PATH holds no login CLI, so even a missed refusal could not start a login.
  const cases: [string, string[], Record<string, string>][] = [
    ["roles_profile_required", valid, {}],
    ["roles_profile_required", valid, { INFISICAL_PROFILE: "" }],
    ["roles_profile_required", valid, { INFISICAL_PROFILE: " " }],
    ["roles_environment_refused", valid, { ...profile, HTTPS_PROXY: "http://fixture-sensitive.invalid" }],
    ["roles_environment_refused", valid, { ...profile, INFISICAL_SITE_URL: "https://fixture-sensitive.invalid" }],
    ["roles_environment_refused", valid, { ...profile, INFISICAL_AUTH_MODE: "machine" }],
    ["roles_input_invalid", [...valid, "--site", "https://fixture-sensitive.invalid"], profile],
    ["roles_input_invalid", [...valid, "--value", "fixture-sensitive"], profile],
  ];
  for (const [code, args, env] of cases)
    await assert.rejects(promisify(execFile)(process.execPath, ["harness/create-install-roles.ts", ...args], { env: { PATH: root, ...env } }),
      (error: any) => error.code === 1 && error.stdout === "" && error.stderr === '{"error":"' + code + '"}\n');
  assert.deepEqual(await readdir(request.output), []);
});
