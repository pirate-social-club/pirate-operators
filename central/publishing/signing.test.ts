import assert from "node:assert/strict";
import test from "node:test";
import { sha256 } from "viem";
import { hashText } from "../../packages/community/common.ts";
import {
  OPERATOR_SIGNING_CONTENT_SECURITY_POLICY,
  SUPPORTED_SIGNING_PURPOSES,
  verifyOperatorSigningHelperPreflight,
} from "../../packages/community-setup/operator-signing-preflight.ts";
import { operatorSigningClosureSha256, type OperatorSigningClosure } from "../../services/managed-publishing-worker.ts";
import { createSigningPage } from "./signing.ts";

test("the Wizard signing closure serves only pinned assets and receives no backend authority", async (t) => {
  const origin = "https://signing.example";
  const backend = "https://publishing.example";
  const html = new TextEncoder().encode("<!doctype html><html><body><script type=\"module\" src=\"/assets/signing.js\"></script></body></html>");
  const js = new TextEncoder().encode("export const ready = true;");
  const profile: OperatorSigningClosure = {
    schema: "pirate.operator-signing-closure/1",
    origin,
    contentSecurityPolicy: OPERATOR_SIGNING_CONTENT_SECURITY_POLICY,
    supportedPurposes: [...SUPPORTED_SIGNING_PURPOSES],
    files: [
      { path: "/operator-signing", sha256: sha256(html), contentType: "text/html" },
      { path: "/assets/signing.js", sha256: sha256(js), contentType: "text/javascript" },
    ],
  };
  const pin = operatorSigningClosureSha256(profile);
  const files = new Map<string, Uint8Array>([
    ["/operator-signing", html],
    ["/assets/signing.js", js],
  ]);
  const assets = {
    async fetch(input: Request) {
      const url = new URL(input.url);
      assert.equal(url.origin, origin);
      assert.equal(url.search, "");
      assert.equal(input.headers.has("cookie") || input.headers.has("authorization"), false);
      const bytes = files.get(url.pathname);
      return bytes ? new Response(Uint8Array.from(bytes)) : new Response(null, { status: 404 });
    },
  } as Fetcher;

  assert.throws(() => createSigningPage(profile, pin, assets, origin));
  assert.throws(() => createSigningPage(profile, hashText("other build"), assets, backend));
  const page = createSigningPage(profile, pin, assets, backend);
  const check = await verifyOperatorSigningHelperPreflight({
    signingOrigin: origin,
    expectedClosureSha256: pin,
    fetch: (input, init) => page(new Request(input, init)),
  });
  t.diagnostic(JSON.stringify({ closure: check.closureSha256, purposes: check.supportedPurposes }));
  const path = "/operator-signing?openerOrigin=" + encodeURIComponent("http://localhost:8080");
  const response = await page(new Request(origin + path, { headers: { cookie: "omit", authorization: "omit" } }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-security-policy"), OPERATOR_SIGNING_CONTENT_SECURITY_POLICY);
  assert.equal((await page(new Request(backend + path))).status, 403);
  assert.equal((await page(new Request(origin + path + "&grant=other"))).status, 404);
  for (const endpoint of ["/health", "/v1/managed-publishing/attach", "/v1/owner-releases/pin"]) {
    assert.equal((await page(new Request(origin + endpoint, { method: "POST" }))).status, 503);
  }
  files.set("/operator-signing", new TextEncoder().encode("altered"));
  assert.equal((await page(new Request(origin + path))).status, 503);
});
