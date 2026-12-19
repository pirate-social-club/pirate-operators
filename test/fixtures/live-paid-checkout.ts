import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { encodeAbiParameters, parseAbiParameters } from "viem";
import {
  communityFetch,
  type CommunityDependencies,
  type CommunityEnv,
} from "../../services/community-application.ts";
import { liveOrders, type LiveOrderQuote } from "../../services/community-live-evidence.ts";
import { batchCreatedTopic, request, type Order } from "../../services/community-live-receipt.ts";
import { publicationConfiguration, createSwarmLiveTransport } from "../../services/community-live-swarm.ts";

type Login = { cookie: string; origin: string; "x-csrf-token": string; accountId: string };
const hash = (c: string) => ("0x" + c.repeat(64)) as `0x${string}`;
const pricePerBlock = "209528";
const perChunk = String(BigInt(pricePerBlock) * 138240n);
const tx = hash("6");
const block = hash("7");

function snapshot(q: Order, now: number, finalized: number, syncedBlock: number, tx = hash("6")) {
  const { buy, batch } = request(q);
  return {
    verifiedAt: now,
    observedAt: now,
    tx: { chainId: 100, hash: tx, from: q.payer, to: buy.to, value: "0", input: buy.data },
    chain: { chainId: 100, canonicalHash: block, height: 20, finalized, txHash: tx },
    receipt: {
      chainId: 100,
      status: "0x1",
      blockNumber: 20,
      blockHash: block,
      transactionHash: tx,
      logs: [
        {
          address: buy.to,
          topics: [batchCreatedTopic, batch],
          removed: false,
          logIndex: 2,
          data: encodeAbiParameters(parseAbiParameters("uint256,uint256,address,uint8,uint8,bool"), [
            BigInt(q.total),
            BigInt(q.perChunk) + 1n,
            q.owner as `0x${string}`,
            21,
            16,
            true,
          ]),
        },
      ],
    },
    bee: {
      owner: q.owner,
      healthy: true,
      peers: 1,
      syncedBlock,
      stamp: {
        batchID: batch.slice(2),
        exists: true,
        usable: true,
        immutableFlag: true,
        depth: 21,
        bucketDepth: 16,
        batchTTL: 604800,
        utilization: 16,
        utilizationRatio: 0.5,
      },
    },
  };
}

