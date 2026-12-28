import assert from "node:assert/strict";
import test from "node:test";
import { telegramApi } from "../services/telegram-api.ts";
import type { SongSite } from "../services/telegram-bot-view.ts";
import { botFixture } from "./telegram-bot-fixture.ts";
import { actor, linkFixture } from "./telegram-fixture.ts";
import { TelegramOutbox, type TelegramOutbound } from "../services/telegram-outbox.ts";

const origin = "https://community.hns1";
const gateway = "https://community.eth.gateway.invalid";
const path = "/#song-0x" + "b".repeat(64);
const approved = {
  origin, communityId: actor.communityId, generation: 2,
  origins: ["https://community.eth", gateway],
};

function songButton(url = gateway + path) {
  return { kind: "text" as const, text: "Song", buttons: [[{ text: "Open song", url }]] };
}

function sender(songSite?: SongSite, loseFirstResponse = false) {
  const requests: unknown[] = [];
  const api = telegramApi({
    botId: actor.botId,
    botToken: actor.botId + ":" + "-".repeat(21),
    apiOrigin: "https://transport.invalid",
    communityOrigin: origin,
    scope: actor,
    songSite,
  }, (async (_input, init) => {
    requests.push(JSON.parse(String(init?.body)).reply_markup.inline_keyboard);
    if (loseFirstResponse && requests.length === 1) throw new Error("response lost");
    return Response.json({ ok: true, result: { message_id: requests.length } });
  }) as typeof fetch);
  return { api, requests };
}

test("the sender delivers website and reward song buttons to the current gateway or canonical site", async t => {
  let current: typeof approved | undefined = approved;
  const songSite = async () => current;
  const f = await botFixture({ origin, songSite });
  t.after(f.dispose);
  const { api, requests } = sender(songSite);
  await f.choose();
  for (const site of [gateway, origin]) {
    for (const [command, text] of [["/website", "Open song"], ["/rewards", "Continue on website"]]) {
      const start = f.sent.length;
      await f.command(command);
      const reply = f.sent.slice(start).find(({ message }) =>
        message.kind === "text" && message.buttons?.flat().some(button => button.text === text));
      assert.ok(reply, command);
      await api.send(actor, reply.message);
      assert.deepEqual(requests.at(-1), [[{ text, url: site + path }]]);
    }
    current = undefined;
  }
  assert.equal(requests.length, 4);
});

test("queued song buttons lose permission when the grant goes stale or becomes ambiguous", async () => {
  let current: typeof approved | undefined = approved;
  const { api, requests } = sender(async () => current);
  const message = songButton();
  await api.send(actor, message);
  for (current of [
    undefined,
    { ...approved, generation: 1 },
    { ...approved, generation: 3 },
    { ...approved, communityId: "0x" + "9".repeat(64) },
    { ...approved, origin: "https://other.example" },
    { ...approved, origins: ["https://community.eth.other.invalid"] },
    { ...approved, origins: [gateway, "https://community.eth.other.invalid"] },
  ]) {
    await assert.rejects(api.send(actor, message), {
      message: "telegram_button_origin_invalid", outcome: "known_failed", disposition: "permanent",
    });
  }
  assert.equal(requests.length, 1);
  const missing = sender();
  await assert.rejects(missing.api.send(actor, message), {
    message: "telegram_button_origin_invalid", outcome: "known_failed", disposition: "permanent",
  });
  assert.equal(missing.requests.length, 0);
  const unavailable = sender(async () => { throw new Error("unavailable"); });
  await assert.rejects(unavailable.api.send(actor, message), {
    message: "telegram_song_site_unavailable", outcome: "known_failed", disposition: "retryable",
  });
  assert.equal(unavailable.requests.length, 0);
});

