// Exercise the publishing Worker, signed requests, journal and SQLite budgets.
// Simulate the external Directory, canonical host, ready receipt and IPFS only.
import assert from "node:assert/strict";
import { type TestContext } from "node:test";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { sha256, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { openSqliteD1 } from "../../deploy/linux/d1-sqlite.ts";
import { canonical, hashJson, hashText } from "../../packages/community/common.ts";
import { createLyrics } from "../../packages/community/lyric-manifest.ts";
import { preparePin } from "../../packages/community/ipfs.ts";
import { signServiceRequest } from "../../packages/moderation/pairing.ts";
import { admissionId } from "../../packages/moderation/admission-store.ts";
import { acceptedIntent, reservationId } from "../../packages/recognition/intent.ts";
import {
  provisionManagedPublishingInputs,
  selectionFor,
  type ManagedPublishingConfiguration,
  type ManagedPublishingRegistration,
} from "../../packages/release/managed-publishing-admission.ts";
import type { ManagedPublishingEnv } from "../../services/managed-publishing-worker.ts";
import { renewalFixture } from "./web2-publishing-renewal.ts";
import { h } from "./web2-directory.ts";

export async function readPinnedManagedCommunity(r: ManagedPublishingRegistration) {
  return (r.registrationOriginal.plan as { config: unknown }).config;
}
let host: ReturnType<typeof canonicalHost>;
export function canonicalCommunityClient() {
  return host;
}
function canonicalHost(f: Awaited<ReturnType<typeof renewalFixture>>, acceptedAt: number) {
  const { communityId, ownerWallet, postsContract, origin } = f.scope;
  const config = f.draft.configuration,
    profile = config.policies.recognition!;
  const jobId = "publication:offline",
    postId = h("3");
  const audio = new TextEncoder().encode("offline audio");
  const context = {
    jobId,
    admissionId: admissionId(communityId, jobId),
    postId,
    authorId: h("4"),
    recipient: ownerWallet,
    lineage: "root",
    rating: "general",
    lyrics: createLyrics({ chainId: 6343, postsContract, communityId, postId }, "fixture"),
  };
  const intent = acceptedIntent({
    schema: "pirate.recognition-accepted-intent/1",
    namespace: profile.namespace,
    profileSha256: profile.sha256,
    communityId,
    communityOrigin: origin,
    configurationRevision: 1,
    jobId,
    submissionId: "offline",
    inputHash: h("1"),
    authoritySha256: h("2"),
    ownerAuthorizationSha256: h("3"),
    creatorKey: "eip155:6343:" + ownerWallet,
    postId,
    publicationRevision: 1,
    audioSha256: sha256(audio),
    audioBytes: audio.byteLength,
    audioObjectKey: "staging/offline",
    audioRevision: 1,
    audioEtag: "offline",
    metadataSha256: h("5"),
    termsRevision: 1,
    termsSha256: h("6"),
    allowsDerivatives: false,
    acceptedAt,
  });
  return {
    context,
    async read(id: string) {
      assert.equal(id, jobId);
      return { intent, config, context, title: "fixture", lyrics: "fixture" };
    },
    async audio() {
      return audio;
    },
    async ready() {
      return {
        intentSha256: hashJson(intent),
        reservationId: reservationId(intent),
        recordingId: h("7"),
        expiresAt: Math.floor(acceptedAt / 1000) + 600,
      };
    },
  };
}

export async function managedInflight(
  t: TestContext,
  recognition?: { signer: string; providerBindingSha256: string },
) {
  const denied = t.mock.method(globalThis, "fetch", async () => {
    throw Error("unexpected network");
  });
  const synthetic = new Map(
    [
      ["services/shared-recognition-configuration.ts", "readPinnedManagedCommunity"],
      ["packages/recognition/canonical-transport.ts", "canonicalCommunityClient"],
    ].map(([path, name]) => [new URL("../../" + path, import.meta.url).href, name] as const),
  );
  const hook = registerHooks({
    load(url, ctx, next) {
      const substitute = synthetic.get(url);
      return substitute
        ? {
            format: "module",
            shortCircuit: true,
            source: `export { ${substitute} } from ${JSON.stringify(import.meta.url)};`,
          }
        : next(url, ctx);
    },
  });
  t.after(() => {
    hook.deregister();
    assert.equal(denied.mock.callCount(), 0);
  });
  const { configuredPublishingAdmission } = await import("../../services/managed-publishing-admission.ts");
  const { default: worker } = await import("../../services/managed-publishing-worker.ts");
  const db = openSqliteD1(":memory:"),
    DB = db as unknown as D1Database;
  t.after(() => db.close());
  for (const file of [
    "apps/managed-moderation/migrations/0001_managed",
    "apps/managed-moderation/migrations/0002_release_operations",
    "apps/managed-moderation/migrations/0004_owner_budget_windows",
    "packages/release/schema/managed-publishing-admission",
    "packages/release/schema/managed-publishing-admission-window-rotation",
  ])
    await db.exec(await readFile(new URL("../../" + file + ".sql", import.meta.url), "utf8"));
  const publisher = privateKeyToAccount(generatePrivateKey()),
    moderator = generatePrivateKey();
  const bearer = "offline".repeat(6);
  const f = await renewalFixture(bearer, {
    publisher: publisher.address.toLowerCase() as Hex,
    recognition,
    moderationSigner: privateKeyToAccount(moderator).address.toLowerCase() as Hex,
  });
  const { communityId, hostInstallationId } = f.scope;
  host = canonicalHost(f, Date.now());
  const audio = await host.audio(),
    cid = (await preparePin(audio, "audio/mpeg")).uri.slice(7);
  let adds = 0;
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const env = (config: ManagedPublishingConfiguration) =>
    ({
      DB,
      MANAGED_PUBLISHING_PROFILE: "managed-web2",
      MANAGED_PUBLISHING_CONFIGURATION_JSON: canonical(config),
      SERVICE_CONFIGURATION_TRUST_JSON: canonical(f.service.trust),
      SERVICE_ORIGIN: config.origin,
      SERVICE_PROFILE_HASH: h("9"),
      SERVICE_BUDGET_PERIOD: "offline",
      SERVICE_REQUEST_CAP: "1",
      MODERATION_SIGNER_PRIVATE_KEY: moderator,
      FILEBASE_IPFS_TOKEN: "offline",
      ACRCLOUD_HOST: "identify-eu-west-1.acrcloud.com",
      async PIN_TRANSPORT(request: Request) {
        const url = new URL(request.url);
        if (url.pathname === "/api/v0/add") {
          adds++;
          throw Error("simulated lost reply");
        }
        if (url.pathname === "/api/v0/pin/ls" && url.searchParams.get("arg") === cid) {
          entered.resolve();
          await release.promise;
          return Response.json({ Keys: { [cid]: { Type: "recursive" } } });
        }
        if (url.pathname === "/ipfs/" + cid) return new Response(audio);
        throw Error("unexpected fixture request");
      },
    }) as ManagedPublishingEnv;
  // The reservation fence and renewal-attach both sample SQLite unixepoch().
  // Warm imports before starting this short real-time window.
  await import("../../services/managed-moderation.ts");
  const cut = Math.floor(Date.now() / 1000) + 4;
  const first = f.config("first", cut - 600, cut),
    second = f.config("second", cut, cut + 600);
  const A = first.registrations[0].body,
    B = second.registrations[0].body;
  const call = async (config: ManagedPublishingConfiguration, action: string, body: unknown) => {
    const r = config.registrations[0].body;
    const response = await worker.fetch(
      new Request(config.origin + "/v1/managed-publishing/" + action, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-pirate-installation": hostInstallationId,
          "x-pirate-admission": r.admissionReference,
          authorization: "Bearer " + bearer,
        },
        body: canonical(body),
      }) as Parameters<typeof worker.fetch>[0],
      env(config),
    );
    assert.equal(response.status, 200, await response.clone().text());
  };
  await provisionManagedPublishingInputs(DB, first, f.service.trust);
  await call(first, "prepare", { scope: f.scope });
  await call(first, "attach", { selectionDigest: selectionFor(A).selectionDigest });
  const service = configuredPublishingAdmission(env(second));
  const rotate = async () => {
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, cut * 1000 + 20 - Date.now())));
    await provisionManagedPublishingInputs(DB, second, f.service.trust);
    await assert.rejects(service.attached(communityId), /managed_attachment_unavailable/);
    await call(second, "prepare", { scope: f.scope });
    await call(second, "renewal-attach", {
      scope: f.scope,
      selectionDigest: selectionFor(B).selectionDigest,
      previousSelectionDigest: selectionFor(A).selectionDigest,
      previousRegistrationDigest: hashJson(first.registrations[0]),
      registrationDigest: hashJson(second.registrations[0]),
      journal: second.journal,
    });
    assert.deepEqual((await service.attached(communityId)).registration, B);
  };
  let nonce = 0;
  const pin = async (config: ManagedPublishingConfiguration, status: boolean, role = "audio") => {
    const issuedAt = Math.floor(Date.now() / 1000);
    const signed = await signServiceRequest(
      publisher,
      {
        action: status ? "release_pin_status" : "release_pin",
        communityId,
        communityOrigin: f.scope.origin,
        serviceOrigin: config.origin,
        configurationRevision: 1,
        nonce: hashText(String(++nonce)),
        issuedAt,
        expiresAt: issuedAt + 120,
      },
      { context: host.context, role },
    );
    const res = await worker.fetch(
      new Request(config.origin + "/v1/owner-releases/pin" + (status ? "/status" : ""), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: canonical(signed),
      }) as Parameters<typeof worker.fetch>[0],
      env(config),
    );
    return {
      status: res.status,
      body: (await res.json()) as {
        operationId: string;
        grantSha256: string;
        result: { state: string };
        error?: string;
      },
    };
  };
  return {
    host,
    A,
    B,
    first,
    second,
    db,
    DB,
    service,
    communityId,
    rotate,
    worker,
    env,
    pin,
    entered,
    release,
    adds: () => adds,
  };
}