// Use the actual community sessions, D1, R2 and writer. Only provider responses and time are local.
export async function checkPaidOrders(
  env: CommunityEnv,
  ports: CommunityDependencies,
  host: Login,
  sponsor: Login,
  unrelated: Login,
  payer: string,
  community: string,
) {
  const db = env.DB;
  const owner = env.LIVE_PAID_OWNER!;
  const config = publicationConfiguration(env);
  assert.ok(config && "paidOwner" in config);
  const ddl = await readFile(
    new URL("../../apps/community-wizard/infra/migrations/0031_live_paid_orders.sql", import.meta.url),
    "utf8",
  );
  await db.prepare(ddl).run();
  let writer = createSwarmLiveTransport(db, env.MEDIA, config, { recoverOnStart: false });
  const start = Date.now();
  let now = start;
  const capture = crypto.randomUUID();
  const expires = start + 30_000;
  const observed: (string | null)[] = [];
  let finalized = 0,
    syncedBlock = 0,
    local = true,
    quotes = 0;
  const mount = () =>
    liveOrders(
      db,
      owner,
      {
        async observe(q, pinned) {
          observed.push(pinned);
          const paidTx = q.order === hash("d") ? hash("a") : tx;
          return finalized === 0 ? null : snapshot(q, now, finalized, syncedBlock, paidTx);
        },
        async checkLocal() {
          return local;
        },
      },
      () => now,
    );
  let reader = mount().admission;
  const quote: LiveOrderQuote = async () => {
    quotes++;
    return {
      chainId: 100,
      order: hash("5"),
      pricePerBlock,
      perChunk,
      first: 10,
      last: 30,
      observedAtMs: now,
      expiresAtMs: expires,
    };
  };
  function call(path: string, session?: Login, method = "GET", body?: BodyInit, terms = quote) {
    const headers = new Headers();
    if (path.endsWith("/go-live")) headers.set("x-live-capture", capture);
    if (session) {
      headers.set("cookie", session.cookie);
      headers.set("origin", session.origin);
      headers.set("x-csrf-token", session["x-csrf-token"]);
    }
    if (body) headers.set("content-type", "application/json");
    const dependencies: CommunityDependencies = {
      ...ports,
      now: () => now,
      liveStartAdmission: reader,
      liveOrderQuote: terms,
      releaseRuntime: () =>
        ({ liveTransport: writer }) as ReturnType<NonNullable<CommunityDependencies["releaseRuntime"]>>,
    };
    return communityFetch(new Request(host.origin + path, { headers, method, body }), env, dependencies);
  }
  const post = (path: string, who: Login, body?: BodyInit, terms?: LiveOrderQuote) =>
    call(path, who, "POST", body, terms);
  const privateReply = async (res: Response, status = 200) => {
    assert.equal(res.status, status);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
    return res.json();
  };
  const rows = async () => (await db.prepare("SELECT * FROM live_paid_orders").all()).results;
  const setup = "/api/live/setup";
  const input = JSON.stringify({ requestId: "order-retry-setup-01", title: "Evening broadcast" });
  try {
    assert.equal((await post(setup, sponsor, input)).status, 403);
    const created = (await privateReply(await post(setup, host, input), 201)) as {
      setup: { id: string };
      reservationPath: string;
    };
    const id = created.setup.id;
    const invite = created.reservationPath;
    assert.match(invite, /^\/api\/live\/setup\/reserve\/[a-f0-9]{64}$/);
    const retry = (await privateReply(await post(setup, host, input))) as typeof created;
    assert.equal(retry.setup.id, id);
    assert.equal(retry.reservationPath, invite);
    // Origin is checked before the session. Exercise both independently.
    assert.equal((await call(invite, undefined, "POST")).status, 403);
    assert.equal((await post(invite, { ...sponsor, cookie: "" })).status, 401);
    assert.equal((await post(invite, { ...sponsor, "x-csrf-token": "" })).status, 403);
    assert.equal((await post(invite, sponsor, JSON.stringify({ payer, owner }))).status, 400);
    assert.equal((await post(invite + "?price=0", sponsor)).status, 400);
    assert.equal(quotes, 0);
    for (const change of [{ expiresAtMs: now }, { observedAtMs: now - 60_001 }, { perChunk: "1" }]) {
      const result = await post(invite, sponsor, undefined, async (b) => ({ ...(await quote(b)), ...change }));
      assert.equal(result.status, 503);
    }
    assert.deepEqual(await rows(), []);

    // Interleave two same-payer retries and a different sponsor before any quote returns.
    const loser = await post(invite, host, undefined, async (a) => {
      const duplicate = await post(invite, sponsor, undefined, async (b) => {
        assert.deepEqual(await privateReply(await post(invite, sponsor)), { reserved: true });
        return { ...(await quote(b)), order: hash("a") };
      });
      assert.deepEqual(await privateReply(duplicate), { reserved: true });
      return { ...(await quote(a)), order: hash("b") };
    });
    assert.equal(loser.status, 409);
    const first = await rows();
    assert.equal(first.length, 1);
    assert.equal(first[0]!.payer, payer);
    assert.equal(first[0]!.nonce, hash("5"));
    assert.equal(first[0]!.account_id, host.accountId);
    const before = quotes;
    assert.equal((await post(invite, sponsor, new Uint8Array())).status, 200);
    assert.equal((await post(invite, host)).status, 409);
    assert.equal(quotes, before);
    assert.deepEqual(await rows(), first);

    // Two tabs can prepare different invitations before either sponsor acts.
    // Once one wins, the host must always recover exactly that reservation.
    const alternate = (await privateReply(
      await post(
        setup,
        host,
        JSON.stringify({
          requestId: "order-retry-setup-02",
          title: "Second broadcast",
        }),
      ),
      201,
    )) as typeof created;
    const reservedPath = "/api/live/reserved-setup";
    async function checkExclusive() {
      assert.notEqual(alternate.reservationPath, invite);
      const other = await post(alternate.reservationPath, host, undefined, async (scope) => ({
        ...(await quote(scope)),
        order: hash("d"),
        expiresAtMs: now + 300_000,
      }));
      assert.equal(other.status, 409);
      assert.deepEqual(await other.json(), { error: "live_reservation_unavailable" });
      assert.equal((await rows()).length, 1);
      assert.deepEqual(await privateReply(await call(reservedPath, host)), { setupId: id });
    }
    await checkExclusive();
    const issue = setup + "/" + id + "/payment-link";
    assert.equal((await post(issue, sponsor)).status, 404);
    // A host can recover an issued link, but a GET must never create it.
    assert.equal((await call(issue, host)).status, 404);
    assert.equal((await call(issue, sponsor)).status, 404);
    const issued = await post(issue, host);
    assert.equal(issued.status, 200);
    const { sponsorUrl } = (await issued.json()) as { sponsorUrl: string };
    assert.match(sponsorUrl, /^\/api\/public\/live-payment\/[a-f0-9]{64}$/);
    const beforeRecovery = await rows();
    assert.deepEqual(await privateReply(await call(issue, host)), { sponsorUrl });
    assert.equal((await call(issue, sponsor)).status, 404);
    assert.equal((await call(issue, unrelated)).status, 404);
    assert.deepEqual(await rows(), beforeRecovery);
    const handle = sponsorUrl.split("/").at(-1)!;
    const review = "/api/live/payment-review/" + handle;
    const confirm = "/api/live/payment-confirmation/" + handle;
    const payment = await call(sponsorUrl);
    assert.equal(payment.headers.get("cache-control"), "no-store");
    const terms = {
      method: "contract",
      network: "Gnosis",
      amountDisplay: "6.0744323762749440 xBZZ",
      contractAddress: "0x45a1502382541cd610cc9068e88727426b696293",
      community,
      expiresAtMs: expires,
    };
    assert.deepEqual(await payment.json(), { funding: { ...terms, phase: "review", transactions: [] } });
    assert.equal((await call(review, host)).status, 404);
    const privateView = (await privateReply(await call(review, sponsor))) as {
      funding: { review: { payer: string; order: string; approval: string; purchase: string } };
    };
    assert.equal(privateView.funding.review.payer, payer);
    assert.equal(privateView.funding.review.order, hash("5"));
    assert.match(privateView.funding.review.approval, /^0x095ea7b3/);
    assert.match(privateView.funding.review.purchase, /^0x5239af71/);
    assert.equal((await post(confirm, unrelated)).status, 404);
    assert.equal((await post(confirm, sponsor, JSON.stringify({ tx }))).status, 400);
    assert.deepEqual(observed, []);
    const go = setup + "/" + id + "/go-live";
    const check = async (who: Login, phase: string) => {
      const reply = await privateReply(await post(confirm, who));
      assert.deepEqual(reply, {
        handle,
        chainId: 100,
        phase,
        ...(phase === "waiting" ? {} : { tx, validUntilMs: now + 60_000 }),
      });
    };
    await check(host, "waiting");
    assert.equal((await post(go, host)).status, 409);
    finalized = 19;
    await check(sponsor, "confirming");
    assert.equal((await rows())[0]!.tx, null);
    finalized = 20;
    await check(host, "preparing");
    assert.equal((await post(go, host)).status, 409);
    assert.equal((await rows())[0]!.tx, tx);
    assert.equal((await call(review, sponsor)).status, 404);
    assert.equal((await post(invite, sponsor)).status, 409);
    reader = mount().admission;
    syncedBlock = 30;
    now = expires + 1;
    await check(sponsor, "ready");
    await check(host, "ready");
    assert.equal(observed.at(-1), tx);
    // Reaching the original quote deadline cannot release a paid order.
    await checkExclusive();
    local = false;
    assert.equal((await post(confirm, sponsor)).status, 503);
    local = true;
    finalized = 19;
    assert.equal((await post(confirm, host)).status, 503);
    assert.deepEqual(await (await call(sponsorUrl)).json(), {
      funding: {
        ...terms,
        phase: "preparing",
        transactions: [{ kind: "purchase", href: "https://gnosisscan.io/tx/" + tx }],
      },
    });
    assert.equal((await post(go, host)).status, 409);
    const count = async () =>
      (await db.prepare("SELECT COUNT(*) AS n FROM live_broadcasts WHERE setup_id=?").bind(id).first())?.n;
    assert.equal(await count(), 0);
    finalized = 20;
    const previous = observed.length;
    assert.equal((await post(go, sponsor)).status, 404);
    assert.equal(observed.length, previous);
    const started = await post(go, host);
    assert.equal(started.status, 201);
    assert.equal((await call(issue, host)).status, 404);
    assert.deepEqual(await privateReply(await call(reservedPath, host)), { setupId: null });
    const result = (await started.json()) as { broadcast: { id: string } };
    assert.deepEqual(observed.slice(previous), [tx, tx]);
    assert.ok(result.broadcast.id);
    for (const value of [tx, hash("5"), payer, owner, "paidAdmission"]) {
      assert.ok(!JSON.stringify(result).includes(value));
    }
    // Lose the start reply and reconstruct the reader from persisted state.
    reader = mount().admission;
    const retryStart = await post(go, host);
    assert.equal(retryStart.status, 200);
    assert.equal(((await retryStart.json()) as typeof result).broadcast.id, result.broadcast.id);
    assert.equal(await count(), 1);
    assert.deepEqual(await privateReply(await call(reservedPath, host)), { setupId: null });
    for (const who of [host, sponsor, unrelated]) {
      const session = await call("/api/session", who);
      assert.equal(session.status, 200);
      assert.equal(
        ((await session.json()) as { liveHost: boolean }).liveHost,
        who === host,
        "paid session host",
      );
    }

    // A transfer included in the first window may finalize only after another
    // sponsor has reserved a newer setup. Recover the paid one without rotation.
    const late = alternate;
    const fresh = (await privateReply(
      await post(
        setup,
        host,
        JSON.stringify({
          requestId: "order-retry-setup-03",
          title: "Later broadcast",
        }),
      ),
      201,
    )) as typeof created;
    const quoteFor =
      (digit: string): LiveOrderQuote =>
      async (scope) => ({
        ...(await quote(scope)),
        order: hash(digit),
        expiresAtMs: now + 30_000,
      });
    assert.equal((await post(late.reservationPath, sponsor, undefined, quoteFor("d"))).status, 200);
    const lateLink = setup + "/" + late.setup.id + "/payment-link";
    const lateUrl = ((await (await post(lateLink, host)).json()) as { sponsorUrl: string }).sponsorUrl;
    const confirmLate = "/api/live/payment-confirmation/" + lateUrl.split("/").at(-1);
    now += 30_001;
    assert.equal((await post(fresh.reservationPath, host, undefined, quoteFor("e"))).status, 200);
    assert.deepEqual(await privateReply(await call(reservedPath, host)), { setupId: fresh.setup.id });
    const freshLink = setup + "/" + fresh.setup.id + "/payment-link";
    const freshUrl = ((await (await post(freshLink, host)).json()) as { sponsorUrl: string }).sponsorUrl;
    const freshReview = "/api/live/payment-review/" + freshUrl.split("/").at(-1);
    assert.equal((await call(freshReview, host)).status, 200);
    writer.close();
    const closed = await call(freshReview, host);
    writer = createSwarmLiveTransport(db, env.MEDIA, config, { recoverOnStart: false });
    assert.equal((await call(freshReview, host)).status, 200);
    assert.equal((await post(confirmLate, sponsor)).status, 200);
    const superseded = await call(freshReview, host);
    assert.deepEqual([closed.status, superseded.status], [503, 404]);
    assert.deepEqual(await closed.json(), { error: "live_payment_unavailable" });
    assert.deepEqual(await superseded.json(), { error: "live_payment_not_found" });
    assert.deepEqual(await privateReply(await call(reservedPath, host)), { setupId: late.setup.id });
    assert.deepEqual(await privateReply(await call(lateLink, host)), { sponsorUrl: lateUrl });
    assert.equal((await rows()).length, 3);
  } finally {
    writer.close();
  }
}
