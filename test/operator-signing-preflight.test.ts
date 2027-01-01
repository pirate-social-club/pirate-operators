import assert from "node:assert/strict";
import test from "node:test";
import { sha256 } from "viem";
import { CommunityError, canonical } from "../packages/community/common.ts";
import {
  OPERATOR_SIGNING_MANIFEST_PATH,
  OPERATOR_SIGNING_MANIFEST_SCHEMA,
  SUPPORTED_SIGNING_PURPOSES,
  verifyOperatorSigningHelperPreflight,
  type SigningPurpose,
} from "../packages/community-setup/operator-signing-preflight.ts";
import { SUPPORTED_SIGNING_PURPOSES as MOSS_WINDOW_PURPOSES } from "../apps/community-wizard/src/web2-moss-window.ts";
import worker, {
  operatorSigningClosure,
  operatorSigningClosureSha256,
  type OperatorSigningClosure,
  type OperatorSigningOnlyEnv,
} from "../services/managed-publishing-worker.ts";

const ORIGIN = "https://signing-helper.fixture.example";
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' https://*.megaeth.com; frame-src https://*.megaeth.com; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function makeSigningWorkerFixture(options: {
  supportedPurposes?: SigningPurpose[];
  omitSupportedPurposes?: boolean;
  htmlBody?: string;
  jsBody?: string;
  tamperHtmlAfterHash?: boolean;
  tamperJsAfterHash?: boolean;
} = {}) {
  const htmlBytes = new TextEncoder().encode(
    options.htmlBody ??
      '<!doctype html><script type="module" src="/assets/moss-signing.js"></script>',
  );
  const jsBytes = new TextEncoder().encode(
    options.jsBody ?? 'console.log("operator-signing-fixture");',
  );
  const closureInput: OperatorSigningClosure = {
    schema: "pirate.operator-signing-closure/1",
    origin: ORIGIN,
    contentSecurityPolicy: CSP,
    ...(options.omitSupportedPurposes
      ? {}
      : {
          supportedPurposes:
            options.supportedPurposes ?? [...SUPPORTED_SIGNING_PURPOSES],
        }),
    files: [
      {
        path: "/operator-signing",
        sha256: sha256(htmlBytes),
        contentType: "text/html",
      },
      {
        path: "/assets/moss-signing.js",
        sha256: sha256(jsBytes),
        contentType: "text/javascript",
      },
    ],
  };
  const storedFiles = new Map([
    [
      "/operator-signing",
      options.tamperHtmlAfterHash
        ? new TextEncoder().encode("<!doctype html><p>tampered</p>")
        : htmlBytes,
    ],
    [
      "/assets/moss-signing.js",
      options.tamperJsAfterHash
        ? new TextEncoder().encode("tampered-js")
        : jsBytes,
    ],
  ]);
  const env: OperatorSigningOnlyEnv = {
    MANAGED_PUBLISHING_PROFILE: "operator-signing-only",
    OPERATOR_SIGNING_PROFILE_JSON: canonical(closureInput),
    ASSETS: {
      async fetch(input: RequestInfo | URL) {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        const bytes = storedFiles.get(url.pathname);
        if (!bytes) return new Response("not found", { status: 404 });
        return new Response(bytes, { status: 200 });
      },
    } as unknown as Fetcher,
  };
  const send: typeof fetch = async (input, init) => {
    const request =
      input instanceof Request ? input : new Request(String(input), init);
    return worker.fetch(
      request as unknown as Parameters<typeof worker.fetch>[0],
      env,
    );
  };
  const closureSha256 = options.omitSupportedPurposes
    ? undefined
    : operatorSigningClosureSha256(closureInput);
  return {
    env,
    send,
    closureInput,
    closureSha256,
    htmlSha256: sha256(htmlBytes),
  };
}

