// Mounted communityFetch HTTP boundary for the signed-out listener entrance:
// scoped public CORS, private/session non-CORS isolation, and verified mirror CIDs.
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  communityFetch,
  keptPublicAnswers,
  type CommunityDependencies,
  type CommunityEnv,
} from "../services/community-application.ts";
import { canonical, CommunityError, hashText } from "../packages/community/common.ts";
import { validateConfig } from "../packages/community/config-manifest.ts";
import { enrollmentDocument } from "../packages/community/hosted-enrollment.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { nativeCanonical } from "../packages/community/native-business-binding.ts";
import { web2ProfileDocument } from "../packages/community/web2-directory.ts";
import { initializeWeb2NativeOriginal } from "../packages/community/web2-native-business-binding.ts";
import { linuxWeb2DraftFrom } from "../packages/community-setup/linux-web2-profile.ts";
import { renderFullNativeConfig, type NativeGraph } from "../deploy/linux/full-native-config.ts";
import { signRecord } from "../deploy/linux/installed-records.ts";
import { authenticateWeb2InstallationAuthorization } from "../deploy/linux/web2-profile-authority.ts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import type { OwnerProfile } from "../packages/community-profile/contracts.ts";
import { communityIpfsTransport } from "../services/community-deployment-profile.ts";
import { firstSong } from "../services/first-song-profile.ts";
import linuxApplication from "../services/linux-community.ts";
import { hostedFixture } from "./fixtures/hosted-community-enrollment.ts";
import { releasePostsFixture } from "./fixtures/release-posts.ts";
import { communityRuntime } from "./community-runtime.ts";

const learner = privateKeyToAccount(`0x${"21".repeat(32)}`);
const publisher = privateKeyToAccount(`0x${"22".repeat(32)}`);
const validCidA = "bafybeiek7slnlpqujqvp2keupmm2oeqhtoctnpocd52ouhlsz66srfs4g4";
const validCidB = "bafybeib4u44okyk7y4su5d2lookonxpz2edav7rq7ss2yiigvwj6iaazsm";

