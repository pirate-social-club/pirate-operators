// The composer scope builds a runtime for whoever is signed in. Ways this fails:
//  1. The account is gone at the moment of building, because the profile has
//     started reading again, and the throw stops the whole page.
//  2. The same account is back before anything saw it gone, and no runtime is
//     ever built for it.
//  3. The scope looks for the account from a bare effect callback, which still
//     sees it, and then builds under its owner, which already does not.
import { createEffect, createMemo, createRoot, createSignal, flush } from "solid-js";
import { expect, test } from "vitest";
import { createCommunityComposerScope } from "../src/media/community-composer-scope.ts";
import { shellFixture } from "./media-community-shell-fixture.ts";

test("an account that is gone while the runtime is built, and back at once, still gets its runtime", () => {
  const { context } = shellFixture();
  const [signedIn, setSignedIn] = createSignal(false);
  const [profile, setProfile] = createSignal(0);
  // The profile starts reading again in the same flush that offers the account:
  // after the scope has seen the account and before it builds.
  let reading = false;
  let dispose!: () => void;
  const scope = createRoot((end) => {
    dispose = end;
    createEffect(signedIn, (yes) => { if (yes) reading = true; });
    return createCommunityComposerScope({
      current: () => {
        profile();
        return signedIn() && !reading ? context : null;
      },
      refreshFeed: async () => {},
      platform: () => { throw new Error("Saved songs are no part of this test."); },
    });
  });
  flush();
  setSignedIn(true);
  flush();
  expect(reading).toBe(true);
  expect(scope.runtime()).toBeNull();
  // The profile answers with the same account, which nothing saw go away.
  reading = false;
  setProfile(1);
  flush();
  expect(scope.runtime()).not.toBeNull();
  dispose();
});

test("an account that goes in the flush that offers it is built for once it is back", () => {
  const { context } = shellFixture();
  const [signedIn, setSignedIn] = createSignal(false);
  // Written by an effect that runs before the scope's, so the write is still on
  // its way when the scope builds.
  const [reading, setReading] = createSignal(false);
  let dispose!: () => void;
  const scope = createRoot((end) => {
    dispose = end;
    createEffect(signedIn, (yes) => { if (yes) setReading(true); });
    // The application builds the scope while it renders, under a computed.
    return createMemo(() => createCommunityComposerScope({
      current: () => (signedIn() && !reading() ? context : null),
      refreshFeed: async () => {},
      platform: () => { throw new Error("Saved songs are no part of this test."); },
    }));
  });
  flush();
  expect(scope().runtime()).toBeNull();
  setSignedIn(true);
  flush();
  expect(reading()).toBe(true);
  expect(scope().runtime()).toBeNull();
  setReading(false);
  flush();
  expect(scope().runtime()).not.toBeNull();
  dispose();
});
