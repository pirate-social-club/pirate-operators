import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { build } from "esbuild";
import { Miniflare, type Request as LocalRequest, Response as LocalResponse } from "miniflare";
import { bytesToHex } from "viem";
import { buildManagedWeb2WorkerBundle } from "../../harness/managed-package.ts";
import { canonical, hashJson, hashText } from "../../packages/community/common.ts";
import type { CollectorSelection } from "../../packages/recognition/collector-channel.ts";
import { provisionManagedPublishingInputs, revokeManagedPublishingAdmission } from "../../packages/release/managed-publishing-admission.ts";
import { ownerSongRuntime } from "../../services/first-song-runtime.ts";
import { configuredPublishingAdmission } from "../../services/managed-publishing-admission.ts";
import { provisionSharedRecognitionInputs, readPinnedManagedCommunity } from "../../services/shared-recognition-configuration.ts";
import { applyCatalogObligations, communityRuntime } from "../community-runtime.ts";
import { applySqliteFileWithAlchemySplitter, runAlchemyD1Migrations } from "./alchemy-d1-migrations.ts";
import { managedServicesFixture } from "./managed-first-song-services.ts";
import { web2Controller } from "./web2-first-song-chain.ts";

export async function collectorBundle(t: TestContext) {
  const fixture = await managedServicesFixture();
  t.after(() => fixture.close());
  const { publishing, recognition, trust } = fixture.packageInputs();
  const { registration, chain } = fixture, { scope, grant } = registration;
  const { profile, binding } = recognition.body;
  const { provisionSigner } = await fixture.linuxInputs();
  const selection: CollectorSelection = {
    schema: "pirate.recognition-collector/1", communityId: scope.communityId, installationId: scope.installationId,
    configurationSha256: registration.configurationSha256, publisher: scope.publisher, siteOrigin: scope.origin,
    serviceOrigin: profile.origin, signer: profile.signer,
  };
  const selected = await build({
    stdin: { resolveDir: process.cwd(), contents: `
      import { recognitionWorker } from "./services/shared-recognition-worker.ts";
      export { Mailbox } from "./services/recognition-mailbox.ts";
      export default recognitionWorker(${canonical([provisionSigner(selection)])});
    ` },
    bundle: true, write: false, format: "esm", platform: "browser", target: "es2024",
    // Diagnose only the synthetic entry. The managed fixture still checks its pinned package.
    plugins: [{ name: "collector-open-diagnostic", setup(builder) {
      builder.onLoad({ filter: /collector-channel\.ts$/ }, async ({ path }) => {
        const source = await readFile(path, "utf8");
        const contents = source.replace("const request = new Request(", "let constructing = true; try { const request = new Request(")
          .replace("const response = await send(", "constructing = false; const response = await send(")
          .replace("return send(request);", `return send(request);
          } catch (error) {
            if (path === "/open") console.error("collector open failure", JSON.stringify({
              constructing, typeError: error instanceof TypeError,
              redirect: error instanceof Error && /redirect/i.test(error.message),
              mode: error instanceof Error && /error/i.test(error.message),
              manual: error instanceof Error && /manual/i.test(error.message),
            }));
            throw error;
          }`);
        return { contents, loader: "ts" };
      });
    } }],
    minify: true, legalComments: "none", external: ["node:*", "cloudflare:workers"],
  });
  const script = selected.outputFiles[0].text;
  const ordinary = await buildManagedWeb2WorkerBundle("services/shared-recognition-worker.ts");
  t.diagnostic(`Selected recognition bundle SHA-256 ${hashText(script)}`);

  // Only the disposable chain and its local configuration documents may leave workerd.
  const blocked: string[] = [];
  const gateway = new URL(chain.deployment.rpcUrl);
  async function outboundService(request: LocalRequest) {
    const url = new URL(request.url);
    if (url.origin !== gateway.origin || !(url.href === gateway.href && request.method === "POST" ||
        url.pathname.startsWith("/ipfs/") && request.method === "GET")) {
      blocked.push(request.method + " " + url.origin + url.pathname);
      return new LocalResponse(null, { status: 403 });
    }
    const result = await fetch(url, { method: request.method, headers: Object.fromEntries(request.headers),
      body: request.method === "POST" ? await request.arrayBuffer() : undefined, redirect: "error" });
    return new LocalResponse(await result.arrayBuffer(), { status: result.status, headers: Object.fromEntries(result.headers) });
  }

  // Same public test inputs as managedServicesFixture, only on its disposable chain.
  const bindings = {
    MANAGED_PUBLISHING_CONFIGURATION_JSON: canonical(publishing), RECOGNITION_CONFIGURATION_JSON: canonical(recognition),
    SERVICE_CONFIGURATION_TRUST_JSON: canonical(trust), RECOGNITION_SIGNER_PRIVATE_KEY: "0x" + "73".repeat(32),
    ACRCLOUD_HOST: binding.identifyHost, ACRCLOUD_ACCESS_KEY: "explicit-fixture-key",
    ACRCLOUD_ACCESS_SECRET: "fixture-only", ACRCLOUD_CATALOG_TOKEN: "fixture-only",
  };
  const common = {
    modules: true as const, compatibilityDate: "2026-08-06", compatibilityFlags: ["nodejs_compat"],
    d1Databases: { DB: "recognition-db", ADMISSION_DB: "managed-db" }, queueProducers: { JOBS: "recognition" },
    bindings, outboundService,
  };
  const root = await mkdtemp(join(tmpdir(), "recognition-collector-"));
  const runtime = new Miniflare({
    durableObjectsPersist: root,
    workers: [
      { ...common, name: "selected", script, durableObjects: {
        RECOGNITION_MAILBOX: { className: "Mailbox", useSQLite: true },
      } },
      { ...common, name: "unbound", script },
      { ...common, name: "ordinary", script: ordinary.outputFiles[0].text },
    ],
  });
  t.after(async () => {
    try { await runtime.dispose(); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  const db = await runtime.getD1Database("DB", "selected");
  const admission = await runtime.getD1Database("ADMISSION_DB", "selected");
  await runAlchemyD1Migrations(admission, "apps/managed-moderation/migrations");
  for (const name of ["managed-publishing-admission", "managed-publishing-admission-window-rotation"])
    await applySqliteFileWithAlchemySplitter(admission, `packages/release/schema/${name}.sql`);
  for (const name of ["schema", "operations-schema"])
    await applySqliteFileWithAlchemySplitter(db, `packages/recognition/${name}.sql`);
  await provisionManagedPublishingInputs(admission, publishing, trust);
  await provisionSharedRecognitionInputs(db, recognition, trust);

  const gate = configuredPublishingAdmission({ DB: admission,
    MANAGED_PUBLISHING_CONFIGURATION_JSON: bindings.MANAGED_PUBLISHING_CONFIGURATION_JSON,
    SERVICE_CONFIGURATION_TRUST_JSON: bindings.SERVICE_CONFIGURATION_TRUST_JSON,
  });
  async function admit(action: "prepare" | "attach", body: unknown) {
    const result = await gate.fetch(new Request(publishing.origin + "/v1/managed-publishing/" + action, {
      method: "POST", body: canonical(body), headers: { "content-type": "application/json",
        authorization: "Bearer " + fixture.credential, "x-pirate-installation": scope.hostInstallationId,
        "x-pirate-admission": registration.admissionReference },
    }));
    assert.equal(result.status, 200);
    return await result.json();
  }
  assert.deepEqual(await admit("prepare", { scope }), fixture.selection);

  const site = await communityRuntime();
  t.after(() => site.dispose());
  await applyCatalogObligations(site.db);
  const authorization = { schema: "pirate.owner-publishing-authorization/1", communityId: grant.communityId,
    ownerWallet: grant.ownerWallet, policy: grant.policy, validFrom: grant.validFrom, expiresAt: grant.expiresAt };
  const signature = await web2Controller.signMessage({ message: { raw: hashJson(authorization) } });
  const { catalog } = ownerSongRuntime({
    DB: site.db, MEDIA: site.media, COMMUNITY_PUBLISHER_PRIVATE_KEY: bytesToHex(fixture.publisherKey),
    OWNER_GRANT_JSON: canonical(grant), OWNER_AUTHORIZATION_JSON: canonical({ authorization, signature }),
    MANAGED_PROFILE_HASH: hashText("managed fixture profile"), RECOGNITION_PROFILE_JSON: canonical(profile),
    async CATALOG_ACCOUNT_FENCE() { throw Error("empty catalog has no accounts"); },
  }, chain.current(), () => readPinnedManagedCommunity(registration), undefined, chain.deployment);
  assert.ok(catalog);

  const send = (name: string) => async (request: Request) => {
    const init = { method: request.method, redirect: "manual" as const, headers: Object.fromEntries(request.headers),
      body: request.body ? await request.arrayBuffer() : undefined };
    const response = name === "selected"
      ? await runtime.dispatchFetch(request.url, { ...init, signal: request.signal })
      : await (await runtime.getWorker(name)).fetch(request.url, init);
    return new Response(response.status === 204 ? null : await response.arrayBuffer(), {
      status: response.status, headers: Object.fromEntries(response.headers),
    });
  };
  return {
    selected: send("selected"), ordinary: send("ordinary"), unbound: send("unbound"),
    selection, profile, catalog, blocked,
    attach: () => admit("attach", { selectionDigest: fixture.selection.selectionDigest }),
    revoke: () => revokeManagedPublishingAdmission(admission, registration.admissionReference),
  };
}
