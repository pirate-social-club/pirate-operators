// Paying for a livestream right after setup, while the registration is in a
// block that is not safe yet.
//
// Ways this can fail:
// - an invitation, an order, a payment link or a price is given out before the
//   registration is safe, so somebody pays for a community that may not last;
// - the refusal is a general one, so the page cannot say what it waits for;
// - the rest of the site is held back with it;
// - it stays refused once the block is safe.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

test("paying for a livestream opens once the registration is safe, and says so until then", { timeout: 240_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, nativeOriginal: true });
  t.after(f.close);
  t.mock.method(console, "warn", () => {});
  const { env, db } = f.application, { chain } = f;
  // The table that every installation with Live has besides the fixture's own.
  const orderTable = await readFile(
    new URL("../apps/community-wizard/infra/migrations/0031_live_paid_orders.sql", import.meta.url), "utf8");
  for (const part of orderTable.replace(/--.*$/gm, "").split(";")) if (part.trim()) await db.prepare(part).run();
  await chain.holdSafe(BigInt(chain.enrolled.receipt.blockNumber) - 1n);
  const host = await f.login();
  Object.assign(env, {
    LIVE_HOST_WALLET: host.session.mossAddress.toLowerCase(),
    LIVE_PAID_OWNER: "0x" + "34".repeat(20),
    LIVE_SWARM_NODE_URL: "https://writer.example.invalid",
    LIVE_SWARM_GATEWAY_URL: "https://gateway.example.invalid",
    LIVE_SWARM_FEED_PRIVATE_KEY: "0x" + "56".repeat(32),
    LIVE_PAID_RPC_A: "https://left.example.invalid",
    LIVE_PAID_RPC_B: "https://right.example.invalid",
  });
  const link = "7".repeat(64), id = "11111111-1111-4111-8111-111111111111";
  const read = async (path: string, signedIn = true) =>
    await f.application.fetch(path, signedIn ? { headers: { cookie: host.cookie } } : undefined);
  const setup = () => host.write("/api/live/setup", "POST",
    JSON.stringify({ requestId: "first-minutes-live-1", title: "Opening night" }), { "content-type": "application/json" });
  const others: [string, () => Promise<Response>][] = [
    ["its own order", () => read("/api/live/reserved-setup")],
    ["a setup", () => read(`/api/live/setup/${id}`)],
    ["a link again", () => read(`/api/live/setup/${id}/payment-link`)],
    ["the public price", () => read(`/api/public/live-payment/${link}`, false)],
    ["the wallet order", () => read(`/api/live/payment-review/${link}`)],
    ["a reservation", () => host.write(`/api/live/setup/reserve/${link}`, "POST", "")],
    ["a new link", () => host.write(`/api/live/setup/${id}/payment-link`, "POST", "")],
    ["the proof of payment", () => host.write(`/api/live/payment-confirmation/${link}`, "POST", "")],
  ];
  const answer = async (response: Response) =>
    [response.status, (await response.json() as { error?: string }).error];

  for (const [name, ask] of [["an invitation", setup] as const, ...others])
    assert.deepEqual(await answer(await ask()), [503, "community_registration_confirming"], name);
  const orders = () => db.prepare("SELECT COUNT(*) AS n FROM live_paid_orders").first<number>("n");
  assert.equal(await orders(), 0);
  assert.equal((await read("/api/session")).status, 200, "the site itself is open");
  assert.equal((await read("/api/feed", false)).status, 200);

  chain.releaseSafe();
  const opened = await setup();
  assert.equal(opened.status, 201, await opened.clone().text());
  const { reservationPath } = await opened.json() as { reservationPath: string };
  assert.match(reservationPath, /^\/api\/live\/setup\/reserve\/[0-9a-f]{64}$/);
  assert.deepEqual(await (await read("/api/live/reserved-setup")).json(),
    { setupId: null, invitation: { title: "Opening night", reservationPath } }, "the host can go on with it");
  for (const [name, ask] of others)
    assert.notEqual((await answer(await ask()))[1], "community_registration_confirming", name);
});
