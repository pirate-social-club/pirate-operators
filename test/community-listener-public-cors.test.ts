// Mounted communityFetch HTTP boundary for the signed-out listener entrance:
// scoped public CORS, private/session non-CORS isolation, and verified mirror CIDs.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { privateKeyToAccount } from "viem/accounts";
import {
  communityFetch,
  type CommunityDependencies,
  type CommunityEnv,
} from "../services/community-application.ts";
import { CommunityError } from "../packages/community/common.ts";
import { validateConfig } from "../packages/community/config-manifest.ts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import type { OwnerProfile } from "../packages/community-profile/contracts.ts";
import { firstSong } from "../services/first-song-profile.ts";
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

    // Error responses on the four public GET routes preserve CORS so outages are observable.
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