test("a revoked button is cancelled and the next canonical reply leaves in the same drain", async t => {
  const f = await linkFixture();
  t.after(f.dispose);
  let current: typeof approved | undefined = approved;
  let reads = 0;
  const { api, requests } = sender(async () => {
    reads++;
    return current;
  });
  const outbox = new TelegramOutbox(f.grants, api);
  outbox.enqueue(actor, "revoked", songButton());
  outbox.enqueue(actor, "canonical", songButton(origin + path));
  current = undefined;
  assert.equal(await outbox.drain(actor), 1);
  assert.equal(reads, 1);
  assert.deepEqual(requests, [[[{ text: "Open song", url: origin + path }]]]);
  const rows = f.store.entries<TelegramOutbound>("outbox:").map(row => row.value);
  assert.deepEqual(rows.map(row => row.state), ["cancelled", "sent"]);
  assert.equal(rows[0].failure, "telegram_button_origin_invalid");
  assert.equal(f.store.entries("outbox-escalated:").length, 0);
});

test("a temporary grant read failure retries before sending", async t => {
  const f = await linkFixture();
  t.after(f.dispose);
  let unavailable = true;
  const { api, requests } = sender(async () => {
    if (unavailable) throw new Error("unavailable");
    return approved;
  });
  const outbox = new TelegramOutbox(f.grants, api);
  outbox.enqueue(actor, "read", songButton());
  assert.equal(await outbox.drain(actor), 0);
  assert.equal(requests.length, 0);
  const [{ value }] = f.store.entries<TelegramOutbound>("outbox:");
  assert.equal(value.state, "pending");
  assert.equal(value.failure, "telegram_song_site_unavailable");
  unavailable = false;
  f.advance(1_000);
  assert.equal(await outbox.drain(actor), 1);
  assert.deepEqual(requests, [[[{ text: "Open song", url: gateway + path }]]]);
});

test("revocation stops retries without ruling out delivery of an earlier lost response", async t => {
  const f = await linkFixture();
  t.after(f.dispose);
  let current: typeof approved | undefined = approved;
  const { api, requests } = sender(async () => current, true);
  const outbox = new TelegramOutbox(f.grants, api);
  outbox.enqueue(actor, "lost", songButton());
  outbox.enqueue(actor, "next", songButton(origin + path));
  assert.equal(await outbox.drain(actor), 0);
  assert.equal(requests.length, 1);
  const [{ value }] = f.store.entries<TelegramOutbound>("outbox:");
  assert.equal(value.failure, "telegram_delivery_uncertain");
  assert.equal(value.nextAt, f.now() + 5_000);
  current = undefined;
  f.advance(5_000);
  assert.equal(await outbox.drain(actor), 1);
  assert.deepEqual(requests, [
    [[{ text: "Open song", url: gateway + path }]],
    [[{ text: "Open song", url: origin + path }]],
  ]);
  const [lost, next] = f.store.entries<TelegramOutbound>("outbox:");
  assert.equal(lost.value.state, "unknown");
  assert.equal(lost.value.unrecoverable, true);
  assert.equal(lost.value.failure, "telegram_delivery_uncertain");
  assert.equal(f.store.entries("outbox-escalated:").length, 1);
  assert.equal(next.value.state, "sent");
});

test("a gateway grant does not enable rewards for a guest-only bot", async t => {
  const f = await botFixture({ origin, guestsOnly: true, songSite: async () => approved });
  t.after(f.dispose);
  await f.command("/start");
  const start = f.sent.length;
  await f.command("/rewards");
  assert.deepEqual(f.sent.slice(start).map(reply => reply.message), [{
    kind: "text",
    text: "Use /songs to practise, /stop to end a lesson, or /download to save the current song.",
  }]);
});

test("member access admits only an exact gateway song URL before transport", async () => {
  const { api, requests } = sender(async () => approved);
  for (const url of [
    "https://community.eth" + path,
    gateway + ".other.invalid" + path,
    gateway + ":443" + path,
    "http://community.eth.gateway.invalid" + path,
    "not a URL",
    "https://user@community.eth.gateway.invalid" + path,
    "https://user@community.hns1" + path,
    "blob:" + origin + path,
    gateway + "/telegram/connect?reference=unused",
    gateway + "/#settings/learning",
    gateway + "/?next=elsewhere" + path.slice(1),
    gateway + path.slice(0, -1),
    gateway + path + "/extra",
  ]) {
    await assert.rejects(api.send(actor, songButton(url)), {
      message: "telegram_button_origin_invalid", outcome: "known_failed", disposition: "permanent",
    });
  }
  assert.equal(requests.length, 0);
});
