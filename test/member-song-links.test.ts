import test from "node:test";
import assert from "node:assert/strict";
import { songButtons } from "./fixtures/member-song-links.ts";
import { botFixture } from "./telegram-bot-fixture.ts";

test("song buttons follow the exact current gateway and discard stale or ambiguous selections", async () => {
  const gateway = "https://community.eth.gateway.invalid";
  const urls = await songButtons("0x" + "ab".repeat(32), "https://community.hns1", gateway);
  const song = gateway + "/#song-0x" + "b".repeat(64);
  assert.deepEqual(urls, [song, song]);
});

test("ordinary song buttons keep the original site", async t => {
  const f = await botFixture();
  t.after(f.dispose);
  await f.choose();
  await f.command("/website");
  await f.command("/rewards");
  const buttons = f.sent.flatMap(({ message }) => message.kind === "text" ? message.buttons?.flat() ?? [] : []);
  for (const label of ["Open song", "Continue on website"])
    assert.equal(buttons.find(b => b.text === label)?.url, "https://community.example/#song-0x" + "b".repeat(64));
});
