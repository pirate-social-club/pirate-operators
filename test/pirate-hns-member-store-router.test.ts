import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { Hex } from "viem";
import { startLocalV4Stack } from "../harness/hns-v4-local-stack.ts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import { accountSession, loginChallenge, loginVerify } from "../packages/community/accounts.ts";
import { syncOperatorPolicyIndex } from "../packages/community-names/operator-policy-index.ts";
import { memberStoreReadApi, type MemberStoreReadOptions } from "../services/pirate-member-store-read-api.ts";
import { createEd25519TokenVerifier } from "../services/pirate-name-claim-auth.ts";
import { pirateNamesCommunityProxyApi } from "../services/pirate-name-claim-proxy.ts";
import { createPirateNamesUnifiedRouter, normalizePirateNamesRoute } from "../services/pirate-names-unified-router.ts";
import { communityRuntime } from "./community-runtime.ts";

test("member Store through the community proxy and unified router", { timeout: 90_000 }, async t => {
  const stack = await startLocalV4Stack();
  t.after(() => stack.dispose());
  const runtime = await communityRuntime();
  t.after(() => runtime.dispose());
  const dir = mkdtempSync(join(tmpdir(), "store-router-"));
  const claimsDbPath = join(dir, "claims.sqlite");
  const db = new DatabaseSync(claimsDbPath);
  t.after(() => { db.close(); rmSync(dir, { recursive: true }); });
  db.exec(readFileSync(new URL("../schema/pirate-name-claims-v4.sql", import.meta.url), "utf8"));
  const communityId: Hex = `0x${"ab".repeat(32)}`;
  const { memberA, memberB, treasury } = stack.accounts;
  const { namespaceId } = await stack.admitTld({
    tld: "fleet", communityId, authTag: "fleet", scopeTag: "local", salesEnabled: true,
    reservedLabels: ["anchor"],
    premiumLabels: [{ label: "anchor", price: 91n, renewalPrice: 13n }, { label: "port", price: 87n }],
  });
  db.prepare("INSERT INTO pirate_v5_db_scope VALUES (1, ?, 31337, ?, ?, 0)")
    .run(communityId, stack.registry.toLowerCase(), stack.source.deployment.blockNumber);
  db.prepare(`INSERT INTO pirate_v4_tlds (tld, namespace_id, sort_order, claims_enabled, retired, enrollment_epoch, updated_at_ms)
    VALUES ('fleet', ?, 0, 1, 0, 2, 0)`).run(namespaceId);

  const origin = "https://community.example";
  const context = { communityId, origin };
  const challenge = await loginChallenge(runtime.db, context, memberA.address);
  const signature = await memberA.signMessage({ message: challenge.message });
  const login = await loginVerify(runtime.db, context, challenge.id, signature, verifyLoginOffline);
  const cookie = login.cookie.split(";")[0];
  const session = await accountSession(new Request(origin, { headers: { cookie } }), runtime.db, context);
  await runtime.db.prepare(`INSERT INTO credential_bindings(binding_id,account_id,namespace,network,subject,created_at)
    VALUES ('second-wallet',?,'moss',6343,?,?)`).bind(session.account_id, treasury.address.toLowerCase(), Date.now()).run();

  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const issuer = "community", audience = "store-tests";
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const signingKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const verify = createEd25519TokenVerifier({ audience, issuers: [{ issuer, communityId, publicKeyPem }] }, communityId);
  const options: MemberStoreReadOptions = {
    claimsDbPath, policyDbPath: join(dir, "policy.sqlite"), communityId, sourceOptions: await stack.sourceOptions(),
    entrancePolicy: () => ({ enrollmentEpoch: 2, label: "gate" }),
    authenticate: async request => {
      const subject = await verify(request.headers.get("authorization"));
      if (!subject?.wallets) return { status: "unauthenticated" };
      return { status: "authenticated", subject: subject.subjectId, linkedWallets: subject.wallets };
    },
  };
  await syncOperatorPolicyIndex({ ...options, entranceLabel: () => "gate" }, "fleet");

  const root = "/api/pirate-names/";
  const list = "member/store/listings?tld=fleet";
  const terms = "member/store/terms?tld=fleet&label=anchor";
  const held = terms + "&signerWallet=" + treasury.address;
  const unexpected = async () => Response.json({}, { status: 418 });
  const ports = {
    memberClaims: unexpected, memberPayment: unexpected,
    extensions: [{ id: "catch-all", match: () => true, methods: ["GET"], handle: unexpected }],
  };
  const received: string[] = [];
  const capture = (kind: string) => async (request: Request) => {
    const subject = await verify(request.headers.get("authorization"));
    if (!subject) return Response.json({}, { status: 401 });
    received.push(kind + new URL(request.url).search);
    return Response.json({});
  };
  const mounts = {
    memberStoreRead: (request: Request) => memberStoreReadApi(request, options),
    fallingAuction: capture("falling"), highestBidAuction: capture("highest"),
  };
  const router = createPirateNamesUnifiedRouter({ ...ports, ...mounts });
  let forwarded = 0;
  async function read(path: string, status = 200, method = "GET", signedIn = true) {
    const request = new Request(origin + root + path, { method, headers: signedIn ? { cookie } : {} });
    const response = await pirateNamesCommunityProxyApi(request, {
      db: runtime.db, context, proxyConfig: {
        communityId, issuer, audience, signingKeyPem, claimServiceBaseUrl: "https://claims.example",
        fetch: async (input, init) => {
          forwarded++;
          const upstream = new Request(input, init);
          assert.equal(upstream.headers.get("cookie"), null);
          const result = await router(upstream);
          assert.ok(result);
          return result;
        },
      },
    });
    assert.ok(response);
    assert.equal(response.headers.get("cache-control"), "no-store");
    if (status === 405) assert.equal(response.headers.get("allow"), "GET");
    const text = await response.text();
    assert.equal(response.status, status, text);
    for (const wallet of [memberA.address, memberB.address, treasury.address]) {
      assert.ok(!text.toLowerCase().includes(wallet.toLowerCase()));
    }
    return JSON.parse(text);
  }

  await t.test("an absent Store mount never falls through to another handler", async () => {
    const unmounted = createPirateNamesUnifiedRouter(ports);
    for (const path of [list, held]) {
      const url = new URL(origin + root + path);
      assert.equal((await unmounted(new Request(url)))?.status, 404);
      assert.equal((await router(new Request(url)))?.status, 401);
      const wrongMethod = await router(new Request(url, { method: "POST" }));
      assert.equal(wrongMethod?.status, 405);
      assert.equal(wrongMethod?.headers.get("allow"), "GET");
      assert.equal(normalizePirateNamesRoute(url.pathname), url.pathname);
      assert.equal(normalizePirateNamesRoute(url.pathname + url.search), "unmatched");
    }
  });

  await t.test("the proxy rejects unsigned reads, writes and invalid query fields before forwarding", async () => {
    const before = forwarded;
    for (const path of [list, held]) {
      await read(path, 401, "GET", false);
      for (const method of ["HEAD", "POST", "PUT", "DELETE"]) await read(path, 405, method);
      for (const extra of ["tld=fleet", "wallet=x", "subject=other", "unknown=1"]) await read(path + "&" + extra, 400);
    }
    await read("member/store/buy", 404);
    for (const path of ["member/store/listings", list + "&signerWallet=" + memberA.address, list + "&label=port",
      list + "&years=1", list + "&limit=1&limit=2", list + "&cursor=x&cursor=y", terms,
      held + "&cursor=x", held + "&limit=1", held + "&label=port", held + "&years=2&years=3",
      held + "&signerWallet=" + memberA.address, terms + "&signerWallet=bad"]) await read(path, 400);
    await read(terms + "&signerWallet=" + memberB.address, 403);
    assert.equal(forwarded, before);
  });

  await t.test("the authenticated member can continue past a hold and select the linked payer", async () => {
    const first = await read(list + "&limit=1");
    assert.deepEqual(first.items, []);
    assert.match(first.nextCursor, /^[a-f0-9]{48}$/);
    const next = await read(list + "&cursor=" + first.nextCursor);
    assert.deepEqual(next.items.map((item: { label: string }) => item.label), ["port"]);
    assert.equal(next.nextCursor, null);
    assert.equal((await read(terms + "&signerWallet=" + memberA.address)).status, "reserved");
    const offer = await read(held + "&years=3");
    assert.deepEqual([offer.status, offer.years, offer.totalCost], ["for_sale", 3, "117"]);
    await read(held + "&years=6", 400);
    await read(list + "&limit=21", 400);
    await read(list + "&cursor=bad", 400);
  });

  for (const [route, kind, stamp] of [["auctions", "falling", ".123"], ["highest-bid-auctions", "highest", ""]]) {
    await t.test(route + " forwards its own signed continuation and rejects repeated fields", async () => {
      const cursor = "2.8.0x" + "a".repeat(64) + stamp + "." + "b".repeat(64);
      const query = "?tld=FLEET&limit=1&cursor=" + cursor;
      const before = forwarded;
      await read(route + query, 401, "GET", false);
      for (const extra of ["tld=fleet", "limit=2", "cursor=x", "wallet=x", "signerWallet=x", "other=1"]) {
        await read(route + query + "&" + extra, 400);
      }
      assert.equal(forwarded, before);
      await read(route + query);
      assert.equal(received.at(-1), kind + "?tld=fleet&limit=1&cursor=" + cursor);
    });
  }

  await t.test("missing entrance policy, retirement and wallet unlink fail closed", async () => {
    const policy = options.entrancePolicy;
    options.entrancePolicy = () => undefined;
    for (const path of [list, held]) assert.equal((await read(path, 503)).error, "invalid_config");
    options.entrancePolicy = policy;
    db.exec("UPDATE pirate_v4_tlds SET retired=1");
    for (const path of [list, held]) assert.equal((await read(path, 409)).error, "tld_retired");
    await runtime.db.prepare("DELETE FROM credential_bindings WHERE binding_id='second-wallet'").run();
    assert.equal((await read(held, 403)).error, "wallet_not_linked");
  });
});
