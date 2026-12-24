import assert from "node:assert/strict";
import test from "node:test";
import { CommunityRequestError, post } from "../src/live/api.ts";
import { MediaHttpError, mediaErrorText } from "../src/media/client.ts";
import { readableError, ShownError } from "../src/ui/readable-error.ts";

const fallback = "Couldn’t load this.";

test("a page shows the words of an error we wrote", () => {
  assert.equal(readableError(new ShownError("Choose a different part of the song."), fallback), "Choose a different part of the song.");
  assert.equal(readableError(new CommunityRequestError("Sign in to continue.", 401), fallback), "Sign in to continue.");
  assert.equal(readableError(new MediaHttpError(413, "media_too_large"), fallback), mediaErrorText("media_too_large"));
});

test("anything we did not write gets the caller's sentence", () => {
  // What a wallet library, the browser or a plain throw would say.
  for (const failure of [
    new Error("User rejected the request. Version: example-wallet@2.0.0"),
    Object.assign(new Error("Internal JSON-RPC error."), { code: -32603 }),
    new TypeError("Failed to fetch"),
    new DOMException("Permission denied", "NotAllowedError"),
    new ShownError("  "),
    "session_required",
    { message: "Not an error" },
    undefined,
  ]) assert.equal(readableError(failure, fallback), fallback);
});

test("an offer that is too long is refused with the longest time allowed", async (t) => {
  const said = async (longestWindowMs: number) => {
    t.mock.method(globalThis, "fetch", async () =>
      Response.json({ error: "reward_window_too_long", longestWindowMs }, { status: 400 }));
    return post("/api/operator/rewards/offers", {}).then(() => "", (error: unknown) => readableError(error, fallback));
  };
  // 52 days and 2 hours: the words may only round down.
  assert.equal(await said(1250 * 3_600_000), "Entries can stay open for at most 52 days. Choose an earlier closing time.");
  assert.equal(await said(13 * 3_600_000), "Entries can stay open for at most 13 hours. Choose an earlier closing time.");
});