async function createFixture(overrides: Partial<CommunityEnv> = {}) {
  const runtime = await communityRuntime();
  try {
    const sql = await readFile(
      new URL(
        "../apps/community-wizard/infra/migrations/0019_community_profiles.sql",
        import.meta.url,
      ),
      "utf8",
    );
    await runtime.db.batch(
      sql
        .replace(/--[^\n]*/g, "")
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => runtime.db.prepare(s)),
    );
    const deployment = JSON.parse(
      await readFile(
        new URL(
          "../docs/deployments/first-song-managed-20261105.configuration.json",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    const config = validateConfig({
      ...deployment.configuration,
      publisher: publisher.address.toLowerCase(),
    });
    const posts = releasePostsFixture(publisher, config);
    let failConfiguration = false;
    const env = {
      DB: runtime.db,
      MEDIA: runtime.media,
      JOBS: {
        send: async () => {
          throw Error("unexpected local publication dispatch");
        },
      },
      ASSETS: { fetch: async () => new Response("asset body") },
      COMMUNITY_NAME: firstSong.name,
      PLAN_ID: firstSong.planId,
      APPLICATION_PROFILE_HASH: `0x${"a".repeat(64)}`,
      CREATOR_PROFILE_HASH: `0x${"b".repeat(64)}`,
      ...overrides,
    } as unknown as CommunityEnv;
    const ports: CommunityDependencies = {
      configuration: async () => {
        if (failConfiguration)
          throw new CommunityError("community_authority_unavailable", 503);
        return config;
      },
      publicReads: { client: posts.client, profile: posts.profile },
      verifyLogin: verifyLoginOffline,
      creatorHealth: async () => false,
    };
    const call = (
      path: string,
      init: RequestInit = {},
      host: string = firstSong.origin,
    ) => communityFetch(new Request(host + path, init), env, ports);
    const post = (
      path: string,
      body: unknown,
      headers: Record<string, string> = {},
    ) =>
      call(path, {
        method: "POST",
        headers: {
          origin: firstSong.origin,
          "content-type": "application/json",
          ...headers,
        },
        body: JSON.stringify(body),
      });
    const challenge = (await (
      await post("/api/auth/challenge", { address: learner.address })
    ).json()) as { id: string; message: string };
    const verified = await post("/api/auth/verify", {
      id: challenge.id,
      signature: await learner.signMessage({ message: challenge.message }),
    });
    assert.equal(verified.status, 200);
    const session = (await verified.json()) as { csrf: string };
    const auth = {
      cookie: verified.headers.get("set-cookie")!.split(";")[0]!,
      "x-csrf-token": session.csrf,
    };
    return {
      ...runtime,
      env,
      call,
      post,
      auth,
      setConfigurationFailure(value: boolean) {
        failConfiguration = value;
      },
    };
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
}

test("public listener GET routes send wildcard CORS without credentials while private, session, capability and non-GET routes send none", async () => {
  const f = await createFixture();
  try {
    const ownerResponse = await f.call("/api/profile/owner", { headers: f.auth });
    assert.equal(ownerResponse.status, 200);
    assert.equal(ownerResponse.headers.get("access-control-allow-origin"), null);
    assert.equal(ownerResponse.headers.get("vary"), "Cookie");
    const owner = (await ownerResponse.json()) as OwnerProfile;

    for (const path of [
      "/.well-known/pirate-client.json",
      "/api/public/community",
      "/api/feed",
      `/api/public/authors?ids=${owner.profile.authorId}`,
    ]) {
      const response = await f.call(path, {
        headers: { origin: "https://jazleeuw.eth.limo" },
      });
      assert.equal(response.status, 200, path);
      assert.equal(
        response.headers.get("access-control-allow-origin"),
        "*",
        path,
      );
      assert.equal(
        response.headers.get("access-control-allow-credentials"),
        null,
        path,
      );
      assert.equal(response.headers.get("set-cookie"), null, path);
      assert.equal(response.headers.get("vary"), null, path);
    }

    // Error responses on the public GET routes preserve CORS so outages are observable.
    const badAuthors = await f.call("/api/public/authors?ids=not-a-hex-id", {
      headers: { origin: "https://jazleeuw.eth.limo" },
    });
    assert.equal(badAuthors.status, 400);
    assert.equal(badAuthors.headers.get("access-control-allow-origin"), "*");

    f.setConfigurationFailure(true);
    const failedFeed = await f.call("/api/feed", {
      headers: { origin: "https://jazleeuw.eth.limo" },
    });
    assert.equal(failedFeed.status, 503);
    assert.equal(failedFeed.headers.get("access-control-allow-origin"), "*");
    f.setConfigurationFailure(false);

    // Non-listener, private, wrong-host, and non-GET routes must never emit CORS.
    const nonCorsCases: Array<[string, RequestInit?, string?]> = [
      ["/api/session"],
      ["/api/session", { headers: f.auth }],
      ["/api/capabilities"],
      ["/api/profile/owner"],
      [`/api/public/authors/${owner.profile.authorId}`],
      [`/api/public/authors/${owner.profile.authorId}/activity`],
      ["/.well-known/pirate-community.json"],
      ["/health"],
      ["/"],
      ["/api/feed", { method: "POST" }],
      ["/api/public/songs", { method: "POST" }],
      [`/api/public/authors?ids=${owner.profile.authorId}`, { method: "POST" }],
      ["/api/feed", {}, "https://wrong.example"],
      [
        `/api/public/authors?ids=${owner.profile.authorId}`,
        {},
        "https://wrong.example",
      ],
    ];
    for (const [path, init, host] of nonCorsCases) {
      const response = await f.call(path, init, host);
      assert.equal(
        response.headers.get("access-control-allow-origin"),
        null,
        `${init?.method ?? "GET"} ${host ?? ""}${path}`,
      );
    }
  } finally {
    await f.dispose();
  }
});

test("client bootstrap exposes validated immutable mirror CIDs and rejects malformed mirror configuration", async () => {
  const defaults = await createFixture();
  try {
    const res = await defaults.call("/.well-known/pirate-client.json");
    assert.equal(res.status, 200);
    const body = (await res.json()) as { mirrors: string[] };
    assert.deepEqual(body.mirrors, []);
  } finally {
    await defaults.dispose();
  }

  const configured = await createFixture({
    COMMUNITY_MIRRORS_JSON: JSON.stringify([validCidA, validCidB]),
  });
  try {
    const res = await configured.call("/.well-known/pirate-client.json");
    assert.equal(res.status, 200);
    const body = (await res.json()) as { mirrors: string[] };
    assert.deepEqual(body.mirrors, [validCidA, validCidB]);
  } finally {
    await configured.dispose();
  }

  for (const invalid of [
    "not-json",
    JSON.stringify({ cid: validCidA }),
    JSON.stringify([validCidA, validCidA]),
    JSON.stringify(["https://jazleeuw.eth.limo"]),
    JSON.stringify(["QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG"]),
    JSON.stringify([validCidA.toUpperCase()]),
  ]) {
    const broken = await createFixture({ COMMUNITY_MIRRORS_JSON: invalid });
    try {
      const res = await broken.call("/.well-known/pirate-client.json");
      assert.equal(res.status, 503, invalid);
      const body = (await res.json()) as { error: string };
      assert.equal(body.error, "invalid_community_mirrors", invalid);
    } finally {
      await broken.dispose();
    }
  }
});

test("Linux installed service renders and preserves COMMUNITY_MIRRORS_JSON through installedOriginal", async () => {
  const mirrorsJson = JSON.stringify([validCidA]);
  const scope = "a".repeat(64);
  const graph: NativeGraph = {
    installationId: "listener-mirror-fixture",
    durableScope: scope,
    releaseRoot: "/fixture/release",
    schemaPath: "/fixture/release/workerd.capnp",
    stateRoots: {
      database: "/fixture/db",
      objects: "/fixture/objects",
      jobs: "/fixture/jobs",
      scheduler: "/fixture/scheduler",
      readiness: "/fixture/readback",
    },
    socket: "/fixture/control.sock",
    applicationBindings: [{ name: "COMMUNITY_MIRRORS_JSON", text: mirrorsJson }],
    secretBindings: [],
    actors: [],
    requiredRoles: ["application", "database", "objects", "jobs", "scheduler", "assets"],
    queueConfiguration: { scope },
    maintenanceConfiguration: { scope },
    directoryRuntimeBinding: '{"fixture":"linux-mirror-binding"}',
    allowedOrigins: [],
    listenAddress: "127.0.0.1:8443",
    tls: { keyFile: "/fixture/secrets/tls.key", certificateFile: "/fixture/secrets/tls.crt" },
    migrationPlanFile: "/fixture/plan.json",
    probePlanFile: "/fixture/probes.json",
    readbackKeyFile: "/fixture/secrets/readback.key",
  };
  const rendered = renderFullNativeConfig(graph, "serve", "1".repeat(64));
  assert.ok(
    rendered.includes(`(name="COMMUNITY_MIRRORS_JSON",text=${JSON.stringify(mirrorsJson)})`),
    "renderFullNativeConfig should emit COMMUNITY_MIRRORS_JSON on the application worker",
  );

  const hosted = await hostedFixture({ challengeSeconds: 20 }, { chainId: 6343 });
  const runtime = await communityRuntime();
  try {
    hosted.state.clock = Math.floor(Date.now() / 1000);
    const origin = "https://installed-listener.example";
    const input = await hosted.permissionless();
    input.config.app.origin = origin;
    input.config.feed.endpoint = origin + "/api/feed";
    const configurationBytes = new TextEncoder().encode(canonical(input.config));
    const configurationPin = await preparePin(configurationBytes, "application/json");
    hosted.pins.set(configurationPin.uri, configurationBytes);
    input.body.config = input.config;
    input.body.uri = configurationPin.uri;
    const prepared = await hosted.prepare(input);

    const deployment = {
      schema: "pirate.community-deployment/2" as const,
      origin,
      name: input.config.app.label,
      planId: hashText("linux-installed-mirror-test").slice(2),
      postingPeriod: "linux-installed-mirror-test",
      rpcUrl: hosted.proxyUrl,
      ipfsGateways: [hosted.proxyUrl],
      managedOrigin: "https://managed.example",
      directoryProfile: web2ProfileDocument(input.profile),
      posts: hosted.posts,
      freshness: { maxSafeBlockAgeSeconds: "600" },
    };
    const draft = linuxWeb2DraftFrom({
      schema: "pirate.linux-web2-draft/1",
      name: deployment.name,
      origin: deployment.origin,
      deployment,
      configuration: input.config,
      enrollment: {
        schema: "pirate.hosted-enrollment-status/1",
        enrollmentId: prepared.e.id,
        communityId: input.config.communityId,
        installationId: input.config.installationId,
        profile: deployment.directoryProfile,
        configurationUri: input.body.uri,
        operations: [],
      },
      authorization: {
        enrollment: enrollmentDocument(prepared.e),
        controllerSignature: prepared.auth.controllerSignature,
      },
    });
    const {
      communityId: _community,
      communityKey: _key,
      installationId: _install,
      ...directoryDeployment
    } = draft.enrollment.profile;
    const installEvidence = await authenticateWeb2InstallationAuthorization(
      {
        client: hosted.client,
        deployment: directoryDeployment,
        send: communityIpfsTransport(deployment),
        now: () => BigInt(Math.floor(Date.now() / 1000)),
        maxSafeBlockAgeSeconds: 600n,
        registrar: hosted.policy.registrar,
        registrarRevision: 1n,
      },
      draft,
    );
    const keys = generateKeyPairSync("ed25519");
    const trust = {
      keyId: "linux-mirror-fixture",
      spki: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    };
    const privateKey = keys.privateKey.export({ format: "der", type: "pkcs8" });
    const installationPlan = {
      schema: "pirate.linux-web2-install-plan/1" as const,
      planId: "web2-" + prepared.e.id.slice(2),
      installationId: "linux-mirror-fixture-installation",
      durableScope: scope,
      generation: 1,
      draft,
      releaseArtifactDigest: ("0x" + "b".repeat(64)) as Hex,
      releaseSourceDigest: ("0x" + "c".repeat(64)) as Hex,
      targetDigest: "d".repeat(64),
      hostFingerprint: "fixture-installation",
      enrollment: installEvidence,
      registrationAuthority: {
        registrar: hosted.policy.registrar,
        registrarRevision: hosted.policy.registrarRevision,
        maxSafeBlockAgeSeconds: deployment.freshness.maxSafeBlockAgeSeconds,
      },
    };
    const originalJson = nativeCanonical({
      schema: "pirate.web2-native-application-original/1" as const,
      trust,
      durableScope: scope,
      record: signRecord(installationPlan, trust, privateKey),
      release: signRecord(
        {
          schema: "pirate.complete-linux-web2-release/1" as const,
          artifactDigest: installationPlan.releaseArtifactDigest,
          sourceDigest: installationPlan.releaseSourceDigest,
          graph: {
            installationId: installationPlan.installationId,
            durableScope: scope,
            directoryRuntimeBinding: JSON.stringify(deployment),
          },
        },
        trust,
        privateKey,
      ),
    });

    await runtime.db.batch([
      runtime.db.prepare(`CREATE TABLE native_application_original(
        singleton INTEGER PRIMARY KEY CHECK(singleton=1),
        original_digest TEXT NOT NULL UNIQUE CHECK(length(original_digest)=64),
        original_json TEXT NOT NULL CHECK(json_valid(original_json))
      )`),
      runtime.db.prepare(`CREATE TABLE native_business_bindings(
        kind TEXT NOT NULL CHECK(kind IN ('session','media','learning','submission')),
        record_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        original_digest TEXT NOT NULL REFERENCES native_application_original(original_digest),
        session_hash TEXT UNIQUE REFERENCES community_sessions(session_hash) ON DELETE CASCADE,
        media_id TEXT UNIQUE REFERENCES community_media(id) ON DELETE CASCADE,
        lesson_id TEXT UNIQUE REFERENCES study_lessons(lesson_id) ON DELETE CASCADE,
        submission_id TEXT UNIQUE REFERENCES media_submissions(submission_id) ON DELETE CASCADE,
        proof_json TEXT CHECK(proof_json IS NULL OR json_valid(proof_json)),
        PRIMARY KEY(kind,record_id)
      )`),
      runtime.db.prepare(`CREATE TABLE native_readback_nonces(nonce TEXT PRIMARY KEY CHECK(length(nonce)=64),expires_at INTEGER NOT NULL,
        generation INTEGER NOT NULL CHECK(generation>0),current_json TEXT NOT NULL CHECK(json_valid(current_json)))`),
      runtime.db.prepare(`CREATE TABLE native_binding_guards(id TEXT PRIMARY KEY,valid INTEGER NOT NULL CHECK(valid=1))`),
    ]);
    await initializeWeb2NativeOriginal(runtime.db, originalJson);
    // Every installed database has this table, and the songs are compared with it.
    const catalogue = await readFile(new URL("../packages/community/catalog-obligation.sql", import.meta.url), "utf8");
    await runtime.db.batch(
      catalogue
        .replace(/^--.*$/gm, "")
        .split(/;\s*(?=CREATE\s|$)/)
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => runtime.db.prepare(part)),
    );

    const env = {
      DB: runtime.db,
      MEDIA: runtime.media,
      JOBS: { send: async () => {} },
      ASSETS: { fetch: async () => new Response("fixture assets") },
      COMMUNITY_NAME: deployment.name,
      PLAN_ID: deployment.planId,
      APPLICATION_PROFILE_HASH: hashText("linux-mirror-app"),
      COMMUNITY_PUBLISHER_PRIVATE_KEY: "0x" + "5".padStart(64, "0"),
      MANAGED_PROFILE_HASH: hashText("linux-mirror-managed"),
      COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
      NATIVE_APPLICATION_ORIGINAL_JSON: originalJson,
      COMMUNITY_MIRRORS_JSON: mirrorsJson,
    };

    hosted.state.readInstallation = async (url) =>
      linuxApplication.fetch(new Request(String(url)), env as never);
    const redeemed = await hosted.post("/redeem", prepared.registrationAuth);
    assert.equal(redeemed.status, 200, JSON.stringify(redeemed));
    await hosted.mine();

    const clientRes = await linuxApplication.fetch(
      new Request(origin + "/.well-known/pirate-client.json"),
      env as never,
    );
    assert.equal(clientRes.status, 200, await clientRes.clone().text());
    assert.equal(clientRes.headers.get("access-control-allow-origin"), "*");
    assert.equal(clientRes.headers.get("access-control-allow-credentials"), null);
    const boot = (await clientRes.json()) as {
      canonicalOrigin: string;
      mirrors: string[];
    };
    assert.equal(boot.canonicalOrigin, origin);
    assert.deepEqual(boot.mirrors, [validCidA]);

    const sessionRes = await linuxApplication.fetch(
      new Request(origin + "/api/session"),
      env as never,
    );
    assert.equal(sessionRes.headers.get("access-control-allow-origin"), null);

    // The first good answer of the installed entry also asks for the songs,
    // which this path alone never does. A refused one before it does not.
    const works: Promise<unknown>[] = [],
      ctx = { waitUntil: (work: Promise<unknown>) => { works.push(work); } } as unknown as ExecutionContext,
      songs = async () => {
        await Promise.all(works);
        return keptPublicAnswers.peek(`songs:${input.config.communityId}`) !== undefined;
      };
    const refused = await linuxApplication.fetch(new Request(origin + "/api/missing"), env as never, ctx);
    assert.equal(refused.ok, false);
    assert.equal(await songs(), false);
    const first = await linuxApplication.fetch(
      new Request(origin + "/.well-known/pirate-client.json"), env as never, ctx);
    assert.equal(first.status, 200);
    if (!(await songs())) {
      const feed = await linuxApplication.fetch(new Request(origin + "/api/feed"), env as never);
      assert.fail(`no songs after the first good answer; the feed itself says ${feed.status} ${await feed.text()}`);
    }
  } finally {
    hosted.state.readInstallation = undefined;
    await runtime.dispose();
    await hosted.close();
  }
});
