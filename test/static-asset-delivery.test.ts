import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { renderPublicIngress } from "../deploy/linux/public-ingress.ts";
import {
  applyStaticAssetHeaders,
  communityFetch,
  type CommunityEnv,
} from "../services/community-application.ts";
import { firstSong } from "../services/first-song-profile.ts";

const assetsWorker = (
  (await import(
    new URL("../deploy/linux/assets.worker.mjs", import.meta.url).href
  )) as {
    default: {
      fetch(
        request: Request,
        env: { ASSET_INDEX_JSON: string; FILES: { fetch(req: Request): Promise<Response> } },
      ): Promise<Response>;
    };
  }
).default;

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

function makeAssetEnv(
  files: Record<string, { body: string; contentType: string; failStatus?: number }>,
) {
  const inventory: Record<string, { sha256: string; contentType: string }> = {};
  for (const [name, entry] of Object.entries(files)) {
    inventory[name] = {
      sha256: sha256(entry.body),
      contentType: entry.contentType,
    };
  }
  return {
    ASSET_INDEX_JSON: JSON.stringify(inventory),
    FILES: {
      async fetch(request: Request) {
        const name = new URL(request.url).pathname.slice(1);
        const entry = files[name];
        if (!entry) return new Response(null, { status: 404 });
        if (entry.failStatus) return new Response(null, { status: entry.failStatus });
        return new Response(request.method === "HEAD" ? null : entry.body, {
          status: 200,
          headers: { "content-length": String(Buffer.byteLength(entry.body)) },
        });
      },
    },
  };
}

const SECURITY_HEADERS = new Headers({
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin",
  "x-frame-options": "DENY",
  "permissions-policy":
    'publickey-credentials-create=(self "https://account.megaeth.com")',
  "content-security-policy": "default-src 'self'; script-src 'self'",
});

