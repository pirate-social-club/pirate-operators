// A reservation alone could be called an issued link. Either issuer could leave
// the only proof in the index, or a matching file digest could hide a pointer
// to a different setup. A returned link must still read its own receipt without
// offering another payment. Exercise the actual archive, including its report.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { REPORT } from "../../deploy/linux/community-copy-format.ts";
import { settleCommunity } from "../../deploy/linux/community-return-settle.ts";
import { openSqliteD1 } from "../../deploy/linux/d1-sqlite.ts";
import type { AuthContext } from "../../packages/community/accounts.ts";
import { hashJson, hashText } from "../../packages/community/common.ts";
import { LIVE_ROOM } from "../../packages/community/live.ts";
import { communityLiveApi } from "../../services/community-live.ts";
import { liveOrders } from "../../services/community-live-evidence.ts";
import { createSwarmLiveTransport } from "../../services/community-live-swarm.ts";
import { snapshot } from "./live-paid-checkout.ts";
import { plansFolder, returnFiles } from "./return-files.ts";
import { a, h } from "./web2-directory.ts";

export async function checkLiveLink(issuer: "host" | "payer", folder: string,
  context: AuthContext, host: Record<string, string>,
  store: (folder: string, use: (media: R2Bucket) => Promise<unknown>) => Promise<void>,
  archive: (root: string) => Promise<() => Promise<{
    opened: string; sha256: string; problems: string[]; withoutEvidence?: number;
  }>>,
) {
  const { origin, communityId } = context, now = Date.now(), hostWallet = a("1"), paidOwner = a("2");
  const file = (root: string) => join(root, "state/data/db/one.sqlite");
  const copy = await archive(folder);
  const recopy = async (root: string) => (await archive(root))();
  const marker = "livePaymentLink:" + h("5");
  let setupId = "", invitation = "", url = "", handle = "";
  type Action = "reserve" | "before" | "after" | "recover" | "issue" | "retry" | "opened" | "confirm"
    | "return" | "return-empty" | "return-unpaid" | "return-missing";
  async function visit(root: string, action: Action, copySha256 = "") {
    const hold = { schema: "pirate.community-return-hold/1" as const, returnId: "b".repeat(64), copySha256 };
    const returned = action.startsWith("return");
    if (returned) {
      const contents = await readFile(file(root));
      if (handle) {
        assert.equal(contents.includes(handle), false);
        assert.equal((await readFile(join(root, REPORT))).includes(handle), false);
      }
      const saved = openSqliteD1(file(root));
      try {
        for (const table of ["login_challenges", "community_sessions"])
          assert.equal(await saved.prepare(`SELECT count(*) AS n FROM ${table}`).first("n"), 0);
      } finally { saved.close(); }
      const result = settleCommunity(file(root), now, { paidOwner, hostWallet, copySha256 }, hold.returnId);
      assert.deepEqual(result.paidWithoutBroadcast, action === "return" ? [setupId] : []);
    }
    await store(root, async bucket => {
      // Interrupt the first object write. Everything else uses the persisted store.
      let interrupted = false;
      const media = action !== "before" ? bucket : new Proxy(bucket, {
        get(target, property) {
          if (property === "put") return async (key: string) => {
            assert.match(key, /\/payment-link\//);
            interrupted = true;
            throw new Error("interrupted");
          };
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const nodeUrl = "https://writer.invalid";
      const feedPrivateKey = (await readFile(join(root, "state/inputs/live-feed.hex"), "utf8")).slice(2);
      const sql = openSqliteD1(file(root)), db = sql as unknown as D1Database;
      const liveTransport = createSwarmLiveTransport(db, media, { paidOwner, hostWallet, nodeUrl, gatewayUrl: nodeUrl, feedPrivateKey },
        { recoverOnStart: false });
      const admission = liveOrders(db, paidOwner, {
        async observe(order) {
          assert.equal(action, "confirm");
          return snapshot(order, now, 21, 30, h("6"), 600_000);
        },
        async checkLocal() { return true; },
      }, () => now).admission;
      // Seed scoped fixture sessions. A return discarded all the old sessions.
      async function payer(link: string) {
        const value = randomUUID().replaceAll("-", "").repeat(2);
        await sql.prepare("INSERT INTO login_challenges VALUES(?,?,?,?,?,?,0)")
          .bind(hashText(value), communityId, "payer-session:" + origin + "/#/" + link, a("3"), "csrf", now + 600_000).run();
        return { origin, cookie: "__Host-live_payer=" + value, "x-csrf-token": "csrf", "x-live-payer": "1" };
      }
      const call = async (path: string, headers?: Record<string, string>, body?: string, method = headers ? "POST" : "GET") => {
        const response = await communityLiveApi(new Request(origin + path, { headers, body, method }), {
          DB: db, MEDIA: media, LIVE_HOST_WALLET: hostWallet, LIVE_PAID_OWNER: paidOwner,
          LIVE_SWARM_NODE_URL: nodeUrl, LIVE_SWARM_GATEWAY_URL: nodeUrl, LIVE_SWARM_FEED_PRIVATE_KEY: feedPrivateKey,
          COMMUNITY_PIN_SERVICE: { fetch: async () => Response.json({ bytes: LIVE_ROOM, below: 0 }) },
          ...(returned ? { UPGRADE_HOLD: plansFolder(returnFiles(hold)) } : {}),
        }, context, (value, status) => Response.json(value, { status: status ?? 200 }),
        async () => ({ ports: { liveTransport } }), () => now, admission, async () => {
          assert.equal(action, "reserve");
          return { chainId: 100, order: h("5"), pricePerBlock: "209528", perChunk: String(209528n * 138240n),
            first: 10, last: 30, observedAtMs: now, expiresAtMs: now + 600_000 };
        });
        assert.ok(response?.ok);
        return await response.json() as { setup: { id: string }; reservationPath: string; sponsorUrl: string;
          tx: string; funding: { phase: string; transactions: unknown[]; review?: unknown } };
      };
      try {
        if (action === "reserve") {
          const result = await call("/api/live/setup", { ...host, "content-type": "application/json" },
            JSON.stringify({ requestId: randomUUID(), title: "Live" }));
          setupId = result.setup.id;
          invitation = "live-invite/" + result.reservationPath.split("/").at(-1);
          await call(result.reservationPath, await payer(invitation));
        } else if (["before", "after", "recover", "issue", "retry"].includes(action)) {
          const path = "/api/live/setup/" + setupId + "/payment-link";
          const issue = async () => issuer === "host" ? call(path, host)
            : call("/api/live/payer/" + invitation + "/continue", await payer(invitation));
          const recover = () => call(path, host, undefined, "GET");
          if (action === "before") {
            await assert.rejects(issue(), { code: "live_payment_unavailable", status: 503 });
            assert.equal(interrupted, true);
            await assert.rejects(recover(), { code: "live_payment_not_found", status: 404 });
            return;
          }
          if (action === "after") {
            // The object can survive a failed record write. Neither response may
            // expose the handle until recovery can also preserve its evidence.
            await sql.exec(`CREATE TEMP TRIGGER interrupt_link BEFORE INSERT ON karaoke_state
              WHEN NEW.key GLOB 'livePaymentLink:*' BEGIN SELECT RAISE(ABORT,'interrupted'); END`);
            for (const send of [issue, recover])
              await assert.rejects(send(), { code: "live_payment_unavailable", status: 503 });
            return;
          }
          if (action === "retry") {
            assert.equal((await issue()).sponsorUrl, url);
            return;
          }
          url = (await (action === "recover" ? recover() : issue())).sponsorUrl;
          assert.match(url, /^\/api\/public\/live-payment\/[a-f0-9]{64}$/);
          handle = url.split("/").at(-1)!;
        } else if (action === "opened") {
          await call("/api/live/payment-progress/" + handle + "/opened", await payer("live-payment/" + handle));
        } else if (action === "confirm") {
          const auth = await payer("live-payment/" + handle);
          await call("/api/live/payment-progress/" + handle + "/sent", auth);
          assert.equal((await call("/api/live/payment-confirmation/" + handle, auth)).tx, h("6"));
        } else {
          const review = await sql.prepare("SELECT value FROM karaoke_state WHERE key=?")
            .bind("communityReturn:reviewLive:" + h("5")).first<string>("value");
          assert.ok(review);
          assert.equal(JSON.parse(review).copySha256, copySha256);
          assert.equal(JSON.parse(review).closed, false);
          if (action === "return-empty") {
            assert.equal((await media.list({ prefix: "live/" + communityId + "/payment-link/" })).objects.length, 0);
            return;
          }
          if (action === "return-missing") {
            await assert.rejects(call(url), { code: "live_payment_not_found", status: 404 });
            return;
          }
          const { funding } = await call(url);
          const paid = action === "return";
          assert.equal(funding.phase, paid ? "preparing" : "expired");
          assert.deepEqual(funding.transactions, paid ? [{ kind: "purchase", href: "https://gnosisscan.io/tx/" + h("6") }] : []);
          assert.equal(funding.review, undefined);
          const auth = await payer("live-payment/" + handle);
          await assert.rejects(call("/api/live/payment-review/" + handle, auth, undefined, "GET"), paid
            ? { code: "live_payment_not_found", status: 404 }
            : { code: "community_return_broadcasts_held", status: 409 });
        }
      } finally { liveTransport.close(); sql.close(); }
    });
  }

  await visit(folder, "reserve");
  const reserved = await copy();
  assert.deepEqual(reserved.problems, []);
  assert.equal(reserved.withoutEvidence, 1);
  await store(reserved.opened, async media =>
    assert.equal((await media.list({ prefix: "live/" + communityId + "/payment-link/" })).objects.length, 0));
  if (issuer === "host") {
    await visit(folder, "before");
    const empty = await copy();
    assert.deepEqual(empty.problems, []);
    assert.equal(empty.withoutEvidence, 1);
    await visit(empty.opened, "return-empty", empty.sha256);
    const later = await recopy(empty.opened);
    assert.deepEqual(later.problems, []);
    assert.equal(later.withoutEvidence, 1);

    await visit(folder, "after");
    const interrupted = await copy();
    assert.deepEqual(interrupted.problems, []);
    assert.equal(interrupted.withoutEvidence, undefined);
    await visit(folder, "recover");
    await visit(interrupted.opened, "return-unpaid", interrupted.sha256);
    // Only the pointer showed issuance in that snapshot. The next copy
    // must still require it even if the index subsequently loses the entry.
    const key = "live/" + communityId + "/payment-link/" + hashJson(handle).slice(2) + ".json";
    await scopes(interrupted.opened);
    await store(interrupted.opened, media => media.delete(key));
    assert.deepEqual((await recopy(interrupted.opened)).problems, [key]);
  } else await visit(folder, "issue");
  const pointer = "live/" + communityId + "/payment-link/" + hashJson(handle).slice(2) + ".json";
  const setup = "live/" + communityId + "/setup/" + setupId + ".json";
  const put = (key: string, value: string) => store(folder, media => media.put(key, value));
  const remove = (key: string) => store(folder, media => media.delete(key));
  let saved = "";
  await store(folder, async media => { saved = await (await media.get(pointer))!.text(); });
  assert.equal(JSON.parse(saved).setupId, setupId);

  async function legacy() {
    const sql = openSqliteD1(file(folder));
    try {
      const removed = await sql.prepare("DELETE FROM karaoke_state WHERE key=?").bind(marker).run();
      assert.equal(removed.meta.changes, 1);
    } finally { sql.close(); }
  }
  async function scopes(root: string, ...values: string[]) {
    const sql = openSqliteD1(file(root));
    try {
      await sql.exec("DELETE FROM login_challenges");
      for (const value of values) await sql.prepare("INSERT INTO login_challenges VALUES(?,?,?,?,?,?,1)")
        .bind(randomUUID(), communityId, value, a("3"), "fixture", now - 1).run();
    } finally { sql.close(); }
  }

  // No transaction or progress yet. Host recovery or the payer issued the URL.
  await remove(pointer);
  assert.deepEqual((await copy()).problems, [pointer]);
  if (issuer === "payer") {
    // The real continuation left a payment session. Even after the copy
    // scrubs it, the next archive must still report the loss.
    await legacy();
    const missing = await copy();
    assert.deepEqual(missing.problems, [pointer]);
    await visit(missing.opened, "return-missing", missing.sha256);
    assert.deepEqual((await recopy(missing.opened)).problems, [pointer]);

    const scope = origin + "/#/live-payment/" + handle;
    for (const evidence of [scope, "payer-session:" + scope + ":named-member:" + h("8")]) {
      await scopes(folder, evidence);
      assert.deepEqual((await copy()).problems, [pointer]);
    }
    await scopes(folder, scope + "0", scope + ":wrong", "payer-session:" + origin + "/#/live-invite/" + handle,
      "https://other.invalid/#/live-payment/" + handle, origin + "/#/live-payment/" + "9".repeat(64));
    const unrelated = await copy();
    assert.deepEqual(unrelated.problems, []);
    assert.equal(unrelated.withoutEvidence, 1);
  }
  await visit(folder, "retry");
  // Each issuer also leaves proof independent of all payer scopes.
  await scopes(folder);
  await remove(pointer);
  assert.deepEqual((await copy()).problems, [pointer]);
  await visit(folder, "retry");
  if (issuer === "host") {
    await visit(folder, "opened");
    await legacy();
    await scopes(folder);
    await remove(pointer);
    assert.deepEqual((await copy()).problems, [pointer]);
    await put(pointer, saved);
    await remove("live/" + communityId + "/payment-opened/" + hashJson(h("5")).slice(2) + ".json");
    await visit(folder, "retry");
  }
  if (issuer === "payer") {
    // No paid setup check could yet catch this replacement.
    let original = "";
    await store(folder, async media => {
      original = await (await media.get(setup))!.text();
      await media.put(setup, JSON.stringify({ ...JSON.parse(original), accountId: "another" }));
    });
    assert.deepEqual((await copy()).problems, [setup]);
    await put(setup, original);
  }
  await visit(folder, "confirm");
  const intact = await copy();
  assert.deepEqual(intact.problems, []);
  assert.equal(intact.withoutEvidence, undefined);
  await visit(intact.opened, "return", intact.sha256);

  if (issuer === "payer") {
    await put(pointer, JSON.stringify({ setupId: randomUUID() }));
    assert.deepEqual((await copy()).problems, [pointer]);
    await put(pointer, "{");
    assert.deepEqual((await copy()).problems, [pointer]);
    await put(pointer, saved);
    let original = "";
    await store(folder, async media => { original = await (await media.get(setup))!.text(); });
    await remove(setup);
    assert.deepEqual((await copy()).problems, [setup]);
    await put(setup, original);
    const sql = openSqliteD1(file(folder));
    try {
      await sql.prepare("UPDATE karaoke_state SET value=? WHERE key=?").bind("different", "livePaymentLink:" + h("5")).run();
    } finally { sql.close(); }
    assert.deepEqual((await copy()).problems, [pointer]);
    await assert.rejects(visit(folder, "retry"), { code: "live_payment_unavailable", status: 503 });
  } else {
    // Simulate an older release. Its indexed pointer still works. A progress
    // record independently requires that pointer even if the index drops it.
    await legacy();
    await scopes(folder);
    const older = await copy();
    assert.deepEqual(older.problems, []);
    await visit(older.opened, "return", older.sha256);
    await remove(pointer);
    assert.deepEqual((await copy()).problems, [pointer]);
    await remove("live/" + communityId + "/payment-sent/" + hashJson(h("5")).slice(2) + ".json");
    const unknown = await copy();
    assert.deepEqual(unknown.problems, []);
    assert.equal(unknown.withoutEvidence, 1);
  }
}
