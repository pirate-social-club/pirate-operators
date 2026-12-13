// Offline HTTP + SQLite integration. Simulate only the external canonical
// observer. A historical acknowledgement cannot establish current authority.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  inspectWeb2ManagedRenewal,
  inspectWeb2ManagedRenewalAttachment,
  type InstalledWeb2ManagedServiceInputs,
} from "../deploy/linux/web2-managed-service-inputs.ts";
import { registerHooks } from "node:module";
import { generateKeyPairSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { keccak256 } from "viem";
import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { signRecord } from "../deploy/linux/installed-records.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { planDocument } from "../packages/community/hosted-enrollment.ts";
import { prepareWeb2Registration } from "../packages/community/web2-registration-chain.ts";
import { web2ProfileDocument } from "../packages/community/web2-directory.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import {
  CATALOG_OWNER_POLICY_VERSION as version,
  CATALOG_OWNER_POLICY_HASH as sha256,
} from "../packages/community/owner-policy.ts";
import { ownerGrantDigest } from "../packages/release/owner-grant.ts";
import {
  ManagedPublishingJournal,
  provisionManagedPublishingInputs,
  selectionFor,
  type ManagedPublishingConfiguration,
  type ManagedPublishingRegistration,
} from "../packages/release/managed-publishing-admission.ts";
import { a, h, web2DirectoryFixture } from "./fixtures/web2-directory.ts";

let duringRead: () => Promise<unknown> = async () => {};
export async function readPinnedManagedCommunity(r: ManagedPublishingRegistration) {
  await duringRead();
  return (r.registrationOriginal.plan as { config: unknown }).config;
}
async function offlineService() {
  const observer = new URL("../services/shared-recognition-configuration.ts", import.meta.url).href;
  const hook = registerHooks({
    load(url, context, next) {
      return url === observer
        ? {
            format: "module",
            shortCircuit: true,
            source: `export { readPinnedManagedCommunity } from ${JSON.stringify(import.meta.url)};`,
          }
        : next(url, context);
    },
  });
  try {
    return (await import("../services/managed-publishing-admission.ts")).configuredPublishingAdmission;
  } finally {
    hook.deregister();
  }
}

async function inputs(cut: number) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const trust = {
    keyId: "fixture",
    spki: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  };
  const sign = (r: ManagedPublishingRegistration) =>
    signRecord(r, trust, privateKey.export({ type: "pkcs8", format: "der" }));
  const policy = { version, sha256 },
    serviceOrigin = "https://managed.example";
  const recognition = {
    schema: "pirate.recognition-profile/1" as const,
    namespace: h("2"),
    origin: serviceOrigin,
    signer: a("7"),
    providerBindingSha256: h("3"),
  };
  const f = await web2DirectoryFixture(1, "", {
    admission: policy,
    moderationSigner: a("6"),
    recognition: { ...recognition, sha256: hashJson(recognition) },
  });
  const chainId = 6343,
    communityId = directoryInstanceId(chainId, f.config.communityKey);
  const profile = { ...f.profile, chainId, communityId } as const;
  const config = { ...f.config, chainId, communityId };
  const pin = await preparePin(new TextEncoder().encode(canonical(config)), "application/json");
  const { installationId, postsContract, publisher, controller, app } = config;
  const deployment: ManagedPublishingRegistration["deployment"] = {
    schema: "pirate.community-deployment/2",
    name: app.label,
    origin: app.origin,
    planId: "2".repeat(64),
    postingPeriod: "offline",
    rpcUrl: "http://127.0.0.1",
    ipfsGateways: ["http://127.0.0.1"],
    managedOrigin: serviceOrigin,
    directoryProfile: web2ProfileDocument(profile),
    posts: { address: postsContract, runtimeCodeHash: h("3"), deploymentBlock: "1" },
    freshness: { maxSafeBlockAgeSeconds: "120" },
  };
  const binding = { keyReference: "fixture", generation: 1, installationId: "offline-host", publisher };
  const destination = { chainId, publisher, postsContract } as const,
    ownerWallet = a("8");
  const scope: ManagedPublishingRegistration["scope"] = {
    schema: "pirate.web2-owner-grant-scope/1",
    enrollmentId: h("b"),
    installationId,
    hostInstallationId: binding.installationId,
    deploymentDigest: hashJson(deployment),
    communityId,
    origin: app.origin,
    controller,
    ownerWallet,
    policy,
    ...destination,
  };
  const bearer = "offline".repeat(6);
  function signed(admissionReference: string, validFrom: number, expiresAt: number) {
    const grant: ManagedPublishingRegistration["grant"] = {
      schema: "pirate.owner-publishing-grant/1",
      sha256: "",
      communityId,
      communityOrigin: app.origin,
      ownerWallet,
      policy,
      destination,
      validFrom,
      expiresAt,
      limits: {
        songs: 2,
        pinAdds: 10,
        pinBytes: "16777216",
        recognitionRequests: 8,
        postFeeWei: "90000000000000",
      },
    };
    grant.sha256 = ownerGrantDigest(grant);
    return sign({
      schema: "pirate.managed-publishing-registration/1",
      issuerKeyId: trust.keyId,
      admissionReference,
      serviceOrigin,
      scope,
      grant,
      deployment,
      configurationSha256: hashJson(config),
      registrationOriginal: {
        plan: planDocument(prepareWeb2Registration(profile, config, pin.uri, a("9"), 1n)),
        rawTransaction: "0x00",
        transactionHash: keccak256("0x00"),
      },
      custody: { ...binding, custodyBindingDigest: hashJson(binding) },
      credential: { keyReference: admissionReference, generation: 1, sha256: hashText(bearer) },
      moderation: { budgetPeriod: "offline", requestCap: 1 },
    });
  }
  const A = signed("first", cut - 600, cut),
    B = signed("second", cut, cut + 600);
  const service: ManagedPublishingConfiguration = {
    schema: "pirate.managed-publishing-service/1",
    origin: serviceOrigin,
    journal: { epoch: h("1"), restoreAnchorSha256: h("2") },
    registrations: [B],
    disabledAdmissionReferences: [],
  };
  return { A, B, scope, service, trust, bearer, sign, signed };
}