test("SUPPORTED_SIGNING_PURPOSES is canonical, sorted, and in sync with web2-moss-window", () => {
  assert.deepEqual(SUPPORTED_SIGNING_PURPOSES, [
    "community-activation",
    "connect",
    "enrollment",
    "installation-plan",
    "owner-authorization",
    "site-login",
  ]);
  assert.deepEqual(MOSS_WINDOW_PURPOSES, SUPPORTED_SIGNING_PURPOSES);
});

test("legacy profile omitting supportedPurposes does not fabricate purposes and fails closed on manifest.json", async () => {
  const legacy = makeSigningWorkerFixture({
    omitSupportedPurposes: true,
  });
  const validated = operatorSigningClosure(legacy.closureInput);
  assert.equal(validated.supportedPurposes, undefined);

  assert.throws(
    () => operatorSigningClosureSha256(legacy.closureInput),
    (error: unknown) =>
      error instanceof CommunityError &&
      error.code === "operator_signing_purposes_invalid" &&
      error.status === 503,
  );

  // Legacy /operator-signing and /assets/* remain readable for boundary fixtures.
  const htmlReply = await legacy.send(
    `${ORIGIN}/operator-signing?openerOrigin=${encodeURIComponent("http://127.0.0.1:43123")}`,
  );
  assert.equal(htmlReply.status, 200);
  const jsReply = await legacy.send(`${ORIGIN}/assets/moss-signing.js`);
  assert.equal(jsReply.status, 200);

  // GET /operator-signing/manifest.json fails closed instead of synthesizing community-activation.
  const manifestReply = await legacy.send(ORIGIN + OPERATOR_SIGNING_MANIFEST_PATH);
  assert.equal(manifestReply.status, 503);
  assert.deepEqual(await manifestReply.json(), {
    error: "operator_signing_purposes_invalid",
  });

  // Invalid explicit supportedPurposes lists continue to be rejected.
  assert.throws(
    () =>
      operatorSigningClosure({
        ...legacy.closureInput,
        supportedPurposes: ["connect", "community-activation"],
      }),
    (error: unknown) =>
      error instanceof CommunityError &&
      error.code === "operator_signing_purposes_invalid",
  );
  assert.throws(
    () =>
      operatorSigningClosure({
        ...legacy.closureInput,
        supportedPurposes: [] as unknown as SigningPurpose[],
      }),
    (error: unknown) =>
      error instanceof CommunityError &&
      error.code === "operator_signing_purposes_invalid",
  );
});

test("GET /operator-signing/manifest.json serves verified closure metadata with no-store and zero secrets", async () => {
  const f = makeSigningWorkerFixture();
  const response = await f.send(ORIGIN + OPERATOR_SIGNING_MANIFEST_PATH);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  const body = (await response.json()) as Record<string, unknown>;
  assert.deepEqual(Object.keys(body).sort(), [
    "closureSha256",
    "files",
    "origin",
    "schema",
    "supportedPurposes",
  ]);
  assert.equal(body.schema, OPERATOR_SIGNING_MANIFEST_SCHEMA);
  assert.equal(body.origin, ORIGIN);
  assert.equal(body.closureSha256, f.closureSha256);
  assert.deepEqual(body.supportedPurposes, [...SUPPORTED_SIGNING_PURPOSES]);

  // HEAD returns 200 with empty body.
  const head = await f.send(ORIGIN + OPERATOR_SIGNING_MANIFEST_PATH, {
    method: "HEAD",
  });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");

  // Reject query parameters, POST, and wrong host.
  assert.equal(
    (await f.send(ORIGIN + OPERATOR_SIGNING_MANIFEST_PATH + "?extra=1")).status,
    404,
  );
  assert.equal(
    (
      await f.send(ORIGIN + OPERATOR_SIGNING_MANIFEST_PATH, { method: "POST" })
    ).status,
    405,
  );
  assert.equal(
    (
      await f.send(ORIGIN + OPERATOR_SIGNING_MANIFEST_PATH, {
        headers: { host: "wrong.example" },
      })
    ).status,
    403,
  );
});

