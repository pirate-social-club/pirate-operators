import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createPublicClient, custom, keccak256, pad, zeroAddress } from "viem";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { web2ProfileDocument } from "../packages/community/web2-directory.ts";
import { communityFetch, type CommunityEnv } from "../services/community-application.ts";
import { deleteOldSignIns } from "../services/old-sign-ins.ts";
import { communityRuntime } from "./community-runtime.ts";
import { a, h, web2DirectoryFixture } from "./fixtures/web2-directory.ts";

const page = "https://page.invalid", service = "https://service.invalid";
const communityId = directoryInstanceId(6343, h("d"));
const now = Date.parse("2026-01-01T00:00:00Z");
const path = "/api/auth/ordinary-challenge", existing = "/api/auth/challenge";
const post = { origin: page, "content-type": "application/json" };
const options = {
  origin: page, "access-control-request-method": "POST",
  "access-control-request-headers": "content-type",
};
const body = JSON.stringify({ address: zeroAddress });

async function fixture(t: TestContext) {
  const { db, media, dispose } = await communityRuntime({ profiles: true });
  t.after(dispose);
  const { config, profile } = await web2DirectoryFixture(1, "", undefined, {
    chainId: 6343, controller: a("4"),
  });
  config.app.origin = service;
  config.feed.endpoint = service + "/api/feed";
  // A confirmed block with no post events. Run the actual index and feed readers.
  const posts = { address: config.postsContract, runtimeCodeHash: keccak256("0x6000"), deploymentBlock: 1n };
  const client = createPublicClient({ transport: custom({
    async request({ method }) {
      switch (method) {
        case "eth_chainId": return "0x18c7";
        case "eth_blockNumber": return "0x2";
        case "eth_getCode": return "0x6000";
        case "eth_call": return pad(config.directory);
        case "eth_getBlockByNumber": return { number: "0x1", hash: h("b"), transactions: [] };
        case "eth_getLogs": return [];
        default: throw Error("unexpected fixture RPC " + method);
      }
    },
  }) });
  const env = {
    DB: db, MEDIA: media, COMMUNITY_NAME: config.app.label, APPLICATION_PROFILE_HASH: h("a"),
    COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify({
      schema: "pirate.community-deployment/2", name: config.app.label, origin: service,
      planId: "a".repeat(64), postingPeriod: "2026-01", rpcUrl: "https://rpc.invalid",
      ipfsGateways: ["https://ipfs.invalid"], managedOrigin: "https://managed.invalid",
      directoryProfile: web2ProfileDocument(profile),
      posts: { ...posts, deploymentBlock: "1" },
      freshness: { maxSafeBlockAgeSeconds: "300" },
    }),
  } as CommunityEnv;
  await db.prepare("INSERT INTO application_identity VALUES (1,?,?)").bind(communityId, service).run();
  const expected = { pageOrigin: page, serviceOrigin: service, communityId, generation: 7 };
  const approval = {
    pageOrigin: page, serviceOrigin: service, communityId, generation: 7,
    configurationRevision: 1, expiresAt: now + 600_000,
  };
  let current: typeof approval | undefined = approval;
  const ports = {
    publicReads: { client, profile: posts },
    now: () => now,
    configuration: async () => config,
    freshConfiguration: async () => config,
    verifyLogin: async () => assert.fail("unexpected verification"),
    creatorHealth: async () => assert.fail("unexpected creator service"),
  };
  const call = (init: RequestInit, route = path, enabled = true, host = service) => {
    const provided = enabled ? {
      ...ports, ordinaryFixture: { ...expected, approval: () => current },
    } : ports;
    return communityFetch(new Request(host + route, { credentials: "omit", ...init }), env, provided);
  };
  const write = (init: RequestInit = {}, route = path, enabled = true, host = service) =>
    call({ method: "POST", headers: post, body, ...init }, route, enabled, host);
  const preflight = (headers = options, enabled = true) =>
    call({ method: "OPTIONS", headers }, path, enabled);
  const counts = () => db.prepare(`SELECT
    (SELECT COUNT(*) FROM login_challenges) AS logins,
    (SELECT COUNT(*) FROM community_accounts) AS accounts,
    (SELECT COUNT(*) FROM credential_bindings) AS bindings,
    (SELECT COUNT(*) FROM community_sessions) AS sessions`).first();
  return { call, write, preflight, db, counts, expected, approval, ports, config,
    revoke: () => { current = undefined; } };
}
const empty = { logins: 0, accounts: 0, bindings: 0, sessions: 0 };