async function rotation(t: TestContext) {
  const admission = await offlineService();
  const db = openSqliteD1(":memory:"),
    DB = db as unknown as D1Database;
  t.after(() => db.close());
  for (const path of [
    "apps/managed-moderation/migrations/0001_managed",
    "apps/managed-moderation/migrations/0004_owner_budget_windows",
    "packages/release/schema/managed-publishing-admission",
    "packages/release/schema/managed-publishing-admission-window-rotation",
  ])
    await db.exec(await readFile(new URL("../" + path + ".sql", import.meta.url), "utf8"));
  const cut = Math.floor(Date.now() / 1000) - 10;
  const pair = await inputs(cut);
  const { A, service, trust } = pair;
  const clock = { now: cut - 1 };
  t.mock.method(Date, "now", () => clock.now * 1000);
  const journal = new ManagedPublishingJournal(DB, service);
  await provisionManagedPublishingInputs(DB, { ...service, registrations: [A] }, trust);
  const first = await journal.prepare(A.body);
  await journal.beginAttach(A.body, first.selectionDigest);
  const previousAdmission = await journal.finishAttach(A.body, first.selectionDigest, clock.now);
  clock.now = cut;
  await provisionManagedPublishingInputs(DB, service, trust);
  return { admission, db, DB, cut, clock, journal, first, previousAdmission, ...pair };
}