test("assets.worker.mjs caches only direct 200 inventoried non-HTML hashed assets", async () => {
  const env = makeAssetEnv({
    "index.html": { body: "<!doctype html><html></html>", contentType: "text/html; charset=utf-8" },
    "app/assets/index-E28Rs3-f.js": { body: "console.log(1);", contentType: "text/javascript; charset=utf-8" },
    "app/assets/index-TFbdwXHv.css": { body: "body{}", contentType: "text/css; charset=utf-8" },
    "app/assets/InterVariable-core-12345678.woff2": { body: "wOF2", contentType: "font/woff2" },
    "app/assets/plain.js": { body: "console.log(2);", contentType: "text/javascript; charset=utf-8" },
    "app/assets/page-12345678.html": { body: "<h1>html</h1>", contentType: "text/html; charset=utf-8" },
    "app/assets/broken-12345678.js": { body: "x", contentType: "text/javascript; charset=utf-8", failStatus: 500 },
    "app/assets/badmime-12345678.bin": { body: "x", contentType: "application/x-executable" },
  });

  // Direct inventoried hashed JS (GET and HEAD) -> immutable
  for (const method of ["GET", "HEAD"] as const) {
    const res = await assetsWorker.fetch(
      new Request("https://community.example/app/assets/index-E28Rs3-f.js", { method }),
      env,
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "public, max-age=31536000, immutable");
    assert.equal(res.headers.get("content-type"), "text/javascript; charset=utf-8");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.ok(res.headers.get("etag"));
  }

  // Direct inventoried hashed CSS and WOFF2 -> immutable
  const css = await assetsWorker.fetch(
    new Request("https://community.example/app/assets/index-TFbdwXHv.css"),
    env,
  );
  assert.equal(css.status, 200);
  assert.equal(css.headers.get("cache-control"), "public, max-age=31536000, immutable");

  const font = await assetsWorker.fetch(
    new Request("https://community.example/app/assets/InterVariable-core-12345678.woff2"),
    env,
  );
  assert.equal(font.status, 200);
  assert.equal(font.headers.get("content-type"), "font/woff2");
  assert.equal(font.headers.get("cache-control"), "public, max-age=31536000, immutable");

  // Root HTML, index.html, and SPA fallback -> no-store
  for (const path of ["/", "/index.html", "/some/client/route"]) {
    const html = await assetsWorker.fetch(
      new Request("https://community.example" + path, {
        headers: { accept: "text/html" },
      }),
      env,
    );
    assert.equal(html.status, 200);
    assert.equal(html.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(html.headers.get("cache-control"), "no-store");
  }

  // Missing hashed asset: 404 no-store for non-HTML, SPA fallback no-store for HTML
  const missingJs = await assetsWorker.fetch(
    new Request("https://community.example/app/assets/missing-12345678.js", {
      headers: { accept: "*/*" },
    }),
    env,
  );
  assert.equal(missingJs.status, 404);
  assert.equal(missingJs.headers.get("cache-control"), "no-store");

  // Stale font hash from an older open tab after an update -> plain 404 no-store
  const missingFont = await assetsWorker.fetch(
    new Request("https://community.example/app/assets/InterVariable-core-old12345.woff2", {
      headers: { accept: "*/*" },
    }),
    env,
  );
  assert.equal(missingFont.status, 404);
  assert.equal(missingFont.headers.get("cache-control"), "no-store");
  assert.equal(await missingFont.text(), "");

  const missingHtml = await assetsWorker.fetch(
    new Request("https://community.example/app/assets/missing-12345678.js", {
      headers: { accept: "text/html" },
    }),
    env,
  );
  assert.equal(missingHtml.status, 200);
  assert.equal(missingHtml.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(missingHtml.headers.get("cache-control"), "no-store");

  // Unhashed asset and HTML under /app/assets/ -> no-store
  const unhashed = await assetsWorker.fetch(
    new Request("https://community.example/app/assets/plain.js"),
    env,
  );
  assert.equal(unhashed.status, 200);
  assert.equal(unhashed.headers.get("cache-control"), "no-store");

  const htmlUnderAssets = await assetsWorker.fetch(
    new Request("https://community.example/app/assets/page-12345678.html"),
    env,
  );
  assert.equal(htmlUnderAssets.status, 200);
  assert.equal(htmlUnderAssets.headers.get("cache-control"), "no-store");

  // Upstream failure, unapproved MIME, and disallowed method -> error + no-store
  const broken = await assetsWorker.fetch(
    new Request("https://community.example/app/assets/broken-12345678.js"),
    env,
  );
  assert.equal(broken.status, 503);
  assert.equal(broken.headers.get("cache-control"), "no-store");

  const badMime = await assetsWorker.fetch(
    new Request("https://community.example/app/assets/badmime-12345678.bin"),
    env,
  );
  assert.equal(badMime.status, 503);
  assert.equal(badMime.headers.get("cache-control"), "no-store");

  const methodNotAllowed = await assetsWorker.fetch(
    new Request("https://community.example/app/assets/index-E28Rs3-f.js", { method: "POST" }),
    env,
  );
  assert.equal(methodNotAllowed.status, 405);
  assert.equal(methodNotAllowed.headers.get("cache-control"), "no-store");
});

test("applyStaticAssetHeaders preserves security headers and restricts immutable cache strictly", () => {
  const hashedPath = "/app/assets/index-E28Rs3-f.js";
  const good = applyStaticAssetHeaders(
    new Response("console.log(1);", {
      status: 200,
      headers: {
        "content-type": "text/javascript; charset=utf-8",
        "cache-control": "public, max-age=31536000, immutable",
        etag: '"abc"',
      },
    }),
    hashedPath,
    SECURITY_HEADERS,
  );
  assert.equal(good.status, 200);
  assert.equal(good.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal(good.headers.get("content-security-policy"), "default-src 'self'; script-src 'self'");
  assert.equal(good.headers.get("x-content-type-options"), "nosniff");
  assert.equal(good.headers.get("referrer-policy"), "strict-origin");
  assert.equal(good.headers.get("x-frame-options"), "DENY");

  // Non-200 status, HTML content-type, unhashed path, or non-immutable upstream -> forced no-store
  const cases: Array<[string, Response, string]> = [
    [
      "404 error",
      new Response(null, {
        status: 404,
        headers: { "cache-control": "public, max-age=31536000, immutable" },
      }),
      hashedPath,
    ],
    [
      "503 error",
      new Response(null, {
        status: 503,
        headers: { "cache-control": "public, max-age=31536000, immutable" },
      }),
      hashedPath,
    ],
    [
      "HTML under hashed path",
      new Response("<html></html>", {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "public, max-age=31536000, immutable",
        },
      }),
      hashedPath,
    ],
    [
      "unhashed asset path",
      new Response("console.log(1);", {
        status: 200,
        headers: {
          "content-type": "text/javascript; charset=utf-8",
          "cache-control": "public, max-age=31536000, immutable",
        },
      }),
      "/app/assets/plain.js",
    ],
    [
      "upstream without immutable header",
      new Response("console.log(1);", {
        status: 200,
        headers: {
          "content-type": "text/javascript; charset=utf-8",
          "cache-control": "no-cache",
        },
      }),
      hashedPath,
    ],
    [
      "root HTML",
      new Response("<html></html>", {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
        },
      }),
      "/",
    ],
  ];
  for (const [label, upstream, path] of cases) {
    const out = applyStaticAssetHeaders(upstream, path, SECURITY_HEADERS);
    assert.equal(
      out.headers.get("cache-control"),
      "no-store",
      `${label} must stay no-store`,
    );
    assert.equal(
      out.headers.get("content-security-policy"),
      "default-src 'self'; script-src 'self'",
      `${label} must retain CSP`,
    );
  }
});

test("renderPublicIngress enables compression while excluding audio and Range requests", () => {
  const rendered = renderPublicIngress({
    schema: "pirate.linux-public-ingress/1",
    origin: "https://community.example",
    upstream: "https://127.0.0.1:43443",
    upstreamServerName: "upstream.example",
    upstreamCaFile: "/config/root.pem",
    upstreamCaSha256: "0".repeat(64),
    executable: "/tools/caddy",
    executableSha256: "1".repeat(64),
    configurationFile: "/config/Caddyfile",
    dataDirectory: "/state/caddy",
    httpPort: 80,
    httpsPort: 443,
    tls: { kind: "local-fixture-ca" },
  });
  assert.match(rendered, /@compressible \{[\s\S]*not path \/api\/public\/posts\/\*\/audio[\s\S]*not header Range \*[\s\S]*\}/);
  assert.match(rendered, /encode @compressible zstd gzip/);
});

function assetDelivery() {
  const assetEnv = makeAssetEnv({
    "index.html": { body: "<!doctype html><html></html>", contentType: "text/html; charset=utf-8" },
    "app/assets/index-E28Rs3-f.js": { body: "console.log(1);", contentType: "text/javascript; charset=utf-8" },
    "app/assets/plain.js": { body: "console.log(2);", contentType: "text/javascript; charset=utf-8" },
  });
  const env = {
    ASSETS: {
      fetch: (input: RequestInfo | URL, init?: RequestInit) =>
        assetsWorker.fetch(
          input instanceof Request ? input : new Request(input, init),
          assetEnv,
        ),
    },
    COMMUNITY_NAME: "Harbor Sound",
    PLAN_ID: firstSong.planId,
    APPLICATION_PROFILE_HASH: "0x" + "a".repeat(64),
    COMMUNITY_PUBLISHER_PRIVATE_KEY: "0x" + "1".repeat(64),
  } as unknown as CommunityEnv;
  const ports = {
    configuration: async () => {
      throw new Error("static assets should not require chain config");
    },
    verifyLogin: async () => {
      throw new Error("unused");
    },
    creatorHealth: async () => false,
  };

  return { env, ports };
}

test("Live documents allow only the public playback origin for paid and fixed storage", async () => {
  const { env, ports } = assetDelivery();
  const gateway = "https://playback.example:8443";
  const writer = {
    LIVE_HOST_WALLET: "0x" + "1".repeat(40),
    LIVE_SWARM_NODE_URL: "https://writer.example",
    LIVE_SWARM_NODE_AUTH_TOKEN: "fixture-token",
    LIVE_SWARM_FEED_PRIVATE_KEY: "2".repeat(64),
    LIVE_SWARM_GATEWAY_URL: gateway + "/media/",
  };
  const paid = {
    ...writer,
    LIVE_PAID_OWNER: "0x" + "3".repeat(40),
    LIVE_PAID_RPC_A: "https://rpc-a.example",
    LIVE_PAID_RPC_B: "https://rpc-b.example",
  };
  const fixed = { ...writer, LIVE_SWARM_POSTAGE_BATCH_ID: "4".repeat(64) };
  async function policy(live: Partial<CommunityEnv>) {
    const page = await communityFetch(
      new Request(firstSong.origin + "/", { headers: { accept: "text/html" } }),
      { ...env, ...live },
      ports,
    );
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type") ?? "", /^text\/html/);
    const csp = page.headers.get("content-security-policy");
    assert.ok(csp);
    return csp.split(";").map((directive) => directive.trim().split(/\s+/));
  }
  const off = await policy({});
  assert.ok(off.every((directive) => !directive.includes(gateway)));
  for (const live of [paid, fixed]) {
    const enabled = await policy(live);
    assert.deepEqual(
      enabled.filter((d) => d.includes(gateway)).map(([name]) => name).sort(),
      ["connect-src", "media-src"],
    );
    assert.deepEqual(enabled.map((d) => d.filter((value) => value !== gateway)), off);
  }
  for (const invalid of [
    { ...fixed, ...paid },
    { ...paid, LIVE_PAID_OWNER: writer.LIVE_HOST_WALLET },
    { ...paid, LIVE_SWARM_GATEWAY_URL: "https://token@playback.example:8443" },
    { ...paid, LIVE_SWARM_NODE_AUTH_TOKEN: "invalid token" },
  ]) {
    assert.deepEqual(await policy(invalid), off);
  }
});

test("communityFetch wired to assets.worker.mjs serves immutable hashed assets and no-store HTML/fallbacks/404s with CSP", async () => {
  const { env, ports } = assetDelivery();
  const hashed = await communityFetch(
    new Request(firstSong.origin + "/app/assets/index-E28Rs3-f.js"),
    env,
    ports,
  );
  assert.equal(hashed.status, 200);
  assert.equal(hashed.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.ok(hashed.headers.get("content-security-policy")?.includes("default-src 'self'"));
  assert.equal(hashed.headers.get("x-content-type-options"), "nosniff");

  const rootHtml = await communityFetch(
    new Request(firstSong.origin + "/", { headers: { accept: "text/html" } }),
    env,
    ports,
  );
  assert.equal(rootHtml.status, 200);
  assert.equal(rootHtml.headers.get("cache-control"), "no-store");
  assert.ok(rootHtml.headers.get("content-security-policy")?.includes("default-src 'self'"));

  const fallbackHtml = await communityFetch(
    new Request(firstSong.origin + "/songs/123", { headers: { accept: "text/html" } }),
    env,
    ports,
  );
  assert.equal(fallbackHtml.status, 200);
  assert.equal(fallbackHtml.headers.get("cache-control"), "no-store");

  const missing = await communityFetch(
    new Request(firstSong.origin + "/app/assets/missing-12345678.js", {
      headers: { accept: "*/*" },
    }),
    env,
    ports,
  );
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get("cache-control"), "no-store");

  const unhashed = await communityFetch(
    new Request(firstSong.origin + "/app/assets/plain.js"),
    env,
    ports,
  );
  assert.equal(unhashed.status, 200);
  assert.equal(unhashed.headers.get("cache-control"), "no-store");
});