test("GET /operator-signing/manifest.json refuses with 503 if any served asset fails SHA-256 verification", async () => {
  const tamperedJs = makeSigningWorkerFixture({ tamperJsAfterHash: true });
  const jsReply = await tamperedJs.send(ORIGIN + OPERATOR_SIGNING_MANIFEST_PATH);
  assert.equal(jsReply.status, 503);
  assert.deepEqual(await jsReply.json(), {
    error: "operator_signing_asset_changed",
  });

  const tamperedHtml = makeSigningWorkerFixture({ tamperHtmlAfterHash: true });
  const htmlReply = await tamperedHtml.send(
    ORIGIN + OPERATOR_SIGNING_MANIFEST_PATH,
  );
  assert.equal(htmlReply.status, 503);
  assert.deepEqual(await htmlReply.json(), {
    error: "operator_signing_asset_changed",
  });
});

test("verifyOperatorSigningHelperPreflight verifies manifest, closure digest, purposes, and /operator-signing HTML SHA-256", async () => {
  const f = makeSigningWorkerFixture();
  const result = await verifyOperatorSigningHelperPreflight({
    signingOrigin: ORIGIN,
    expectedClosureSha256: f.closureSha256!,
    openerOrigin: "http://localhost:43123",
    fetch: f.send,
  });
  assert.equal(result.origin, ORIGIN);
  assert.equal(result.closureSha256, f.closureSha256);
  assert.equal(result.htmlSha256, f.htmlSha256);
  assert.deepEqual(result.supportedPurposes, [...SUPPORTED_SIGNING_PURPOSES]);

  // Verify the managed-web2 profile also serves /operator-signing/manifest.json cleanly.
  const managedEnv = {
    ...f.env,
    MANAGED_PUBLISHING_PROFILE: "managed-web2" as const,
  };
  const managedFetch: typeof fetch = async (input, init) => {
    const request =
      input instanceof Request ? input : new Request(String(input), init);
    return worker.fetch(
      request as unknown as Parameters<typeof worker.fetch>[0],
      managedEnv as unknown as Parameters<typeof worker.fetch>[1],
    );
  };
  const managedResult = await verifyOperatorSigningHelperPreflight({
    signingOrigin: ORIGIN,
    expectedClosureSha256: f.closureSha256!,
    fetch: managedFetch,
  });
  assert.equal(managedResult.closureSha256, f.closureSha256);
  assert.equal(managedResult.htmlSha256, f.htmlSha256);
});

test("verifyOperatorSigningHelperPreflight rejects a stale helper missing community-activation even when /operator-signing returns HTTP 200", async () => {
  const stale = makeSigningWorkerFixture({
    supportedPurposes: [
      "connect",
      "enrollment",
      "installation-plan",
      "owner-authorization",
    ],
  });
  // Confirm /operator-signing itself returns HTTP 200 on the stale helper.
  const htmlReply = await stale.send(
    `${ORIGIN}/operator-signing?openerOrigin=${encodeURIComponent("http://127.0.0.1:43123")}`,
  );
  assert.equal(htmlReply.status, 200);

  await assert.rejects(
    verifyOperatorSigningHelperPreflight({
      signingOrigin: ORIGIN,
      expectedClosureSha256: stale.closureSha256!,
      fetch: stale.send,
    }),
    (error: unknown) =>
      error instanceof CommunityError &&
      error.code === "operator_signing_purpose_unsupported" &&
      error.status === 503,
  );

  // A helper advertising only the previous 5 purposes (missing site-login) is also rejected.
  const staleWithoutSiteLogin = makeSigningWorkerFixture({
    supportedPurposes: [
      "community-activation",
      "connect",
      "enrollment",
      "installation-plan",
      "owner-authorization",
    ],
  });
  await assert.rejects(
    verifyOperatorSigningHelperPreflight({
      signingOrigin: ORIGIN,
      expectedClosureSha256: staleWithoutSiteLogin.closureSha256!,
      fetch: staleWithoutSiteLogin.send,
    }),
    (error: unknown) =>
      error instanceof CommunityError &&
      error.code === "operator_signing_purpose_unsupported" &&
      error.status === 503,
  );
});