test("renewal proves only the exact attached predecessor and current successor, without writing", async (t) => {
  const fixture = await rotation(t);
  const { admission, db, DB, cut, clock, journal, first, previousAdmission } = fixture;
  const { A, B, scope, service, trust, bearer, sign, signed } = fixture;
  const selectionDigest = selectionFor(B.body).selectionDigest;
  const body = {
    scope,
    previousSelectionDigest: first.selectionDigest,
    selectionDigest,
    previousRegistrationDigest: hashJson(A),
    registrationDigest: hashJson(B),
  };
  const headers = {
    "content-type": "application/json",
    authorization: "Bearer " + bearer,
    "x-pirate-installation": scope.hostInstallationId,
    "x-pirate-admission": B.body.admissionReference,
  };
  const snapshot = async () =>
    Promise.all(
      [
        "managed_publishing_installation",
        "managed_publishing_registrations",
        "managed_publishing_admissions",
        "owner_budget_windows",
        "spending_budgets",
        "spending_reservations",
      ].map(async (table) => (await db.prepare("SELECT * FROM " + table + " ORDER BY rowid").all()).results),
    );
  function fetchAdmission(data: unknown = body, override = {}, action = "renewal") {
    return admission({
      DB,
      MANAGED_PUBLISHING_CONFIGURATION_JSON: canonical(service),
      SERVICE_CONFIGURATION_TRUST_JSON: canonical(trust),
    }).fetch(
      new Request(service.origin + "/v1/managed-publishing/" + action, {
        method: "POST",
        headers: { ...headers, ...override },
        body: canonical(data),
      }),
    );
  }
  async function request(data: unknown = body, override = {}, action = "renewal") {
    const before = await snapshot();
    const response = await fetchAdmission(data, override, action);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await snapshot(), before);
    return response;
  }
  const proof = { journal: service.journal, previousAdmission, currentSelectionDigest: selectionDigest };
  const attachment = () => request(body, {}, "renewal-attachment");
  const unprepared = await request();
  assert.equal(unprepared.status, 200, await unprepared.clone().text());
  assert.deepEqual(await unprepared.json(), { ...proof, successorAdmission: null });
  assert.equal((await attachment()).status, 503);
  const selection = await journal.prepare(B.body);
  const prepared = {
    ...proof,
    successorAdmission: {
      selectionDigest,
      grantDigest: B.body.grant.sha256,
      admissionReference: "second",
      state: "absent",
    },
  };
  assert.deepEqual(await (await request()).json(), prepared);
  assert.deepEqual(await (await attachment()).json(), prepared);
  async function refused(data: unknown = body, override = {}) {
    const attachmentResponse = await request(data, override, "renewal-attachment");
    assert.ok(
      [400, 403, 409, 503].includes(attachmentResponse.status),
      await attachmentResponse.clone().text(),
    );
    const response = await request(data, override);
    assert.ok([400, 403, 409, 503].includes(response.status), await response.clone().text());
    assert.deepEqual(Object.keys((await response.json()) as object), ["error"]);
  }
  await refused(body, { authorization: "" });
  await refused(body, { "x-pirate-installation": "different" });
  await refused(body, { "x-pirate-admission": "first" });
  await refused({ ...body, scope: { ...scope, ownerWallet: scope.controller } });
  await refused({ ...body, journal: service.journal });
  for (const field of [
    "previousSelectionDigest",
    "selectionDigest",
    "previousRegistrationDigest",
    "registrationDigest",
  ])
    await refused({ ...body, [field]: h("f") });
  for (const ref of ["first", "second"]) {
    service.disabledAdmissionReferences = [ref];
    await refused();
  }
  service.disabledAdmissionReferences = [];
  service.registrations = [];
  await refused();
  service.registrations = [B];
  clock.now = B.body.grant.expiresAt;
  await refused();
  clock.now = cut;
  duringRead = async () => {
    throw Error("offline observer unavailable");
  };
  await refused();
  duringRead = async () => {};
  async function fault(sql: string, data = body) {
    await db.exec("SAVEPOINT fault;" + sql);
    try {
      await refused(data);
    } finally {
      await db.exec("ROLLBACK TO fault; RELEASE fault");
    }
  }
  for (const field of ["epoch", "restore_anchor_sha256"])
    await fault(`UPDATE managed_publishing_installation SET ${field}='changed'`);
  await fault("UPDATE owner_budget_windows SET expires_at=expires_at+1");
  for (const state of ["revoked", "disabled", "provisioning", "superseded"])
    await fault(
      `UPDATE managed_publishing_registrations SET state='${state}' WHERE admission_reference='second'`,
    );
  await fault(
    "DROP INDEX managed_publishing_registrations_one_live_original; UPDATE managed_publishing_registrations SET state='active' WHERE admission_reference='first'",
  );
  await fault("DELETE FROM managed_publishing_admissions WHERE admission_reference='first'");
  await fault(
    "UPDATE managed_publishing_admissions SET state='attaching',attached_at=NULL WHERE admission_reference='first'",
  );
  await fault(
    "UPDATE managed_publishing_admissions SET state='attaching' WHERE admission_reference='second'",
  );
  await fault(
    "UPDATE managed_publishing_admissions SET state='attached',attached_at=1 WHERE admission_reference='second'",
  );
  await fault(
    "UPDATE managed_publishing_admissions SET selection_json='{}' WHERE admission_reference='second'",
  );
  await fault(
    "UPDATE managed_publishing_admissions SET original_id='wrong' WHERE admission_reference='first'",
  );
  await fault(
    "UPDATE managed_publishing_admissions SET original_id='wrong' WHERE admission_reference='second'",
  );
  await fault(
    "UPDATE managed_publishing_registrations SET state='revoked' WHERE admission_reference='first'",
  );
  await fault(
    "UPDATE managed_publishing_registrations SET original_id='wrong' WHERE admission_reference='second'",
  );
  await fault(
    "UPDATE managed_publishing_admissions SET selection_digest='wrong' WHERE admission_reference='second'",
  );
  await fault(
    "UPDATE managed_publishing_registrations SET record_json=json_set(record_json,'$.signature','invalid') WHERE admission_reference='first'",
  );
  const prior = structuredClone(A.body);
  prior.custody.generation++;
  const { custodyBindingDigest: _, ...binding } = prior.custody;
  prior.custody.custodyBindingDigest = hashJson(binding);
  const changed = sign(prior);
  await db.exec("SAVEPOINT changed");
  await db
    .prepare("UPDATE managed_publishing_registrations SET record_json=? WHERE admission_reference='first'")
    .bind(canonical(changed))
    .run();
  await db
    .prepare("UPDATE managed_publishing_admissions SET registration_json=? WHERE admission_reference='first'")
    .bind(canonical(prior))
    .run();
  await refused({ ...body, previousRegistrationDigest: hashJson(changed) });
  await db.exec("ROLLBACK TO changed; RELEASE changed");
  const overlap = signed("other", cut - 10, cut + 1);
  await db
    .prepare("INSERT INTO managed_publishing_registrations VALUES('other',?,?,'superseded')")
    .bind(scope.enrollmentId, canonical(overlap))
    .run();
  await refused();
  await db.exec("DELETE FROM managed_publishing_registrations WHERE admission_reference='other'");
  assert.deepEqual(await (await request()).json(), prepared);
  await db.exec("SAVEPOINT attached");
  await journal.beginAttach(B.body, selectionDigest);
  assert.equal((await attachment()).status, 503);
  const attached = await journal.finishAttach(B.body, selectionDigest, cut);
  assert.deepEqual(await (await attachment()).json(), { ...proof, successorAdmission: attached });
  assert.equal((await request()).status, 503);
  await db.exec("ROLLBACK TO attached; RELEASE attached");
  for (const mutation of [
    "UPDATE managed_publishing_installation SET epoch='changed'",
    "UPDATE managed_publishing_admissions SET state='attaching' WHERE admission_reference='second'",
    "UPDATE managed_publishing_admissions SET state='attaching',attached_at=NULL WHERE admission_reference='first'",
  ]) {
    await db.exec("SAVEPOINT concurrent");
    duringRead = async () => db.exec(mutation);
    const changed = await fetchAdmission();
    assert.ok([409, 503].includes(changed.status), await changed.clone().text());
    await db.exec("ROLLBACK TO concurrent; RELEASE concurrent");
  }
  duringRead = async () =>
    db.exec("UPDATE managed_publishing_registrations SET state='revoked' WHERE admission_reference='second'");
  // An independent revocation is the only write during this request.
  const result = await fetchAdmission();
  assert.equal(result.status, 403);
  duringRead = async () => {};
  assert.deepEqual(await (await request({ scope }, {}, "prepare")).json(), selection);
  assert.deepEqual(
    await (await request({ selectionDigest }, {}, "reconcile")).json(),
    prepared.successorAdmission,
  );
  await refused();
  t.diagnostic(
    "A attached. B unprepared, then prepared. Historical replay survives revocation. Renewal refuses it.",
  );
});

