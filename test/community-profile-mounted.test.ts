// Full communityFetch/D1/session routes. Local SIWE keys and chain catalogue
// are explicit fixtures; no provider, real MOSS or deployed data is contacted.
import test from "node:test";
import { crc32, inflateSync } from "node:zlib";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { privateKeyToAccount } from "viem/accounts";
import {
  communityFetch,
  type CommunityDependencies,
  type CommunityEnv,
} from "../services/community-application.ts";
import { validateConfig } from "../packages/community/config-manifest.ts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import type {
  OwnerProfile,
  ProfileMutationReceipt,
} from "../packages/community-profile/contracts.ts";
import { firstSong } from "../services/first-song-profile.ts";
import { releasePostsFixture } from "./fixtures/release-posts.ts";
import { web2Controller } from "./fixtures/web2-first-song-chain.ts";
import { communityRuntime } from "./community-runtime.ts";
import { rewardTestProfile } from "./manual-rewards-fixture.ts";
import type { RewardsProfile } from "../packages/rewards/contracts.ts";
import { rememberPrizeWallets } from "../services/community-account-block.ts";
import { quicknetRuntimePin } from "../packages/rewards/validation.ts";

const learner = privateKeyToAccount(`0x${"11".repeat(32)}`);
const publisher = privateKeyToAccount(`0x${"12".repeat(32)}`);
async function fixture() {
  const runtime = await communityRuntime();
  try {
    // The numbered prefix is independently qualified by the actual Alchemy
    // tests. This legacy route fixture installs only profile19's simple DDL.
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
    const env = {
      DB: runtime.db,
      MEDIA: runtime.media,
      JOBS: {
        send: async () => {
          throw Error("unexpected local publication dispatch");
        },
      },
      ASSETS: { fetch: async () => new Response("profile fixture asset") },
      COMMUNITY_NAME: firstSong.name,
      PLAN_ID: firstSong.planId,
      APPLICATION_PROFILE_HASH: `0x${"a".repeat(64)}`,
      CREATOR_PROFILE_HASH: `0x${"b".repeat(64)}`,
    } as unknown as CommunityEnv;
    const ports: CommunityDependencies = {
      configuration: async () => config,
      publicReads: { client: posts.client, profile: posts.profile },
      verifyLogin: verifyLoginOffline,
      creatorHealth: async () => false,
    };
    const call = (path: string, init: RequestInit = {}) =>
      communityFetch(new Request(firstSong.origin + path, init), env, ports);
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
    const login = async (account: typeof learner) => {
      const challenge = (await (
        await post("/api/auth/challenge", { address: account.address })
      ).json()) as { id: string; message: string };
      const verified = await post("/api/auth/verify", {
        id: challenge.id,
        signature: await account.signMessage({ message: challenge.message }),
      });
      assert.equal(verified.status, 200);
      const session = (await verified.json()) as { csrf: string };
      return {
        cookie: verified.headers.get("set-cookie")!.split(";")[0]!,
        "x-csrf-token": session.csrf,
      };
    };
    const auth = await login(learner);
    const owner = async (headers = auth) =>
      (await (
        await call("/api/profile/owner", { headers })
      ).json()) as OwnerProfile;
    const save = (body: unknown, headers: Record<string, string> = auth) =>
      call("/api/profile/owner", {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          origin: firstSong.origin,
          ...headers,
        },
        body: JSON.stringify(body),
      });
    return {
      ...runtime,
      call,
      post,
      auth,
      login,
      owner,
      save,
      env,
      ports,
      config,
    };
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
}

test("mounted owner/public routes separate the authenticated account and retain response security", async () => {
  const f = await fixture();
  try {
    assert.equal((await f.call("/api/profile/owner")).status, 401);
    const response = await f.call("/api/profile/owner", { headers: f.auth });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("vary"), "Cookie");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    const owner = (await response.json()) as OwnerProfile;
    assert.equal(owner.schema, "pirate.community-profile-owner/1");
    assert.ok(owner.accountId);
    assert.equal(owner.profile.displayName, null);
    const publicResponse = await f.call(
      "/api/public/authors/" + owner.profile.authorId,
    );
    assert.equal(publicResponse.status, 200);
    const publicText = await publicResponse.text();
    assert.equal(publicText.includes(owner.accountId), false);
    assert.equal(publicText.includes(learner.address.toLowerCase()), false);
    assert.equal(publicText.includes("csrf"), false);
    assert.equal(JSON.parse(publicText).displayName, null);
    assert.equal(
      await (await f.call("/ordinary-route")).text(),
      "profile fixture asset",
    );
  } finally {
    await f.dispose();
  }
});