function anonymous(response: Response, origin: string | null) {
  assert.equal(response.headers.get("access-control-allow-origin"), origin);
  assert.equal(response.headers.get("access-control-allow-credentials"), null);
  assert.equal(response.headers.get("set-cookie"), null);
}
async function refused(response: Response, error?: string) {
  anonymous(response, null);
  assert.ok(response.status >= 400, String(response.status));
  const value = await response.json() as { error: string };
  assert.equal(typeof value.error, "string");
  assert.deepEqual(value, { error: error ?? value.error });
}
async function ordinary(response: Response, origin: string) {
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(response.headers.get("cache-control"), "no-store");
  const result = await response.json() as { id: string; message: string };
  assert.match(result.id, /^[0-9a-f]{64}$/);
  const nonce = /^Nonce: ([0-9a-f]{64})$/m.exec(result.message)?.[1];
  assert.ok(nonce);
  assert.deepEqual(result, { id: result.id, message: [
    new URL(origin).host + " wants you to sign in with your Ethereum account:",
    zeroAddress, "",
    "Sign in to this community. This does not join, create a creator wallet or authorize spending.",
    "", "URI: " + origin, "Version: 1", "Chain ID: 6343", "Nonce: " + nonce,
    "Issued At: 2026-01-01T00:00:00.000Z", "Expiration Time: 2026-01-01T00:05:00.000Z",
  ].join("\n") });
  return result;
}

test("Web2 keeps the service challenge same-origin and the separate path disabled by default", async t => {
  const f = await fixture(t);
  await refused(await f.preflight(options, false));
  await refused(await f.write({}, path, false), "wrong_origin");
  for (const enabled of [false, true]) {
    const distinct = await f.write({}, existing, enabled);
    assert.equal(distinct.status, 403);
    await refused(distinct, "wrong_origin");
    await refused(await f.write({ headers: { ...post, origin: service, "sec-fetch-site": "cross-site" } },
      existing, enabled), "cross_site_write");
    const same = await f.write({ headers: { ...post, origin: service }, credentials: "same-origin" },
      existing, enabled);
    anonymous(same, null);
    await ordinary(same, service);
  }
  assert.deepEqual(await f.counts(), { ...empty, logins: 2 });
});

test("the named page can read anonymous bootstrap, community and feed without starting sign-in", async t => {
  const f = await fixture(t);
  for (const route of ["/.well-known/pirate-client.json", "/api/public/community", "/api/feed"]) {
    const response = await f.call({ headers: { origin: page } }, route);
    assert.equal(response.status, 200, route + " " + await response.clone().text());
    anonymous(response, "*");
    const value = await response.json() as Record<string, unknown>;
    assert.equal(value.communityId, communityId);
    if (route.startsWith("/.")) {
      assert.equal(value.canonicalOrigin, service);
      assert.equal(value.apiBase, "/api");
    } else assert.deepEqual(value.posts, []);
  }
  assert.deepEqual(await f.counts(), empty);
});

test("only the named JSON POST gets a bodyless, uncredentialed preflight", async t => {
  const f = await fixture(t);
  const response = await f.preflight();
  assert.equal(response.status, 204);
  assert.equal(await response.text(), "");
  anonymous(response, page);
  assert.equal(response.headers.get("access-control-max-age"), "0");
  assert.equal(response.headers.get("access-control-allow-methods"), "POST");
  assert.equal(response.headers.get("access-control-allow-headers"), "content-type");
  assert.equal(response.headers.get("vary"), "Origin, Access-Control-Request-Method, Access-Control-Request-Headers");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await f.counts(), empty);
  f.revoke();
  await refused(await f.write());
  assert.deepEqual(await f.counts(), empty);
});

test("the fixture records one page-bound ordinary challenge in the login store", async t => {
  const f = await fixture(t);
  const response = await f.write();
  const result = await ordinary(response, page);
  anonymous(response, page);
  assert.equal(response.headers.get("vary"), "Origin");
  assert.deepEqual(await f.db.prepare("SELECT * FROM login_challenges").first(), {
    challenge_id: result.id, community_id: communityId, community_origin: page,
    subject: zeroAddress, message: result.message, expires_at: now + 300_000, consumed: 0,
  });
  assert.deepEqual(await f.counts(), { ...empty, logins: 1 });
});