async function linuxRenewal(t: TestContext) {
  const f = await rotation(t);
  const { A, B, trust, scope, service, DB, admission, bearer } = f;
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const host = { keyId: "host", spki: publicKey.export({ type: "spki", format: "der" }).toString("base64") };
  const install = (registration: typeof B, pilotId = "offline") =>
    signRecord<InstalledWeb2ManagedServiceInputs>(
      {
        schema: "pirate.linux-web2-managed-service-inputs/1",
        installationId: scope.hostInstallationId,
        registration: structuredClone(registration),
        serviceTrust: trust,
        publisherPolicy: {
          schema: "pirate.hosted-enrollment-policy/1",
          pilotId,
          deployment: B.body.deployment.directoryProfile,
          serviceOrigin: service.origin,
          registrar: a("9"),
          registrarRevision: "1",
          funder: a("7"),
          noticeSha256: h("4"),
          inviteMaxSeconds: 30,
          challengeSeconds: 10,
          maxSafeBlockAgeSeconds: 120,
          broadcastRetrySeconds: 1,
          maxBroadcastAttempts: 1,
          registrationGas: "1",
          topupGas: "1",
          maxFeePerGas: "1",
          maxPriorityFeePerGas: "1",
          extraFeeCeiling: "0",
          extraFeeField: "none",
          globalCeiling: "1",
          communityCeiling: "1",
          recipientCeiling: "1",
          controllerInitialWei: "0",
          publisherInitialWei: "0",
        },
      },
      host,
      privateKey.export({ type: "pkcs8", format: "der" }),
    );
  const pair = { previous: install(A), successor: install(B) };
  const state = { held: true, secret: bearer, now: f.cut, files: structuredClone(pair) };
  const requests: Pick<Request, "url" | "cache" | "redirect" | "json">[] = [];
  const transport = async (request: Request) => {
    requests.push(request.clone());
    return admission({
      DB,
      MANAGED_PUBLISHING_CONFIGURATION_JSON: canonical(service),
      SERVICE_CONFIGURATION_TRUST_JSON: canonical(trust),
    }).fetch(request);
  };
  const input = {
    ...pair,
    trust: host,
    lease: {
      installationId: scope.hostInstallationId,
      async assertHeld() {
        assert.ok(state.held, "lease lost");
      },
    },
    now: () => state.now,
    currentInstalled: async () => structuredClone(state.files),
    key: {
      async withSecret<T>(ref: string, generation: number, use: (bytes: Uint8Array) => Promise<T>) {
        assert.equal(ref, B.body.credential.keyReference);
        assert.equal(generation, B.body.credential.generation);
        return use(new TextEncoder().encode(state.secret));
      },
    },
    transport,
  };
  return { ...f, input, state, install, requests, transport };
}