test("mounted metadata writes require Origin and CSRF and expose only their public allowlist", async () => {
  const f = await fixture();
  try {
    const body = {
      mutationId: "22222222-2222-4222-8222-222222222222",
      expectedRevision: 0,
      displayName: "Mounted fixture",
      bio: null,
      avatarRef: null,
      coverRef: null,
    };
    const put = (headers: Record<string, string>) =>
      f.call("/api/profile/owner", {
        method: "PUT",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
    assert.equal(
      (await put({ cookie: f.auth.cookie, origin: firstSong.origin })).status,
      403,
    );
    assert.equal(
      (await put({ ...f.auth, origin: "https://other.example" })).status,
      403,
    );
    const accepted = await put({ ...f.auth, origin: firstSong.origin });
    assert.equal(accepted.status, 200);
    const owner = (await (
      await f.call("/api/profile/owner", { headers: f.auth })
    ).json()) as OwnerProfile;
    assert.equal(owner.profile.displayName, "Mounted fixture");
    assert.equal(owner.profile.revision, 1);
    const publicResponse = await f.call(
      "/api/public/authors/" + owner.profile.authorId,
    );
    const published = await publicResponse.text();
    assert.equal(JSON.parse(published).displayName, "Mounted fixture");
    assert.equal(published.includes(owner.accountId), false);
    assert.equal(published.includes(learner.address.toLowerCase()), false);
    const receipt = await f.call(
      "/api/profile/owner/mutations/" + body.mutationId,
      { headers: f.auth },
    );
    assert.equal(receipt.status, 200);
    assert.ok(((await receipt.json()) as { receipt: unknown }).receipt);
  } finally {
    await f.dispose();
  }
});

test("mounted profile access stops after real logout and public activity stays a real empty catalogue", async () => {
  const f = await fixture();
  try {
    const owner = (await (
      await f.call("/api/profile/owner", { headers: f.auth })
    ).json()) as OwnerProfile;
    const activity = await f.call(
      "/api/public/authors/" + owner.profile.authorId + "/activity",
    );
    assert.equal(activity.status, 200);
    const page = (await activity.json()) as {
      items: unknown[];
      nextCursor: string | null;
    };
    assert.deepEqual(page.items, []);
    assert.equal(page.nextCursor, null);
    assert.equal((await f.post("/api/logout", {}, f.auth)).status, 200);
    assert.equal(
      (await f.call("/api/profile/owner", { headers: f.auth })).status,
      401,
    );
  } finally {
    await f.dispose();
  }
});

const avatar = {
  publicConsent: true,
  width: 1,
  height: 2,
  rgbaBase64: "AQID/wQFBv8=",
};
const cover = { ...avatar, width: 2, height: 1 };
const upload = () => ({
  mutationId: crypto.randomUUID(),
  expectedRevision: 0,
  displayName: "Public fixture",
  bio: null,
  avatarRef: null,
  coverRef: null,
  uploads: { avatar, cover },
});

// Independently check the PNG envelope, chunk integrity and decoded RGBA rows.
async function checkImage(
  response: Response,
  width: number,
  height: number,
  pixels: Buffer,
) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/png");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  const png = Buffer.from(await response.arrayBuffer());
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  let offset = 8;
  const chunk = (type: string) => {
    const size = png.readUInt32BE(offset);
    const body = png.subarray(offset + 4, offset + 8 + size);
    offset += size + 12;
    assert.equal(body.toString("ascii", 0, 4), type);
    assert.equal(png.readUInt32BE(offset - 4), crc32(body));
    return body.subarray(4);
  };
  const header = chunk("IHDR");
  assert.equal(header.readUInt32BE(), width);
  assert.equal(header.readUInt32BE(4), height);
  assert.deepEqual([...header.subarray(8)], [8, 6, 0, 0, 0]);
  const rows = inflateSync(chunk("IDAT"));
  assert.equal(rows.length, (1 + width * 4) * height);
  for (let y = 0; y < height; y++) {
    const start = y * (1 + width * 4);
    assert.equal(rows[start], 0);
    assert.deepEqual(
      rows.subarray(start + 1, start + 1 + width * 4),
      pixels.subarray(y * width * 4, (y + 1) * width * 4),
    );
  }
  assert.equal(chunk("IEND").length, 0);
  assert.equal(offset, png.length);
}

test("mounted images follow only current owner slots, with atomic saves, replay and removal", async (t) => {
  const f = await fixture();
  t.after(f.dispose);
  const owner = await f.owner();
  assert.equal(owner.capabilities.publicMedia, true);
  const command = upload();
  const saved = await f.save(command);
  assert.equal(saved.status, 200);
  const receipt = (await saved.json()) as ProfileMutationReceipt;
  const profile = (await f.owner()).profile;
  const { authorId, avatarRef, coverRef } = profile;
  assert.ok(avatarRef && coverRef);
  assert.equal(profile.revision, 1);
  assert.deepEqual(receipt.profile, profile);
  assert.deepEqual(
    await (await f.call("/api/public/authors/" + authorId)).json(),
    profile,
  );
  assert.match(
    avatarRef,
    new RegExp(
      "^/api/public/authors/" + authorId + "/media/avatar/[a-f0-9]{64}\\.png$",
    ),
  );
  assert.match(
    coverRef,
    new RegExp(
      "^/api/public/authors/" + authorId + "/media/cover/[a-f0-9]{64}\\.png$",
    ),
  );
  const pixels = Buffer.from([1, 2, 3, 255, 4, 5, 6, 255]);
  await checkImage(await f.call(avatarRef), 1, 2, pixels);
  await checkImage(await f.call(coverRef), 2, 1, pixels);
  const journal = await f.db
    .prepare("SELECT * FROM community_profile_mutations")
    .all();
  assert.doesNotMatch(
    JSON.stringify(journal.results),
    /AQID|rgbaBase64|uploads/,
  );
  const other = await f.login(publisher);
  const otherOwner = await f.owner(other);
  assert.notEqual(otherOwner.profile.authorId, authorId);
  assert.equal(
    (await f.call(avatarRef.replace(authorId, otherOwner.profile.authorId)))
      .status,
    404,
  );
  assert.equal(
    (await f.call(avatarRef.replace("/avatar/", "/cover/"))).status,
    404,
  );
  assert.equal((await f.call(avatarRef + "?copy")).status, 400);
  assert.equal((await f.call(avatarRef, { method: "POST" })).status, 405);
  const metadata = { ...upload(), uploads: undefined, avatarRef, coverRef };
  assert.equal((await f.save(metadata, other)).status, 409);
  assert.equal(
    (await f.save({ ...metadata, expectedRevision: 1, avatarRef: coverRef }))
      .status,
    409,
  );
  assert.equal(
    (await f.save({ ...metadata, expectedRevision: 1, bio: "Keep both" }))
      .status,
    200,
  );
  const replace = {
    ...upload(),
    expectedRevision: 2,
    coverRef,
    uploads: { avatar: cover },
  };
  assert.equal((await f.save(replace)).status, 200);
  const updated = (await f.owner()).profile;
  assert.equal(updated.coverRef, coverRef);
  assert.ok(updated.avatarRef && updated.avatarRef !== avatarRef);
  assert.equal((await f.call(avatarRef)).status, 404);
  await checkImage(await f.call(updated.avatarRef), 2, 1, pixels);
  assert.equal(
    (
      await f.save({
        ...metadata,
        mutationId: crypto.randomUUID(),
        expectedRevision: 3,
      })
    ).status,
    409,
  );
  assert.equal(
    (await f.save({ ...upload(), uploads: undefined, expectedRevision: 3 }))
      .status,
    200,
  );
  assert.equal((await f.call(updated.avatarRef)).status, 404);
  assert.equal((await f.call(coverRef)).status, 404);
  assert.deepEqual(await (await f.save(command)).json(), receipt);
  const replay = await f.save({
    ...metadata,
    expectedRevision: 1,
    bio: "Keep both",
  });
  assert.equal(
    ((await replay.json()) as ProfileMutationReceipt).profile.revision,
    2,
  );
  assert.equal(
    (await f.save({ ...command, uploads: { avatar: cover, cover } })).status,
    409,
  );
  assert.equal((await f.owner()).profile.revision, 4);
  assert.equal((await f.media.list()).objects.length, 0);
});

test("mounted uploads reject unauthorised, ambiguous and noncanonical pixels before storage", async (t) => {
  const f = await fixture();
  t.after(f.dispose);
  const command = upload();
  assert.equal((await f.save(command, {})).status, 401);
  assert.equal((await f.save(command, { cookie: f.auth.cookie })).status, 403);
  assert.equal(
    (await f.save(command, { ...f.auth, origin: "https://other.invalid" }))
      .status,
    403,
  );
  for (const change of [
    { accountId: "other" },
    { avatarRef: "https://other.invalid/file" },
    { coverRef: "/api/public/posts/x/audio" },
    { uploads: {} },
    { uploads: { icon: avatar } },
    { uploads: { avatar: null } },
    { uploads: { cover: { ...cover, width: 1441 } } },
    { uploads: { cover: { ...cover, height: 721 } } },
    ...[
      { publicConsent: undefined },
      { publicConsent: false },
      { publicConsent: "true" },
      { url: "https://other.invalid" },
      { width: 0 },
      { height: 1.5 },
      { width: 513 },
      { height: 513 },
      { rgbaBase64: "AQID/wQFBv9=" },
      { rgbaBase64: "AQID/wQFBv8" },
      { rgbaBase64: "AQID_wQFBv8=" },
      { rgbaBase64: "data:image/png;base64,AQID/wQFBv8=" },
      { rgbaBase64: "AAAA" },
      { rgbaBase64: "<svg/onload>" },
    ].map((change) => ({ uploads: { avatar: { ...avatar, ...change } } })),
  ])
    assert.equal(
      (await f.save({ ...command, ...change })).status,
      400,
      JSON.stringify(change),
    );
  assert.equal(
    (await f.save({ ...command, bio: "x".repeat(7 * 1024 * 1024) })).status,
    413,
  );
  assert.equal((await f.owner()).profile.revision, 0);
  assert.equal((await f.media.list()).objects.length, 0);
});

test("both maximum-sized images fit together and corruption fails closed", async (t) => {
  const f = await fixture();
  t.after(f.dispose);
  const image = (width: number, height: number) => ({
    ...avatar,
    width,
    height,
    rgbaBase64: Buffer.alloc(width * height * 4, 255).toString("base64"),
  });
  const command = {
    ...upload(),
    uploads: { avatar: image(512, 512), cover: image(1440, 720) },
  };
  assert.equal((await f.save(command)).status, 200);
  const { avatarRef, coverRef } = (await f.owner()).profile;
  assert.ok(avatarRef && coverRef);
  await checkImage(
    await f.call(coverRef),
    1440,
    720,
    Buffer.alloc(1440 * 720 * 4, 255),
  );
  for (const object of (await f.media.list()).objects) {
    const original = (await f.media.get(object.key))!;
    const bytes = Buffer.from(await original.arrayBuffer());
    bytes[bytes.length - 1] ^= 1;
    await f.media.put(object.key, bytes, {
      customMetadata: original.customMetadata,
    });
  }
  assert.equal((await f.call(avatarRef)).status, 503);
  assert.equal((await f.call(coverRef)).status, 503);
  assert.equal(
    (
      await f.save({
        ...upload(),
        expectedRevision: 1,
        uploads: undefined,
        avatarRef,
        coverRef,
      })
    ).status,
    409,
  );
  assert.equal(
    (await f.save({ ...upload(), expectedRevision: 1, uploads: undefined }))
      .status,
    200,
  );
  assert.equal((await f.media.list()).objects.length, 0);
});

test("logout after staging prevents publication and retires only the uncommitted images", async (t) => {
  const f = await fixture();
  t.after(f.dispose);
  assert.equal((await f.save(upload())).status, 200);
  const before = (await f.owner()).profile;
  let staged = 0;
  f.env.MEDIA = new Proxy(f.media, {
    get(bucket, key) {
      if (key === "put")
        return async (...args: Parameters<R2Bucket["put"]>) => {
          const saved = await bucket.put(...args);
          if (++staged === 2)
            assert.equal((await f.post("/api/logout", {}, f.auth)).status, 200);
          return saved;
        };
      const value = Reflect.get(bucket, key);
      return typeof value === "function" ? value.bind(bucket) : value;
    },
  });
  assert.equal(
    (await f.save({ ...upload(), expectedRevision: 1 })).status,
    401,
  );
  assert.equal(staged, 2);
  assert.deepEqual(
    await (await f.call("/api/public/authors/" + before.authorId)).json(),
    before,
  );
  assert.equal((await f.media.list()).objects.length, 2);
  assert.equal((await f.call(before.avatarRef!)).status, 200);
});

test("simultaneous upload retries keep exactly the committed images", async (t) => {
  const f = await fixture();
  t.after(f.dispose);
  const command = upload();
  const [a, b] = await Promise.all([f.save(command), f.save(command)]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.deepEqual(await a.json(), await b.json());
  const { avatarRef, coverRef } = (await f.owner()).profile;
  assert.equal((await f.call(avatarRef!)).status, 200);
  assert.equal((await f.call(coverRef!)).status, 200);
  assert.equal((await f.media.list()).objects.length, 2);
});

test("a failed second R2 write cannot expose or strand a partial save", async (t) => {
  const f = await fixture();
  t.after(f.dispose);
  const command = upload();
  let writes = 0;
  const bucket = f.env.MEDIA;
  f.env.MEDIA = new Proxy(bucket, {
    get(target, key) {
      if (key === "put")
        return async (...args: Parameters<R2Bucket["put"]>) => {
          const saved = await target.put(...args);
          if (++writes === 2) throw Error("lost storage acknowledgement");
          return saved;
        };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  assert.equal((await f.save(command)).status, 503);
  assert.equal(writes, 2);
  assert.equal((await f.owner()).profile.revision, 0);
  assert.equal((await f.media.list()).objects.length, 0);
  f.env.MEDIA = bucket;
  assert.equal((await f.save(command)).status, 200);
});

test("a lost D1 batch acknowledgement cannot delete committed profile images", async (t) => {
  const f = await fixture();
  t.after(f.dispose);
  const command = upload();
  const db = f.env.DB;
  let interrupted = false;
  f.env.DB = new Proxy(db, {
    get(target, key) {
      if (key === "batch")
        return async (statements: D1PreparedStatement[]) => {
          const results = await target.batch(statements);
          if ((await f.media.list()).objects.length === 2) {
            interrupted = true;
            throw Error("lost database acknowledgement");
          }
          return results;
        };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  assert.ok([200, 503].includes((await f.save(command)).status));
  assert.ok(interrupted);
  f.env.DB = db;
  const { avatarRef, coverRef, revision } = (await f.owner()).profile;
  assert.equal(revision, 1);
  assert.equal((await f.call(avatarRef!)).status, 200);
  assert.equal((await f.call(coverRef!)).status, 200);
  assert.equal((await f.save(command)).status, 200);
  assert.equal((await f.media.list()).objects.length, 2);
});

test("pictures are refused while the disk has no room for them, words are not", async (t) => {
  const f = await fixture();
  t.after(f.dispose);
  let uploads = 0;
  f.env.COMMUNITY_PIN_SERVICE = {
    fetch: async () => Response.json({ bytes: 1 << 30, uploads }),
  } as unknown as Fetcher;
  const command = upload();
  const full = await f.save(command);
  assert.deepEqual(
    [full.status, await full.json()],
    [429, { error: "media_capacity_full" }],
  );
  assert.equal((await f.media.list()).objects.length, 0);
  assert.equal((await f.owner()).profile.revision, 0);
  const words = { ...upload(), uploads: undefined };
  assert.equal((await f.save(words)).status, 200);
  uploads = 1 << 20;
  // The refusal left nothing behind, so the same command can still succeed.
  assert.equal((await f.save({ ...command, expectedRevision: 1 })).status, 200);
  const { objects } = await f.media.list();
  assert.equal(objects.length, 2);
  // Both pictures count together: room for the larger alone is not enough.
  const sizes = objects.map(({ size }) => size);
  uploads = sizes[0]! + sizes[1]! - 1;
  const next = { ...upload(), expectedRevision: 2 };
  assert.equal((await f.save(next)).status, 429);
  uploads++;
  assert.equal((await f.save(next)).status, 200);
});

const removalPath = "/api/profile/operator/remove-media";
async function removalFixture() {
  const f = await fixture();
  try {
    const operator = await f.login(web2Controller);
    const other = await f.login(publisher);
    const current = { ...f.config, controller: web2Controller.address };
    f.ports.freshConfiguration = async () => current;
    const original = { ...upload(), bio: "Member biography" };
    assert.equal((await f.save(original)).status, 200);
    assert.equal((await f.save(upload(), other)).status, 200);
    const before = (await f.owner()).profile;
    const command = { mediaRef: before.avatarRef, expectedRevision: 1 };
    return { ...f, operator, other, current, original, before, command };
  } catch (error) {
    await f.dispose();
    throw error;
  }
}

test("operator removal retires only the selected version, even if storage cleanup fails", async (t) => {
  const f = await removalFixture();
  t.after(f.dispose);
  const { before, command, operator } = f;
  const other = (await f.owner(f.other)).profile;
  const author = "/api/public/authors/" + before.authorId;
  const remove = (body: unknown) => f.post(removalPath, body, operator);
  assert.equal((await f.call(before.avatarRef!)).status, 200);
  const removed = await remove(command);
  assert.equal(removed.status, 200);
  assert.equal(removed.headers.get("cache-control"), "no-store");
  assert.equal(removed.headers.get("vary"), "Cookie");
  const after = { ...before, revision: 2, avatarRef: null };
  assert.deepEqual(await (await f.call(author)).json(), after);
  assert.equal((await f.call(before.avatarRef!)).status, 404);
  assert.equal((await f.call(before.coverRef!)).status, 200);
  assert.equal((await f.media.list()).objects.length, 3);
  assert.equal((await remove(command)).status, 409);
  assert.equal((await f.save(f.original)).status, 200);
  assert.deepEqual((await f.owner()).profile, after);

  f.env.MEDIA = new Proxy(f.media, {
    get(target, key) {
      if (key === "delete")
        return async () => {
          throw Error("offline");
        };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  assert.equal(
    (await remove({ mediaRef: before.coverRef, expectedRevision: 2 })).status,
    200,
  );
  assert.equal((await f.media.list()).objects.length, 3);
  assert.equal((await f.call(before.coverRef!)).status, 404);
  const list = (await (
    await f.call(
      "/api/public/authors?ids=" + before.authorId + "," + other.authorId,
    )
  ).json()) as { profiles: unknown[] };
  assert.deepEqual(list.profiles, [
    { ...after, revision: 3, coverRef: null },
    other,
  ]);
  assert.equal((await f.call(other.avatarRef!)).status, 200);
  assert.equal((await f.call(other.coverRef!)).status, 200);
});

test("operator removal requires a current controller session and exact same-origin command", async (t) => {
  const f = await removalFixture();
  t.after(f.dispose);
  const { command, operator } = f;
  assert.equal((await f.post(removalPath, command)).status, 401);
  for (const headers of [
    f.auth,
    f.other,
    { cookie: operator.cookie },
    { ...operator, origin: "https://other.example" },
    { ...operator, "sec-fetch-site": "cross-site" },
  ])
    assert.equal((await f.post(removalPath, command, headers)).status, 403);
  assert.equal(
    (await f.call(removalPath, { method: "POST", headers: operator })).status,
    403,
  );
  for (const body of [
    { ...command, expectedRevision: 1.5 },
    { ...command, bio: null },
    { mediaRef: command.mediaRef },
    { ...command, mediaRef: "/api/public/posts" },
  ])
    assert.equal((await f.post(removalPath, body, operator)).status, 400);
  f.ports.configuration = async () => f.current;
  f.ports.freshConfiguration = async () => f.config;
  assert.equal((await f.post(removalPath, command, operator)).status, 403);
  f.ports.freshConfiguration = async () => ({
    ...f.current,
    communityId: `0x${"e".repeat(64)}` as const,
  });
  assert.equal((await f.post(removalPath, command, operator)).status, 503);
  f.ports.freshConfiguration = async () => {
    assert.equal((await f.post("/api/logout", {}, operator)).status, 200);
    return f.current;
  };
  assert.equal((await f.post(removalPath, command, operator)).status, 401);
  assert.deepEqual((await f.owner()).profile, f.before);
  assert.equal((await f.call(f.before.avatarRef!)).status, 200);
});

test("operator removal cannot clear a replacement committed during the authority read", async (t) => {
  const f = await removalFixture();
  t.after(f.dispose);
  const remove = (body: unknown) => f.post(removalPath, body, f.operator);
  f.ports.freshConfiguration = async () => {
    f.ports.freshConfiguration = async () => f.current;
    const saved = await f.save({
      ...upload(),
      expectedRevision: 1,
      coverRef: f.before.coverRef,
      uploads: { avatar },
    });
    assert.equal(saved.status, 200);
    return f.current;
  };
  assert.equal((await remove(f.command)).status, 409);
  const replacement = (await f.owner()).profile;
  assert.notEqual(replacement.avatarRef, f.before.avatarRef);
  assert.equal(
    (await remove({ ...f.command, expectedRevision: 2 })).status,
    409,
  );
  assert.equal(
    (await remove({ ...f.command, mediaRef: replacement.avatarRef })).status,
    409,
  );
  assert.deepEqual((await f.owner()).profile, replacement);
  assert.equal((await f.call(replacement.avatarRef!)).status, 200);
});

// Ways a block can go wrong:
// 1. One route forgets it, or signing in again gets round it.
// 2. Somebody else than the owner sets it, or it hits the owner or the prizes.
// 3. The profile stays visible, or something of it is lost for ever.
test("the owner blocks a member, whose profile is hidden and comes back whole", async (t) => {
  const f = await removalFixture();
  t.after(f.dispose);
  const { before, operator } = f;
  const path = "/api/profile/operator/block/" + before.authorId;
  const listPath = "/api/profile/operator/blocked";
  const author = "/api/public/authors/" + before.authorId;
  const block = (blocked: unknown, headers: Record<string, string> = operator, to = path) =>
    f.post(to, { blocked }, headers);
  const state = async () =>
    (await f.call(path, { headers: { cookie: operator.cookie } })).json();
  const list = (headers?: Record<string, string>) => f.call(listPath, headers ? { headers } : {});

  assert.equal((await f.call(path)).status, 401);
  assert.equal((await f.call(path, { headers: f.other })).status, 403);
  assert.equal((await list()).status, 401);
  assert.equal((await list(f.other)).status, 403);
  assert.equal((await f.post(listPath, {}, operator)).status, 405);
  assert.deepEqual(await (await list({ cookie: operator.cookie })).json(), { accounts: [] });
  assert.equal(
    ((await (await f.call("/api/session", { headers: f.auth })).json()) as { blocked?: boolean }).blocked,
    undefined,
  );
  for (const headers of [
    f.other,
    { cookie: operator.cookie },
    { ...operator, origin: "https://other.example" },
  ])
    assert.equal((await block(true, headers)).status, 403);
  assert.equal((await block("true")).status, 400);
  assert.equal(
    (await block(true, operator, path.slice(0, -64) + "f".repeat(64))).status,
    404,
  );
  assert.deepEqual(await state(), { blocked: false });
  assert.deepEqual(await (await f.call(author)).json(), before);

  assert.deepEqual(await (await block(true)).json(), { blocked: true });
  assert.equal((await block(true)).status, 200);
  assert.deepEqual(await state(), {
    blocked: true,
    revision: before.revision,
    avatarRef: before.avatarRef,
    coverRef: before.coverRef,
  });
  assert.deepEqual(await (await list({ cookie: operator.cookie })).json(), {
    accounts: [{ authorId: before.authorId, displayName: before.displayName }],
  });
  const again = await f.login(learner);
  for (const headers of [f.auth, again]) {
    const refused = await f.call("/api/profile/owner", { headers });
    assert.deepEqual(
      [refused.status, await refused.json()],
      [403, { error: "account_blocked" }],
    );
    const listRefused = await list(headers);
    assert.deepEqual(
      [listRefused.status, await listRefused.json()],
      [403, { error: "account_blocked" }],
    );
    assert.equal((await f.save(upload(), headers)).status, 403);
    const sessionReply = await f.call("/api/session", { headers });
    assert.equal(sessionReply.status, 200);
    assert.equal(((await sessionReply.json()) as { blocked?: boolean }).blocked, true);
  }
  assert.equal((await f.post("/api/logout", {}, again)).status, 200);
  assert.deepEqual(await (await f.call(author)).json(), {
    ...before,
    revision: 0,
    displayName: null,
    bio: null,
    avatarRef: null,
    coverRef: null,
  });
  assert.equal((await f.call(before.avatarRef!)).status, 404);
  assert.equal((await f.owner(f.other)).profile.revision, 1);

  assert.deepEqual(await (await block(false)).json(), { blocked: false });
  assert.deepEqual(await (await list({ cookie: operator.cookie })).json(), { accounts: [] });
  assert.equal(
    ((await (await f.call("/api/session", { headers: f.auth })).json()) as { blocked?: boolean }).blocked,
    undefined,
  );
  assert.deepEqual((await f.owner()).profile, before);
  assert.deepEqual(await (await f.call(author)).json(), before);
  assert.equal((await f.call(before.avatarRef!)).status, 200);
});

// Ways the switch can go wrong: a member or a session that has ended turns it, another
// site does it, or a second press turns it back.
test("only the owner stops the videos of members", async (t) => {
  const f = await removalFixture();
  t.after(f.dispose);
  const path = "/api/profile/operator/member-videos", { operator } = f;
  const set = (stopped: unknown, headers: Record<string, string> = operator) => f.post(path, { stopped }, headers);
  const state = async () => (await f.call(path, { headers: { cookie: operator.cookie } })).json();
  assert.equal((await f.call(path)).status, 401);
  assert.equal((await f.call(path, { headers: f.other })).status, 403);
  for (const headers of [f.other, { cookie: operator.cookie }, { ...operator, origin: "https://other.example" }])
    assert.equal((await set(true, headers)).status, 403);
  assert.equal((await set("true")).status, 400);
  assert.equal((await f.call(path, { method: "DELETE", headers: operator })).status, 405);
  assert.deepEqual(await state(), { stopped: false });
  for (const stopped of [true, true, false, false]) {
    assert.deepEqual(await (await set(stopped)).json(), { stopped });
    assert.deepEqual(await state(), { stopped });
  }
  assert.equal((await f.post("/api/logout", {}, operator)).status, 200);
  assert.equal((await set(true)).status, 401);
});

test("the owner's account, the accounts of the prizes and the host of the Lives are never blocked", async (t) => {
  const f = await removalFixture();
  t.after(f.dispose);
  const { ticketWallet: _, ...base } = rewardTestProfile;
  const prizes = (wallets: object) =>
    JSON.stringify({
      ...base,
      mode: "quicknet-6343",
      programId: `0x${"7".repeat(64)}`,
      ticketWallet: "",
      quicknet: {
        numerator: "1",
        denominator: "2",
        prizeAtomic: "500",
        delayMs: 120000,
        sealMarginMs: 60000,
        verifierCodeHash: quicknetRuntimePin,
      },
      ...wallets,
    });
  const { authorId } = (await f.owner(f.operator)).profile;
  const path = (id: string) => "/api/profile/operator/block/" + id;
  const refused = async (id: string) => {
    const response = await f.post(path(id), { blocked: true }, f.operator);
    assert.deepEqual(
      [response.status, await response.json()],
      [409, { error: "account_not_blockable" }],
    );
    assert.equal(
      (await f.call(path(id), { headers: f.operator })).status,
      409,
    );
  };
  await refused(authorId);
  for (const role of ["operatorWallet", "payoutWallet", "drawingWallet"]) {
    f.env.REWARDS_PROFILE_JSON = prizes({ [role]: learner.address });
    await refused(f.before.authorId);
  }
  // Rewards is off, and its last wallets are still known.
  const last = JSON.parse(prizes({ payoutWallet: learner.address.toLowerCase() })) as RewardsProfile;
  await rememberPrizeWallets(f.env.DB, last);
  f.env.REWARDS_PROFILE_JSON = undefined;
  await refused(f.before.authorId);
  await rememberPrizeWallets(f.env.DB, JSON.parse(prizes({})) as RewardsProfile);
  f.env.LIVE_HOST_WALLET = learner.address;
  await refused(f.before.authorId);
  f.env.LIVE_HOST_WALLET = undefined;
  // A profile that cannot be read protects nobody by name, so nobody is blocked.
  f.env.REWARDS_PROFILE_JSON = "{}";
  assert.ok(
    (await f.post(path(f.before.authorId), { blocked: true }, f.operator))
      .status >= 400,
  );
  f.env.REWARDS_PROFILE_JSON = prizes({});
  assert.equal(
    (await f.post(path(f.before.authorId), { blocked: true }, f.operator))
      .status,
    200,
  );
  assert.equal((await f.owner(f.operator)).profile.authorId, authorId);
});

test("the owner removes a blocked member's avatar and cover while the block stands, and public reads stay empty", async (t) => {
  const f = await removalFixture();
  t.after(f.dispose);
  const { before, operator } = f;
  const blockPath = "/api/profile/operator/block/" + before.authorId;
  const author = "/api/public/authors/" + before.authorId;
  const hiddenPublic = {
    ...before,
    revision: 0,
    displayName: null,
    bio: null,
    avatarRef: null,
    coverRef: null,
  };
  assert.equal((await f.post(blockPath, { blocked: true }, operator)).status, 200);
  assert.equal((await f.call(blockPath)).status, 401);
  assert.equal((await f.call(blockPath, { headers: f.other })).status, 403);
  assert.equal((await f.call(blockPath, { headers: f.auth })).status, 403);
  assert.deepEqual(await (await f.call(author)).json(), hiddenPublic);
  assert.equal((await f.call(before.avatarRef!)).status, 404);
  assert.equal((await f.call(before.coverRef!)).status, 404);

  const readState = async () => {
    const response = await f.call(blockPath, { headers: { cookie: operator.cookie } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("vary"), "Cookie");
    return response.json();
  };
  assert.deepEqual(await readState(), {
    blocked: true,
    revision: 1,
    avatarRef: before.avatarRef,
    coverRef: before.coverRef,
  });

  assert.equal(
    (await f.post(removalPath, { mediaRef: before.avatarRef, expectedRevision: 1 }, operator)).status,
    200,
  );
  assert.equal((await f.media.list()).objects.length, 3);
  assert.deepEqual(await readState(), {
    blocked: true,
    revision: 2,
    avatarRef: null,
    coverRef: before.coverRef,
  });
  assert.deepEqual(await (await f.call(author)).json(), hiddenPublic);

  assert.equal(
    (await f.post(removalPath, { mediaRef: before.coverRef, expectedRevision: 2 }, operator)).status,
    200,
  );
  assert.equal((await f.media.list()).objects.length, 2);
  assert.deepEqual(await readState(), {
    blocked: true,
    revision: 3,
    avatarRef: null,
    coverRef: null,
  });

  assert.equal((await f.post(blockPath, { blocked: false }, operator)).status, 200);
  assert.deepEqual(await readState(), { blocked: false });
  assert.deepEqual(await (await f.call(author)).json(), {
    ...before,
    revision: 3,
    avatarRef: null,
    coverRef: null,
  });
  assert.equal((await f.call(before.avatarRef!)).status, 404);
  assert.equal((await f.call(before.coverRef!)).status, 404);
});
