// Measurement only: how long this fixture's chain, which makes no block by itself,
// still passes as a current one, and what the reading says once it does not.
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

test("how long a local chain without new blocks counts as current", { timeout: 900_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, nativeOriginal: true });
  t.after(() => f.close());
  const began = Date.now(), seen: string[] = [];
  const age = async (tag: string) => {
    const block = (await f.chain.rpc("eth_getBlockByNumber", [tag, false])) as { timestamp: string };
    return Math.round(Date.now() / 1000 - Number(block.timestamp));
  };
  for (let n = 0; n < 34; n++) {
    await pause(Math.max(0, began + n * 20_000 - Date.now()));
    const result = await f.application.liveConfiguration().then(() => "read", (error: { code?: string; message?: string }) => error.code ?? error.message);
    seen.push(`${n * 20}s ${result} safe ${await age("safe")} latest ${await age("latest")}`);
  }
  t.diagnostic(JSON.stringify(seen));
  assert.ok(seen[0]!.includes(" read "));
});