test("Linux renewal authenticates the signed pair under lease and refuses uncertain current reads", async (t) => {
  const { input, A, B, install, signed, sign, state, requests, cut, transport, journal, service, bearer } =
    await linuxRenewal(t);
  const inspect = (overrides: Partial<typeof input> = {}) =>
    inspectWeb2ManagedRenewal({ ...input, ...overrides });
  const altered = structuredClone(A);
  altered.body.admissionReference = "different";
  const changed = structuredClone(B.body);
  changed.custody.generation++;
  const { custodyBindingDigest: _, ...binding } = changed.custody;
  changed.custody.custodyBindingDigest = hashJson(binding);
  for (const successor of [
    install(A),
    install(B, "other"),
    install(sign(changed)),
    install(signed("overlap", cut - 1, cut + 60)),
  ]) {
    state.files.successor = successor;
    await assert.rejects(inspect({ successor }));
  }
  state.files.successor = input.successor;
  state.files.previous = install(altered);
  await assert.rejects(inspect({ previous: state.files.previous }));
  state.files.previous = input.previous;
  await assert.rejects(inspect({ trust: input.previous.body.serviceTrust }));
  state.files.successor = { ...input.successor, signature: input.previous.signature };
  await assert.rejects(inspect({ successor: state.files.successor }));
  state.files.successor = input.successor;
  for (const now of [cut - 1, cut + 0.5, B.body.grant.expiresAt])
    await assert.rejects(inspect({ now: () => now }));
  state.held = false;
  await assert.rejects(inspect());
  state.held = true;
  state.secret = "wrong".repeat(8);
  await assert.rejects(inspect());
  state.secret = bearer;
  assert.equal(requests.length, 0);
  for (const change of [
    () => {
      state.held = false;
    },
    () => {
      state.files.previous = input.successor;
    },
    () => {
      state.files.successor = input.previous;
    },
    () => {
      state.now = B.body.grant.expiresAt;
    },
  ]) {
    await assert.rejects(
      inspect({
        transport: async (request) => {
          const response = await transport(request);
          change();
          return response;
        },
      }),
    );
    state.held = true;
    state.files = { previous: input.previous, successor: input.successor };
    state.now = cut;
  }
  const proof = await inspect();
  const { prepare, ...observed } = proof;
  assert.equal(typeof prepare, "function");
  const headers = { "cache-control": "no-store", "content-type": "application/json" };
  const json = (value: unknown) => Response.json(value, { headers });
  const candidate = {
    selectionDigest: observed.currentSelectionDigest,
    grantDigest: B.body.grant.sha256,
    admissionReference: "second",
    state: "absent",
  };
  const { successorAdmission: omitted, ...partial } = observed;
  assert.equal(omitted, null);
  for (const reply of [
    () => Promise.reject(Error("lost")),
    () => Response.redirect("https://unadmitted.invalid"),
    () => Response.json(observed, { status: 503, headers }),
    () => Response.json(observed, { status: 202, headers }),
    () => Response.json(observed),
    () => new Response(JSON.stringify(observed)),
    () => new Response("{", { headers }),
    () => new Response(" ".repeat(65537) + JSON.stringify(observed), { headers }),
    () => new Response('{"successorAdmission":{},' + JSON.stringify(observed).slice(1), { headers }),
    () => json({ ...observed, successorAdmission: { ...candidate, state: "attached" } }),
    () => json({ ...observed, successorAdmission: { ...candidate, state: "unknown" } }),
    () => json({ ...observed, successorAdmission: { ...candidate, extra: true } }),
    () => json(null),
    () => json(partial),
    () => json({ ...observed, extra: true }),
    () => json({ ...observed, journal: { ...service.journal, extra: true } }),
    () => json({ ...observed, journal: { ...service.journal, epoch: h("0") } }),
    () => json({ ...observed, currentSelectionDigest: observed.previousAdmission.selectionDigest }),
    () => json({ ...observed, previousAdmission: { ...observed.previousAdmission, state: "unknown" } }),
    () =>
      json({
        ...observed,
        previousAdmission: { ...observed.previousAdmission, grantDigest: B.body.grant.sha256 },
      }),
    () => json({ ...observed, successorAdmission: { ...observed.previousAdmission, state: "absent" } }),
  ])
    await assert.rejects(inspect({ transport: async () => reply() }));
  service.disabledAdmissionReferences = ["second"];
  await assert.rejects(inspect());
  assert.equal(await journal.retainedSelection(B.body), null);
});