for (const first of [page, service]) {
  test(`ordinary challenges stay separate through refusal and cleanup, ${first} first`, async t => {
    const f = await fixture(t);
    const order = first === page ? [page, service] : [service, page];
    const issued = new Map<string, { id: string; message: string }>();
    for (const origin of order) {
      const response = origin === page ? await f.write() :
        await f.write({ headers: { ...post, origin: service } }, existing);
      anonymous(response, origin === page ? page : null);
      issued.set(origin, await ordinary(response, origin));
    }
    const unchanged = async () => {
      assert.deepEqual(await f.db.prepare("SELECT * FROM application_identity").first(), {
        id: 1, community_id: communityId, community_origin: service,
      });
      for (const [origin, { id, message }] of issued) {
        assert.deepEqual(await f.db.prepare("SELECT * FROM login_challenges WHERE challenge_id=?")
          .bind(id).first(), {
          challenge_id: id, community_id: communityId, community_origin: origin,
          subject: zeroAddress, message, expires_at: now + 300_000, consumed: 0,
        });
      }
      assert.deepEqual(await f.counts(), { ...empty, logins: 2 });
    };
    await unchanged();
    // A syntactically valid placeholder must stop before signature dispatch.
    const attempt = (origin: string, id: string) => f.write({
      headers: { ...post, origin }, body: JSON.stringify({ id, signature: "0x00" }),
    }, "/api/auth/verify");
    f.ports.now = () => now + 299_999;
    for (const origin of order) {
      const other = origin === page ? service : page;
      const response = await attempt(origin, issued.get(other)!.id);
      assert.equal(response.status, origin === page ? 403 : 401);
      await refused(response, origin === page ? "wrong_origin" : "expired_or_replayed_challenge");
      await unchanged();
    }
    f.ports.now = () => now + 300_000;
    await refused(await attempt(service, issued.get(service)!.id), "expired_or_replayed_challenge");
    const cleanupAt = now + 300_000 + 86_400_000;
    await deleteOldSignIns(f.db, () => cleanupAt - 1);
    await unchanged();
    await deleteOldSignIns(f.db, () => cleanupAt);
    assert.deepEqual(await f.counts(), empty);
  });
}

test("neither private requests nor wider preflights, bodies or destinations receive a grant", async t => {
  const f = await fixture(t);
  for (const extra of [
    { origin: "null" }, { origin: page + ".invalid" }, { origin: service },
    { cookie: "fixture=1" }, { authorization: "fixture" }, { "x-csrf-token": "fixture" },
  ] as Record<string, string>[]) {
    await refused(await f.preflight({ ...options, ...extra }));
    await refused(await f.write({ headers: { ...post, ...extra } }));
  }
  await refused(await f.preflight({ ...options, "access-control-request-method": "PUT" }));
  await refused(await f.preflight({ ...options, "access-control-request-headers": "content-type, authorization" }));
  await refused(await f.call({ method: "OPTIONS", headers: options, body }));
  await refused(await f.write({ headers: { "content-type": "application/json" } }));
  await refused(await f.call({ method: "OPTIONS", headers: options, credentials: "include" }));
  await refused(await f.write({ credentials: "include" }));
  await refused(await f.write({ method: "PUT" }));
  await refused(await f.write({}, path, true, "https://other.invalid"));
  await refused(await f.write({}, path + "?extra"));
  await refused(await f.write({ headers: { ...post, "content-type": "text/plain" } }));
  for (const invalid of ["{", JSON.stringify({ address: a("1") }), JSON.stringify({ address: zeroAddress, join: true })])
    await refused(await f.write({ body: invalid }));
  for (const route of [existing, "/api/auth/verify", "/api/session"]) {
    await refused(await f.call({ method: "OPTIONS", headers: options }, route));
    await refused(await f.write({}, route), "wrong_origin");
  }
  anonymous(await f.call({ headers: { origin: page } }, "/api/session"), null);
  assert.deepEqual(await f.counts(), empty);
});

test("the fixture must still match the current approval, configuration and database at issue time", async t => {
  const f = await fixture(t);
  for (const change of [
    { communityId: h("1") }, { serviceOrigin: page }, { pageOrigin: service }, { generation: 8 },
    { configurationRevision: 2 }, { expiresAt: now },
  ]) {
    const original = { ...f.approval };
    Object.assign(f.approval, change);
    await refused(await f.preflight());
    await refused(await f.write());
    Object.assign(f.approval, original);
  }
  f.expected.pageOrigin = f.approval.pageOrigin = service;
  await refused(await f.write({ headers: { ...post, origin: service } }));
  f.expected.pageOrigin = f.approval.pageOrigin = page;
  f.expected.generation = f.approval.generation = 0;
  await refused(await f.write());
  f.expected.generation = f.approval.generation = 7;
  f.expected.pageOrigin = f.approval.pageOrigin = "https://page.example";
  await refused(await f.write({ headers: { ...post, origin: "https://page.example" } }));
  f.expected.pageOrigin = f.approval.pageOrigin = page;
  await f.db.prepare("UPDATE application_identity SET community_origin=?").bind("https://other.invalid").run();
  await refused(await f.write());
  await f.db.prepare("UPDATE application_identity SET community_origin=?").bind(service).run();
  await f.db.prepare("UPDATE application_identity SET community_id=?").bind(h("1")).run();
  await refused(await f.write());
  await f.db.prepare("UPDATE application_identity SET community_id=?").bind(communityId).run();
  f.ports.freshConfiguration = async () => ({ ...f.config, configurationRevision: 2 });
  await refused(await f.write());
  f.ports.freshConfiguration = async () => ({ ...f.config, chainId: 31337 });
  await refused(await f.write());
  f.ports.freshConfiguration = async () => { f.revoke(); return f.config; };
  await refused(await f.write());
  assert.deepEqual(await f.counts(), empty);
});