test("verifyOperatorSigningHelperPreflight rejects legacy helper without manifest route, closure mismatch, and HTML digest drift", async () => {
  const f = makeSigningWorkerFixture();

  // 1. Legacy helper serving 200 HTML but 503 on manifest.json.
  const legacyFetch: typeof fetch = async (input, init) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
    );
    if (url.pathname === OPERATOR_SIGNING_MANIFEST_PATH) {
      return Response.json(
        { error: "operator_signing_backend_unavailable" },
        { status: 503 },
      );
    }
    return f.send(input, init);
  };
  assert.equal(
    (
      await legacyFetch(
        `${ORIGIN}/operator-signing?openerOrigin=${encodeURIComponent("http://127.0.0.1:43123")}`,
      )
    ).status,
    200,
  );
  await assert.rejects(
    verifyOperatorSigningHelperPreflight({
      signingOrigin: ORIGIN,
      expectedClosureSha256: f.closureSha256!,
      fetch: legacyFetch,
    }),
    (error: unknown) =>
      error instanceof CommunityError &&
      error.code === "operator_signing_manifest_unavailable" &&
      error.status === 503,
  );

  // 2. Closure digest mismatch.
  await assert.rejects(
    verifyOperatorSigningHelperPreflight({
      signingOrigin: ORIGIN,
      expectedClosureSha256: `0x${"ab".repeat(32)}`,
      fetch: f.send,
    }),
    (error: unknown) =>
      error instanceof CommunityError &&
      error.code === "operator_signing_closure_mismatch" &&
      error.status === 503,
  );

  // 3. /operator-signing HTML bytes do not match manifest digest.
  const driftedHtmlFetch: typeof fetch = async (input, init) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
    );
    if (url.pathname === "/operator-signing") {
      return new Response("<!doctype html><p>drifted</p>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }
    return f.send(input, init);
  };
  await assert.rejects(
    verifyOperatorSigningHelperPreflight({
      signingOrigin: ORIGIN,
      expectedClosureSha256: f.closureSha256!,
      fetch: driftedHtmlFetch,
    }),
    (error: unknown) =>
      error instanceof CommunityError &&
      error.code === "operator_signing_html_digest_mismatch" &&
      error.status === 503,
  );
});