test("Linux renewal prepares only the exact successor and requires current confirmation after the write", async (t) => {
  const { input, A, B, scope, previousAdmission, journal, service, transport, requests, db, state } =
    await linuxRenewal(t);
  const inspect = (send = transport) => inspectWeb2ManagedRenewal({ ...input, transport: send });
  const prepared = selectionFor(B.body);
  // Provisioning creates five budget counters per window before inspection.
  const budgets = async () =>
    (await db.prepare("SELECT * FROM spending_budgets ORDER BY rowid").all()).results;
  const before = await budgets();
  assert.equal(before.length, 10);
  const baseline = await inspect();
  const { prepare, ...proof } = baseline;
  assert.deepEqual(proof, {
    journal: service.journal,
    previousAdmission,
    currentSelectionDigest: prepared.selectionDigest,
    successorAdmission: null,
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, service.origin + "/v1/managed-publishing/renewal");
  assert.equal(requests[0].redirect, "manual");
  assert.equal(requests[0].cache, "no-store");
  assert.deepEqual(await requests[0].json(), {
    scope,
    previousSelectionDigest: previousAdmission.selectionDigest,
    selectionDigest: prepared.selectionDigest,
    previousRegistrationDigest: hashJson(A),
    registrationDigest: hashJson(B),
  });
  await assert.rejects(prepare({ ...scope, ownerWallet: scope.controller }));
  assert.equal(requests.length, 1);
  const writes = () => requests.filter((r) => r.url.endsWith("/prepare")).length;
  const stale = await inspect();
  state.files.successor = input.previous;
  await assert.rejects(stale.prepare(scope));
  state.files.successor = input.successor;
  const revoked = await inspect();
  service.disabledAdmissionReferences = ["second"];
  await assert.rejects(revoked.prepare(scope));
  service.disabledAdmissionReferences = [];
  let shift = false;
  const shifted = await inspect(async (req) => {
    const res = await transport(req);
    if (req.url.endsWith("/renewal") && shift)
      return Response.json(
        { ...((await res.json()) as object), journal: { ...service.journal, epoch: h("e") } },
        { headers: res.headers },
      );
    return res;
  });
  shift = true;
  shifted.journal.epoch = h("e");
  await assert.rejects(shifted.prepare(scope));
  assert.equal(writes(), 0);
  assert.equal(await journal.retainedSelection(B.body), null);
  for (const fault of ["lost", "wrong", "revoked", "expired", "journal", "missing"]) {
    await db.exec("SAVEPOINT attempt");
    const count = writes();
    let wrote = false;
    const inspected = await inspect(async (req) => {
      const res = await transport(req);
      if (req.url.endsWith("/prepare")) {
        wrote = true;
        if (fault === "lost") throw Error("reply lost");
        if (fault === "wrong") return Response.json(selectionFor(A.body), { headers: res.headers });
        if (fault === "revoked") service.disabledAdmissionReferences = ["second"];
        if (fault === "expired") state.now = B.body.grant.expiresAt;
      } else if (wrote && (fault === "journal" || fault === "missing")) {
        const proof = (await res.json()) as object;
        return Response.json(
          {
            ...proof,
            ...(fault === "journal"
              ? { journal: { ...service.journal, restoreAnchorSha256: h("e") } }
              : { successorAdmission: null }),
          },
          { headers: res.headers },
        );
      }
      return res;
    });
    await assert.rejects(inspected.prepare(scope), fault);
    assert.deepEqual(await journal.retainedSelection(B.body), prepared);
    service.disabledAdmissionReferences = [];
    state.now = B.body.grant.validFrom;
    const recovered = await inspect();
    assert.equal(recovered.successorAdmission?.state, "absent");
    await assert.rejects(inspected.prepare(scope));
    await assert.rejects(recovered.prepare(scope));
    assert.equal(writes(), count + 1);
    await db.exec("ROLLBACK TO attempt; RELEASE attempt");
  }
  const count = writes();
  const raced = await inspect();
  const ready = await inspect();
  assert.deepEqual(await ready.prepare(scope), prepared);
  const after = await inspect();
  assert.deepEqual(after.successorAdmission, {
    state: "absent",
    selectionDigest: prepared.selectionDigest,
    grantDigest: B.body.grant.sha256,
    admissionReference: "second",
  });
  await assert.rejects(ready.prepare(scope));
  await assert.rejects(raced.prepare(scope));
  assert.equal(writes(), count + 1);
  assert.deepEqual(await journal.observation(A.body, previousAdmission.selectionDigest), previousAdmission);
  assert.deepEqual(await budgets(), before);
  assert.equal((await db.prepare("SELECT * FROM spending_reservations").all()).results.length, 0);
  t.diagnostic(
    "Attached predecessor retained. Successor prepared once, unattached. Budgets unchanged, no reservations.",
  );
});

test("Linux renewal attaches prepared B once and reads attached B without replaying the write", async (t) => {
  const { input, A, B, scope, previousAdmission, journal, service, requests, db } = await linuxRenewal(t);
  const inspect = () => inspectWeb2ManagedRenewalAttachment(input);
  const budgets = async () =>
    (await db.prepare("SELECT * FROM spending_budgets ORDER BY rowid").all()).results;
  const before = await budgets();
  await assert.rejects(inspect());
  assert.equal(await journal.retainedSelection(B.body), null);
  const { selectionDigest } = await (await inspectWeb2ManagedRenewal(input)).prepare(scope);
  requests.length = 0;
  const stale = await inspect();
  const { attach, ...proof } = await inspect();
  const expected = { selectionDigest, grantDigest: B.body.grant.sha256, admissionReference: "second" };
  assert.deepEqual(proof, {
    journal: service.journal,
    previousAdmission,
    currentSelectionDigest: selectionDigest,
    successorAdmission: { ...expected, state: "absent" },
  });
  await assert.rejects(attach(previousAdmission.selectionDigest));
  assert.equal(requests.length, 2);
  const attached = { ...expected, state: "attached" };
  const pending = attach(selectionDigest);
  await assert.rejects(attach(selectionDigest));
  assert.deepEqual(await pending, attached);
  await assert.rejects(attach(selectionDigest));
  await assert.rejects(stale.attach(selectionDigest));
  const recovered = await inspect();
  assert.deepEqual(recovered.successorAdmission, attached);
  await assert.rejects(recovered.attach(selectionDigest));
  const read = "renewal-attachment";
  assert.deepEqual(
    requests.map((req) => req.url.split("/").at(-1)),
    [read, read, read, "renewal-attach", read, read, read],
  );
  for (const request of requests) {
    assert.equal(request.redirect, "manual");
    assert.equal(request.cache, "no-store");
    assert.deepEqual(
      await request.json(),
      {
            ...(request.url.endsWith("/renewal-attach") ? {journal:service.journal} : {}),
            scope,
            previousSelectionDigest: previousAdmission.selectionDigest,
            selectionDigest,
            previousRegistrationDigest: hashJson(A),
            registrationDigest: hashJson(B),
          },
    );
  }
  await assert.rejects(inspectWeb2ManagedRenewal(input));
  assert.deepEqual(await journal.observation(A.body, previousAdmission.selectionDigest), previousAdmission);
  assert.deepEqual(await budgets(), before);
  assert.equal((await db.prepare("SELECT * FROM spending_reservations").all()).results.length, 0);
  t.diagnostic("One attach request for B. A and both budgets unchanged. No reconcile or reservations.");
});

test("Linux renewal refuses uncertain attachment reads and rechecks live authority before dispatch", async (t) => {
  const { input, B, service, journal, requests, state, transport } = await linuxRenewal(t);
  const { selectionDigest } = await journal.prepare(B.body);
  const inspect = (send = transport) => inspectWeb2ManagedRenewalAttachment({ ...input, transport: send });
  for (const invalid of [null, "unknown", "attaching"]) {
    await assert.rejects(
      inspect(async (request) => {
        const response = await transport(request);
        const proof = (await response.json()) as { successorAdmission: object };
        return Response.json(
          {
            ...proof,
            successorAdmission: invalid && { ...proof.successorAdmission, state: invalid },
          },
          { headers: response.headers },
        );
      }),
    );
  }
  const revoked = await inspect();
  service.disabledAdmissionReferences = ["first"];
  await assert.rejects(revoked.attach(selectionDigest));
  service.disabledAdmissionReferences = [];
  const changed = await inspect();
  state.files.successor = input.previous;
  await assert.rejects(changed.attach(selectionDigest));
  state.files.successor = input.successor;
  let shift = false;
  const moved = await inspect(async (request) => {
    const response = await transport(request);
    if (!shift) return response;
    return Response.json(
      {
        ...((await response.json()) as object),
        journal: { ...service.journal, epoch: h("e") },
      },
      { headers: response.headers },
    );
  });
  shift = true;
  moved.journal.epoch = h("e");
  await assert.rejects(moved.attach(selectionDigest));
  await journal.beginAttach(B.body, selectionDigest);
  await assert.rejects(inspect());
  assert.ok(requests.every((request) => request.url.endsWith("/renewal-attachment")));
});

// Each real attach owns a SQLite transaction, so isolate attempts by database.
for (const fault of [
  "lost",
  "wrong",
  "unknown",
  "absent",
  "revoked",
  "expired",
  "lease",
  "journal",
  "stale",
  "outage",
]) {
  test(`Linux renewal rejects ${fault} attachment evidence and never repeats attach`, async (t) => {
    const { input, B, previousAdmission, journal, service, requests, state, transport } =
      await linuxRenewal(t);
    const { selectionDigest } = await journal.prepare(B.body);
    t.after(() => {
      duringRead = async () => {};
    });
    let wrote = false;
    const inspected = await inspectWeb2ManagedRenewalAttachment({
      ...input,
      transport: async (request) => {
        const response = await transport(request);
        if (request.url.endsWith("/renewal-attach")) {
          wrote = true;
          if (fault === "lost") throw Error("reply lost");
          if (fault === "wrong") return Response.json(previousAdmission, { headers: response.headers });
          if (fault === "unknown" || fault === "absent")
            return Response.json(
              { ...((await response.json()) as object), state: fault },
              { headers: response.headers },
            );
          if (fault === "revoked") service.disabledAdmissionReferences = ["second"];
          if (fault === "expired") state.now = B.body.grant.expiresAt;
          if (fault === "lease") state.held = false;
          if (fault === "outage")
            duringRead = async () => {
              throw Error("observer offline");
            };
        } else if (wrote && (fault === "journal" || fault === "stale")) {
          const proof = (await response.json()) as { successorAdmission: object };
          return Response.json(
            {
              ...proof,
              ...(fault === "journal"
                ? { journal: { ...service.journal, restoreAnchorSha256: h("e") } }
                : { successorAdmission: { ...proof.successorAdmission, state: "absent" } }),
            },
            { headers: response.headers },
          );
        }
        return response;
      },
    });
    await assert.rejects(inspected.attach(selectionDigest), fault);
    duringRead = async () => {};
    service.disabledAdmissionReferences = [];
    state.now = B.body.grant.validFrom;
    state.held = true;
    await assert.rejects(inspected.attach(selectionDigest));
    const observed = await inspectWeb2ManagedRenewalAttachment(input);
    assert.equal(observed.successorAdmission.state, "attached", fault);
    await assert.rejects(observed.attach(selectionDigest));
    assert.deepEqual(
      requests.filter((req) => !req.url.endsWith("/renewal-attachment")).map((req) => req.url),
      [service.origin + "/v1/managed-publishing/renewal-attach"],
      fault,
    );
  });
}

test("renewal attachment fails before commit or remains verifiably attached after an observer interruption", async (t) => {
  const { admission, db, DB, scope, bearer, A, B, service, trust, first, journal } = await rotation(t);
  const { selectionDigest } = await journal.prepare(B.body);
  const body = {
    scope,
    previousSelectionDigest: first.selectionDigest,
    selectionDigest,
    previousRegistrationDigest: hashJson(A),
    registrationDigest: hashJson(B),
  };
  const call = (action: string, payload: unknown) =>
    admission({
      DB,
      MANAGED_PUBLISHING_CONFIGURATION_JSON: canonical(service),
      SERVICE_CONFIGURATION_TRUST_JSON: canonical(trust),
    }).fetch(
      new Request(service.origin + "/v1/managed-publishing/" + action, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + bearer,
          "x-pirate-installation": scope.hostInstallationId,
          "x-pirate-admission": B.body.admissionReference,
        },
        body: canonical(payload),
      }),
    );
  const attach = () => call("renewal-attach", { ...body, journal: service.journal });
  duringRead = async () => {};
  assert.equal((await call("renewal-attach", { ...body, journal: { ...service.journal, epoch: h("6") } })).status, 409);
  assert.equal((await journal.row(selectionDigest))?.state, "prepared");
  const state = async () => (await journal.observation(B.body, selectionDigest)).state;
  const budgets = () => db.prepare("SELECT * FROM spending_budgets ORDER BY rowid").all();
  const before = await budgets();
  let reads = 0;
  t.after(() => {
    duringRead = async () => {};
  });
  duringRead = async () => {
    if (++reads === 2) throw Error("canonical observer unavailable");
  };
  assert.equal((await attach()).status, 503);
  assert.notEqual(await state(), "unknown");
  assert.equal(await state(), "attached");
  duringRead = async () => {};
  const stored = await journal.row(selectionDigest);
  assert.equal((await call("renewal-attachment", body)).status, 200);
  assert.equal((await attach()).status, 409);
  assert.deepEqual(await journal.row(selectionDigest), stored);
  assert.deepEqual(await budgets(), before);
  assert.equal((await db.prepare("SELECT * FROM spending_reservations").all()).results.length, 0);
});

