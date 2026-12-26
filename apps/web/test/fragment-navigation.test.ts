// UNRUN. Pure routing-domain controls; actual chrome/song/profile clicks are
// additionally asserted in the original browser journeys.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fragmentNavigationHref } from "../src/shell/routing.ts";
test("same-document owned fragment navigation preserves context and target precedence", () => {
  const current = new URL(
    "https://community.example/?campaign=a&tag=one&tag=two&language=en",
  );
  const next = new URL(
    fragmentNavigationHref("/?language=fr#/settings", current),
  );
  assert.equal(next.hash, "#/settings");
  assert.deepEqual(next.searchParams.getAll("tag"), ["one", "two"]);
  assert.equal(next.searchParams.get("campaign"), "a");
  assert.equal(next.searchParams.get("language"), "fr");
  for (const destination of [
    "/#/account",
    "/#/community",
    "/#/songs",
    "/#song-post",
    "/#profile-author",
  ]) {
    const result = new URL(fragmentNavigationHref(destination, current));
    assert.equal(result.pathname, current.pathname);
    assert.equal(result.searchParams.get("campaign"), "a");
    assert.equal(result.searchParams.get("language"), "en");
  }
});
test("external, full-document, other-path and non-route anchors retain their semantics", () => {
  const current = new URL("https://community.example/?campaign=a");
  for (const href of [
    "https://other.example/#/settings",
    "//other.example/#/account",
    "/wallet",
    "/?language=fr",
    "/terms#section",
    "#app-content",
    "/other#/settings",
  ])
    assert.equal(fragmentNavigationHref(href, current), href);
  assert.equal(fragmentNavigationHref("/#/settings"), "/#/settings");
  assert.equal(
    fragmentNavigationHref("/?campaign=explicit&tag=x&tag=y#/account", current),
    "https://community.example/?campaign=explicit&tag=x&tag=y#/account",
  );
});

test("query-free fragment controls preserve opaque query bytes and duplicate order", () => {
  const current = new URL(
    "https://community.example/?tag=one&campaign=a&tag=two&space=a%20b",
  );
  const next = new URL(fragmentNavigationHref("/#/account", current));
  assert.equal(next.search, current.search);
  assert.equal(next.hash, "#/account");
  assert.equal(next.origin, current.origin);
  assert.equal(next.pathname, current.pathname);
  const explicit = new URL(
    fragmentNavigationHref("/?campaign=chosen%20value#/settings", current),
  );
  assert.equal(
    explicit.search,
    "?campaign=chosen%20value&tag=one&tag=two&space=a%20b",
  );
});

test("the wallet and community keep the listener comparison across page loads", () => {
  const id = "0x" + "1".repeat(64);
  const query = `listenerCommunity=${id}&listenerOrigin=https%3A%2F%2Fcommunity.example`;
  const current = new URL(`https://community.example/?extra=discard&${query}#/`);
  const wallet = new URL(fragmentNavigationHref("/wallet", current));
  assert.equal(wallet.href, `https://community.example/wallet?${query}`);
  assert.equal(fragmentNavigationHref("/#/community", wallet), `https://community.example/?${query}#/community`);
  wallet.searchParams.set("claim", "credit_0001");
  assert.equal(fragmentNavigationHref("/wallet", wallet), `https://community.example/wallet?${query}`);
  const scan = new URL(fragmentNavigationHref("/verify/very?purpose=reward_claim", wallet));
  assert.equal(scan.search, `?purpose=reward_claim&${query}`);
  assert.equal(fragmentNavigationHref("/wallet", scan), `https://community.example/wallet?${query}`);
  assert.equal(fragmentNavigationHref("/terms", current), "/terms");
  assert.equal(fragmentNavigationHref("https://other.example/wallet", current), "https://other.example/wallet");
  current.searchParams.append("listenerCommunity", id);
  const invalid = new URL(fragmentNavigationHref("/wallet", current));
  assert.equal(invalid.search, "?listenerCommunity=");
  assert.equal(fragmentNavigationHref("/wallet", invalid), invalid.href);
  assert.equal(fragmentNavigationHref("/wallet", new URL("https://community.example/wallet?claim=credit_0001")), "/wallet");
});
