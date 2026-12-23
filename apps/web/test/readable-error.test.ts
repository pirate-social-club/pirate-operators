import assert from "node:assert/strict";
import test from "node:test";
import { CommunityRequestError } from "../src/live/api.ts";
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