test("concurrent renewal attachment has a single winner and never repairs missing budgets or changes the predecessor", async (t) => {
  const { admission, db, DB, scope, bearer, A, B, service, trust, first, journal } = await rotation(t);
  const { selectionDigest } = await journal.prepare(B.body);
  const body = {
    scope,
    previousSelectionDigest: first.selectionDigest,
    selectionDigest,
    previousRegistrationDigest: hashJson(A),
    registrationDigest: hashJson(B),
  };
  const attach = () =>
    admission({
      DB,
      MANAGED_PUBLISHING_CONFIGURATION_JSON: canonical(service),
      SERVICE_CONFIGURATION_TRUST_JSON: canonical(trust),
    }).fetch(
      new Request(service.origin + "/v1/managed-publishing/renewal-attach", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + bearer,
          "x-pirate-installation": scope.hostInstallationId,
          "x-pirate-admission": B.body.admissionReference,
        },
        body: canonical({ ...body, journal: service.journal }),
      }),
    );
  const prior = await journal.row(first.selectionDigest);
  const original = await journal.row(selectionDigest);
  duringRead = async () => {};
  const prepare = db.prepare.bind(db);
  for (const sql of [
    "DELETE FROM spending_budgets WHERE asset='songs'",
    "UPDATE spending_budgets SET ceiling='0' WHERE asset='recognition_requests'",
    "UPDATE managed_publishing_admissions SET state='attaching',attached_at=NULL WHERE admission_reference='first'",
    "UPDATE managed_publishing_registrations SET state='revoked' WHERE admission_reference='second'",
    "UPDATE managed_publishing_installation SET epoch='changed'",
    "DELETE FROM owner_budget_windows",
  ]) {
    await db.exec("SAVEPOINT race");
    let mutated: Promise<void> | undefined;
    db.prepare = (query) => {
      if (!mutated && /UPDATE managed_publishing_admissions/.test(query)) mutated = db.exec(sql);
      return prepare(query);
    };
    try {
      const response = await attach();
      assert(mutated, sql);
      await mutated;
      assert.equal(response.status, 409, sql);
      assert.deepEqual(await journal.row(selectionDigest), original);
    } finally {
      db.prepare = prepare;
      await db.exec("ROLLBACK TO race;RELEASE race");
    }
  }
  const pair = await Promise.all([attach(), attach()]);
  assert.deepEqual(pair.map((res) => res.status).sort(), [200, 409]);
  assert.deepEqual(await journal.row(first.selectionDigest), prior);
  assert.equal((await journal.row(selectionDigest))?.state, "attached");
});