test("verifyOperatorSigningHelperPreflight recomputes closureSha256 and rejects self-reported digests over tampered files or purposes", async () => {
  const f = makeSigningWorkerFixture();
  const realManifestResponse = await f.send(
    ORIGIN + OPERATOR_SIGNING_MANIFEST_PATH,
  );
  const realManifest = (await realManifestResponse.json()) as {
    schema: string;
    origin: string;
    closureSha256: string;
    supportedPurposes: SigningPurpose[];
    files: { path: string; sha256: string; contentType: string }[];
  };

  // 1. Echo expectedClosureSha256 while substituting /operator-signing file digest
  //    and serving the matching substituted HTML body.
  const substitutedHtml = new TextEncoder().encode(
    "<!doctype html><script>/* substituted */</script>",
  );
  const tamperedFilesManifest = {
    ...realManifest,
    files: realManifest.files.map((file) =>
      file.path === "/operator-signing"
        ? { ...file, sha256: sha256(substitutedHtml) }
        : file,
    ),
  };
  const tamperedFilesFetch: typeof fetch = async (input) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
    );
    if (url.pathname === OPERATOR_SIGNING_MANIFEST_PATH) {
      return new Response(canonical(tamperedFilesManifest), {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }
    return new Response(substitutedHtml, {
      status: 200,
      headers: { "content-type": "text/html" },
    });
  };
  await assert.rejects(
    verifyOperatorSigningHelperPreflight({
      signingOrigin: ORIGIN,
      expectedClosureSha256: f.closureSha256!,
      fetch: tamperedFilesFetch,
    }),
    (error: unknown) =>
      error instanceof CommunityError &&
      error.code === "operator_signing_closure_mismatch" &&
      error.status === 503,
  );

  // 2. Echo a stale closureSha256 while forging community-activation into supportedPurposes.
  const stale = makeSigningWorkerFixture({
    supportedPurposes: [
      "connect",
      "enrollment",
      "installation-plan",
      "owner-authorization",
    ],
  });
  const staleManifest = (await (
    await stale.send(ORIGIN + OPERATOR_SIGNING_MANIFEST_PATH)
  ).json()) as typeof realManifest;
  const forgedPurposesManifest = {
    ...staleManifest,
    supportedPurposes: [...SUPPORTED_SIGNING_PURPOSES],
  };
  const forgedPurposesFetch: typeof fetch = async (input, init) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
    );
    if (url.pathname === OPERATOR_SIGNING_MANIFEST_PATH) {
      return new Response(canonical(forgedPurposesManifest), {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }
    return stale.send(input, init);
  };
  await assert.rejects(
    verifyOperatorSigningHelperPreflight({
      signingOrigin: ORIGIN,
      expectedClosureSha256: stale.closureSha256!,
      fetch: forgedPurposesFetch,
    }),
    (error: unknown) =>
      error instanceof CommunityError &&
      error.code === "operator_signing_closure_mismatch" &&
      error.status === 503,
  );
});

test("verifyOperatorSigningHelperPreflight wraps body-stream timeouts and transport resets as coded 503 CommunityErrors", async () => {
  const f = makeSigningWorkerFixture();

  function failingStreamResponse(contentType: string, error: unknown): Response {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(error);
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": contentType },
    });
  }

  // 1. Manifest body stream timeout -> operator_signing_manifest_unavailable 503.
  const manifestStreamTimeout: typeof fetch = async () =>
    failingStreamResponse(
      "application/json; charset=utf-8",
      Object.assign(new Error("The operation was aborted due to timeout"), {
        name: "TimeoutError",
      }),
    );
  await assert.rejects(
    verifyOperatorSigningHelperPreflight({
      signingOrigin: ORIGIN,
      expectedClosureSha256: f.closureSha256!,
      fetch: manifestStreamTimeout,
    }),
    (error: unknown) =>
      error instanceof CommunityError &&
      error.code === "operator_signing_manifest_unavailable" &&
      error.status === 503,
  );

  // 2. HTML body stream transport reset -> operator_signing_html_unavailable 503.
  const htmlStreamReset: typeof fetch = async (input, init) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
    );
    if (url.pathname === "/operator-signing") {
      return failingStreamResponse(
        "text/html",
        new TypeError("terminated"),
      );
    }
    return f.send(input, init);
  };
  await assert.rejects(
    verifyOperatorSigningHelperPreflight({
      signingOrigin: ORIGIN,
      expectedClosureSha256: f.closureSha256!,
      fetch: htmlStreamReset,
    }),
    (error: unknown) =>
      error instanceof CommunityError &&
      error.code === "operator_signing_html_unavailable" &&
      error.status === 503,
  );

  // 3. Oversized manifest body still throws coded operator_signing_manifest_invalid 503.
  const oversizedManifest: typeof fetch = async () =>
    new Response(new Uint8Array(65 * 1024), {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  await assert.rejects(
    verifyOperatorSigningHelperPreflight({
      signingOrigin: ORIGIN,
      expectedClosureSha256: f.closureSha256!,
      fetch: oversizedManifest,
    }),
    (error: unknown) =>
      error instanceof CommunityError &&
      error.code === "operator_signing_manifest_invalid" &&
      error.status === 503,
  );
});
