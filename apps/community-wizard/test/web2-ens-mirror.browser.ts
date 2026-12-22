import { test, expect } from "@playwright/test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { base36 } from "multiformats/bases/base36";
import { CID } from "multiformats/cid";
import { identity } from "multiformats/hashes/identity";
import { sha256 } from "multiformats/hashes/sha2";
import { encodeFunctionResult, parseAbi, type Hex } from "viem";
import { filebaseIpnsCredential } from "../../../deploy/linux/filebase-ipns-credential.ts";
import { directoryInstanceId } from "../../../packages/community/shared-identity.ts";
import { encodeIpnsContenthash } from "../server/ens-contenthash.ts";
import { createWizardServer } from "../server/http.ts";
import {
  createOriginMirrorAdmissionVerifier,
  createWeb2EnsMirrorSetup,
  IPNS_PUBLISH_TTL_SECONDS,
  type CheckedListenerReceipt,
  type Web2EnsMirrorOutcome,
  type Web2EnsMirrorSelection,
  type Web2EnsMirrorView,
} from "../server/web2-ens-mirror.ts";
import type { Web2ActionView, Web2WizardView } from "../server/web2-setup.ts";

const COMMUNITY_KEY: Hex = `0x${"ab".repeat(32)}`;
const COMMUNITY_ID: Hex = directoryInstanceId(6343, COMMUNITY_KEY);
const INSTALLATION_ID: Hex = `0x${"ef".repeat(32)}`;
const CANONICAL_ORIGIN = "https://songs.example.com";
const SOURCE_COMMIT = "1234567890abcdef1234567890abcdef12345678";
const RELEASE_MANIFEST_SHA256 = "f".repeat(64);
const RPC_URL = "https://rpc.example.invalid";
const RESOLVER_ADDRESS = "0x4976fb03C32e5B8cfe2b6cCB31c09Ba78EBaBa41";
const SAFE_BLOCK_HASH: Hex = `0x${"11".repeat(32)}`;

const REGISTRY_ABI = parseAbi([
  "function resolver(bytes32 node) view returns (address)",
]);
const RESOLVER_ABI = parseAbi([
  "function contenthash(bytes32 node) view returns (bytes)",
]);

function makeEd25519IpnsKey(fillByte: number): string {
  const pub = new Uint8Array(36);
  pub.set([0x08, 0x01, 0x12, 0x20], 0);
  pub.fill(fillByte, 4);
  return CID.createV1(0x72, identity.digest(pub)).toString(base36);
}

test("mounted live StatusPage ENS mirror journey: confirmation invalidation, copyable Content record, read-only check states, Connected gating, restart, and 168h staleness", async ({
  page,
  context,
}) => {
  test.setTimeout(60_000);
  const dir = await mkdtemp(join(tmpdir(), "wizard-ens-browser-"));
  const distDir = fileURLToPath(new URL("../dist", import.meta.url));

  const car = new TextEncoder().encode("browser-checked-listener-car-v1");
  const carSha256 = createHash("sha256").update(car).digest("hex");
  const rootCid = CID.createV1(0x70, await sha256.digest(car)).toString();
  const priorMirrorCid = CID.createV1(
    0x70,
    await sha256.digest(new TextEncoder().encode("prior-mirror-browser")),
  ).toString();
  const ipnsKey = makeEd25519IpnsKey(7);
  const otherIpnsKey = makeEd25519IpnsKey(9);
  const expectedContenthash = encodeIpnsContenthash(ipnsKey);
  const elsewhereContenthash = encodeIpnsContenthash(otherIpnsKey);

  const receipt: CheckedListenerReceipt = {
    schema: "pirate.listener-offline-check/1",
    canonicalOrigin: CANONICAL_ORIGIN,
    expectedCommunityId: COMMUNITY_ID,
    sourceCommit: SOURCE_COMMIT,
    rootCid,
    carSha256,
    releaseManifestSha256: RELEASE_MANIFEST_SHA256,
  };
  const selection: Web2EnsMirrorSelection = {
    communityId: COMMUNITY_ID,
    origin: CANONICAL_ORIGIN,
  };

  let createdKey = false;
  let pinnedRoot = false;
  let publishedPath = "";
  let ensContenthash: Hex = "0x";
  let failEnsRpc = false;
  let activeMirrors: string[] = [priorMirrorCid];
  let nowSec = 1_765_000_000;
  let tokenReads = 0;
  let providerCalls = 0;
  const projected = randomBytes(32).toString("hex");
  const tokenFile = join(dir, "filebase-ipns.token");
  await writeFile(tokenFile, projected + "\ninvalid", { mode: 0o600 });
  const credential = filebaseIpnsCredential(dir, { async assertHeld() {} });

  const fakeFetcher: typeof fetch = async (input) => {
    providerCalls++;
    const req = input instanceof Request ? input : new Request(input);
    const url = new URL(req.url);
    if (url.origin === "https://rpc.filebase.io") {
      if (url.pathname === "/api/v0/key/list") {
        return Response.json({
          Keys: createdKey ? [{ Name: "community-listener", Id: ipnsKey }] : [],
        });
      }
      if (url.pathname === "/api/v0/key/gen") {
        createdKey = true;
        return Response.json({ Name: "community-listener", Id: ipnsKey });
      }
      if (url.pathname === "/api/v0/pin/ls") {
        if (!pinnedRoot) {
          return Response.json({ Message: "path is not pinned" }, { status: 500 });
        }
        return Response.json({ Keys: { [rootCid]: { Type: "recursive" } } });
      }
      if (url.pathname === "/api/v0/dag/import") {
        pinnedRoot = true;
        return new Response(
          JSON.stringify({ Root: { Cid: { "/": rootCid }, PinErrorMsg: "" } }) + "\n",
          { status: 200 },
        );
      }
      if (url.pathname === "/api/v0/name/publish") {
        publishedPath = url.searchParams.get("arg") ?? "";
        return Response.json({ Name: ipnsKey, Value: publishedPath });
      }
      if (url.pathname === "/api/v0/name/resolve") {
        return Response.json({ Path: publishedPath });
      }
    }
    if (url.origin === RPC_URL) {
      if (failEnsRpc) throw new Error("rpc_timeout");
      const payload = (await req.json()) as {
        id: number;
        method: string;
        params: unknown[];
      };
      if (payload.method === "eth_chainId") {
        return Response.json({ jsonrpc: "2.0", id: payload.id, result: "0x1" });
      }
      if (payload.method === "eth_getBlockByNumber") {
        return Response.json({
          jsonrpc: "2.0",
          id: payload.id,
          result: { number: "0x1400000", hash: SAFE_BLOCK_HASH },
        });
      }
      if (payload.method === "eth_call") {
        const call = payload.params[0] as { to: string };
        if (call.to.toLowerCase() === "0x00000000000c2e074ec69a0dfb2997ba6c7d2e1e") {
          return Response.json({
            jsonrpc: "2.0",
            id: payload.id,
            result: encodeFunctionResult({
              abi: REGISTRY_ABI,
              functionName: "resolver",
              result: RESOLVER_ADDRESS,
            }),
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: payload.id,
          result: encodeFunctionResult({
            abi: RESOLVER_ABI,
            functionName: "contenthash",
            result: ensContenthash,
          }),
        });
      }
    }
    throw new Error(`unexpected fetch url: ${url.toString()}`);
  };

  const makeEnsMirror = () =>
    createWeb2EnsMirrorSetup({
      directory: dir,
      ipnsCredential: {
        isConfigured: credential.isConfigured,
        async useIpnsToken(action) {
          return credential.useIpnsToken(async (value) => {
            tokenReads++;
            expect(value === projected).toBe(true);
            return action(value);
          });
        },
      },
      checkedListener: { receipt, loadCar: async () => car },
      ensConfig: { rpcUrl: RPC_URL, keyLabel: "community-listener", allowCreate: true },
      mirrorAdmission: createOriginMirrorAdmissionVerifier({
        transport: async () =>
          Response.json({
            schema: "pirate.community-client-config/1",
            canonicalOrigin: CANONICAL_ORIGIN,
            communityId: COMMUNITY_ID,
            mirrors: activeMirrors,
          }),
        readConfiguredMirrors: async () => [priorMirrorCid],
      }),
      fetcher: fakeFetcher,
      clock: () => nowSec,
    });

  let ensMirror = await makeEnsMirror();
  let ensMirrorCache: Web2EnsMirrorView = await ensMirror.read(selection);
  let revision = 1;

  function buildView(): Web2WizardView {
    return {
      schema: "pirate.web2-wizard-view/1",
      revision,
      phase: "running",
      busy: false,
      optionalNames: null,
    walletChangeAvailable: false,
      signingOrigin: CANONICAL_ORIGIN,
      serverPublisher: null,
      publishing: {
        authorized: true,
        attached: true,
        live: true,
        pending: false,
        challenge: null,
        renewal: null,
      } as unknown as Web2WizardView["publishing"],
      activation: null,
      mediaStorage: null,
      speechCredential: null,
      telegram: null,
      dns: null,
      ensMirror: ensMirrorCache,
      communityAddress: null,
      supportedCommunityAddresses: [],
      notice: "Test",
      policy: {
        chainId: 6343,
        serviceOrigin: CANONICAL_ORIGIN,
        admissionPolicy: { version: "1", sha256: "a".repeat(64) },
        controllerInitialWei: "0",
        publisherInitialWei: "0",
      },
      selection: {
        name: "Harbor Lights",
        origin: CANONICAL_ORIGIN,
        controller: "0x4444444444444444444444444444444444444444",
        publisher: "0x5555555555555555555555555555555555555555",
        communityId: COMMUNITY_ID,
        installationId: INSTALLATION_ID,
        configurationUri: `ipfs://${rootCid}`,
      },
      challenge: null,
      enrollment: {
        operations: [{ kind: "registration", state: "consumed" }],
      } as unknown as Web2WizardView["enrollment"],
      enrollmentStep: "registered",
      controllerAuthorized: true,
      approvalExpired: false,
      registrationRetryRequired: false,
      installationUnconfirmed: false,
      fundingAvailable: false,
      fundingAuthorized: false,
      recipients: [],
      installationAvailable: true,
      installPlan: null,
      installationApproved: true,
      installationChallenge: null,
      observation: {
        schema: "pirate.linux-web2-observation/1",
        state: "running",
        generation: 1,
        observedAt: nowSec,
        planId: "web2-test",
        origin: CANONICAL_ORIGIN,
      } as unknown as Web2WizardView["observation"],
    };
  }

  const server = createWizardServer(
    undefined,
    distDir,
    { infisical: false, cloudflare: false },
    {
      web2: {
        snapshot: () => buildView(),
        async send(action: string, body: unknown): Promise<Web2ActionView> {
          const payload = { ...((body ?? {}) as Record<string, unknown>) };
          delete payload.revision;
          const outcome: Web2EnsMirrorOutcome = await ensMirror.act(
            action,
            payload,
            selection,
          );
          ensMirrorCache = await ensMirror.readAfterAction(ensMirrorCache, selection, outcome);
          revision++;
          return Object.assign(buildView(), { outcome });
        },
      } as never,
      authorizeWeb2: async () => {},
    },
  );

  // Keep each mounted reply as the server sends it. Chromium can discard bodies
  // across navigation. A one-shot page.route is not a substitute: it stops
  // interception as the page sends its next request, which can then hang.
  const mounted: { path: string; status: number; text: string }[] = [];
  const received: string[] = [];
  server.prependListener("request", (request, response) => {
    if (request.method === "POST") received.push(request.url ?? "");
    const end = response.end.bind(response) as (...args: unknown[]) => typeof response;
    response.end = ((...args: unknown[]) => {
      if (request.method === "POST")
        mounted.push({ path: request.url ?? "", status: response.statusCode, text: String(args[0] ?? "") });
      return end(...args);
    }) as typeof response.end;
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server address unavailable");
  const origin = `http://127.0.0.1:${address.port}`;

  try {
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
    await page.goto(`${origin}/?setup=linux-web2`);

    // 1. Live StatusPage preserves verified Web2 domain and shows unstarted ENS mirror row.
    await expect(page.getByText("songs.example.com")).toBeVisible();
    await expect(page.getByRole("button", { name: "Add ENS mirror" })).toBeVisible();
    await expect(page.getByRole("img", { name: "Connected" })).toHaveCount(0);

    // 2. Open ENS mirror page.
    await page.getByRole("button", { name: "Add ENS mirror" }).click();
    await expect(
      page.getByRole("heading", { level: 1, name: "Connect your ENS name" }),
    ).toBeVisible();
    await expect(
      page.getByText(`${CANONICAL_ORIGIN} remains your canonical home address`),
    ).toBeVisible();
    await expect(page.getByText(rootCid, { exact: true })).toBeVisible();
    await expect(page.getByText("COMMUNITY_MIRRORS_JSON")).toBeVisible();
    await expect(
      page.getByText("This host keeps IPNS up to date."),
    ).toBeVisible();
    await expect(page.getByText("expire after 48 hours")).toHaveCount(0);

    // 3. Save ENS name.
    await page.getByLabel("ENS name").fill("Harbor.ETH");
    await page.getByRole("button", { name: "Save ENS name", exact: true }).click();
    await expect(page.getByLabel("ENS name")).toHaveValue("harbor.eth");

    // 4. Confirmation checkbox invalidates on unsaved ENS edit.
    const confirmCheckbox = page.getByRole("checkbox");
    const publishButton = page.getByRole("button", { name: "Publish listener", exact: true });
    await confirmCheckbox.check();
    await expect(confirmCheckbox).toBeChecked();
    await expect(publishButton).toBeEnabled();

    await page.getByLabel("ENS name").fill("anchor.eth");
    await expect(confirmCheckbox).not.toBeChecked();
    await expect(confirmCheckbox).toBeDisabled();
    await expect(publishButton).toBeDisabled();
    await expect(
      page.getByText("Save your ENS name change before confirming publish."),
    ).toBeVisible();

    const clickAndRead = async (action: "ens-publish" | "ens-refresh", button: typeof publishButton) => {
      const path = "/api/web2/" + action, before = mounted.length, receivedBefore = received.length;
      const [reply] = await Promise.all([
        page.waitForResponse(origin + path, { timeout: 30_000 }).catch((cause: unknown) => {
          // Say which side stalled: the browser, the server or the reply.
          throw new Error(`No ${action} reply reached the page. Server received ${
            JSON.stringify(received.slice(receivedBefore))} and answered ${
            JSON.stringify(mounted.slice(before).map((entry) => [entry.path, entry.status]))}.`, { cause });
        }),
        button.click(),
      ]);
      expect(reply.request().method()).toBe("POST");
      // One click sends one request, and the page gets the server's own status.
      const sent = mounted.slice(before);
      expect(sent.map((entry) => entry.path)).toEqual([path]);
      expect(reply.status()).toBe(sent[0]!.status);
      expect(sent[0]!.text.includes(projected)).toBe(false);
      return sent[0]!;
    };

    // Metadata alone cannot establish a usable credential. Confirm the
    // mounted error survives both bad contents and removal after review.
    await page.getByLabel("ENS name").fill("harbor.eth");
    for (const removeAfterConfirmation of [false, true]) {
      if (removeAfterConfirmation) await writeFile(tokenFile, projected);
      await confirmCheckbox.check();
      await expect(publishButton).toBeEnabled();
      if (removeAfterConfirmation) await rm(tokenFile);
      const refresh = page.waitForResponse(origin + "/api/web2/state");
      const reply = await clickAndRead("ens-publish", publishButton);
      expect(reply.status).toBe(503);
      const body = JSON.parse(reply.text);
      expect(body.code).toBe("ens_mirror_credential_unavailable");
      expect(JSON.stringify(body).includes(projected)).toBe(false);
      expect((await refresh).status()).toBe(200);
      await expect(page.getByText(
        "Ask the host operator to check the dedicated Filebase IPNS storage key.",
        { exact: true },
      )).toBeVisible();
      await expect(confirmCheckbox).not.toBeChecked();
      expect(providerCalls).toBe(0);
      expect(tokenReads).toBe(0);
    }

    // Reopen with an unpublished name but no projection. A subsequent
    // atomic projection must be discoverable without editing the saved name.
    await ensMirror.stopRenewal();
    ensMirror = await makeEnsMirror();
    ensMirrorCache = await ensMirror.read(selection);
    expect(ensMirrorCache.storageReady).toBe(false);
    expect(ensMirrorCache.published).toBeNull();
    const journal = join(dir, "web2-ens-mirror-original.json");
    const saved = await readFile(journal, "utf8");
    await page.reload();
    await page.getByRole("button", { name: "Manage ENS mirror harbor.eth" }).click();
    await expect(page.getByLabel("ENS name")).toHaveValue("harbor.eth");
    await expect(page.getByRole("button", { name: "Update ENS name" })).toBeDisabled();
    await expect(confirmCheckbox).toBeDisabled();
    await expect(publishButton).toBeDisabled();
    await writeFile(tokenFile + ".next", projected, { mode: 0o600 });
    await rename(tokenFile + ".next", tokenFile);
    const refreshReply = await clickAndRead(
      "ens-refresh", page.getByRole("button", { name: "Refresh IPNS key", exact: true }),
    );
    expect(refreshReply.status).toBe(200);
    await expect(confirmCheckbox).toBeEnabled();
    await expect(confirmCheckbox).not.toBeChecked();
    await expect(publishButton).toBeDisabled();
    await expect(page.getByLabel("ENS name")).toHaveValue("harbor.eth");
    await expect(page.getByText(rootCid, { exact: true })).toBeVisible();
    expect(await readFile(journal, "utf8")).toBe(saved);
    expect(providerCalls).toBe(0);
    expect(tokenReads).toBe(0);

    // 5. Only a fresh confirmation can start publication.
    await confirmCheckbox.check();
    expect(providerCalls).toBe(0);
    // Publication saves its journal twice and may take longer than the default
    // page wait. Wait for the server's own reply before checking the page.
    const publishReply = await clickAndRead("ens-publish", publishButton);
    expect(publishReply.status).toBe(200);
    expect(JSON.parse(publishReply.text).view.outcome).toMatchObject({
      action: "ens-publish", state: "published", ipns: ipnsKey, rootCid,
    });

    const contentCard = page.getByRole("region", { name: "Content record" });
    await expect(contentCard).toBeVisible();
    await expect(contentCard).toContainText(`ipns://${ipnsKey}`);
    expect(publishedPath).toBe(`/ipfs/${rootCid}`);
    await expect(confirmCheckbox).not.toBeChecked();
    expect(tokenReads).toBe(1);

    // 6. Copy Content record value.
    await contentCard.getByRole("button", { name: "Copy value", exact: true }).click();
    await expect(contentCard.getByRole("button", { name: "value copied" })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`ipns://${ipnsKey}`);

    // 7. Back on StatusPage: still NOT Connected while unchecked and mirror pending.
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await expect(page.getByRole("img", { name: "Connected" })).toHaveCount(0);
    await expect(page.getByText("Mirror pending")).toBeVisible();

    // 8. Check again read-only states: missing -> elsewhere -> outage -> found (mirror still pending).
    await page.getByRole("button", { name: "Manage ENS mirror harbor.eth" }).click();
    const checkBtn = page.getByRole("button", { name: "Check again", exact: true });

    await expect(checkBtn).toBeEnabled();
    await checkBtn.click();
    await expect(page.getByText("Not found yet. It can take a few minutes after updating ENS.")).toBeVisible();

    ensContenthash = elsewhereContenthash;
    await expect(checkBtn).toBeEnabled();
    await checkBtn.click();
    await expect(page.getByText("harbor.eth points elsewhere.")).toBeVisible();

    failEnsRpc = true;
    await expect(checkBtn).toBeEnabled();
    await checkBtn.click();
    await expect(page.getByText("Couldn’t check ENS right now. Try again.")).toBeVisible();

    failEnsRpc = false;
    ensContenthash = expectedContenthash;
    await expect(checkBtn).toBeEnabled();
    await checkBtn.click();
    await expect(
      page.getByText("Found on Ethereum. Finish the pending site update above before visitors use this ENS mirror."),
    ).toBeVisible();
    await expect(page.getByText("Ethereum takes a few minutes")).toHaveCount(0);
    expect(tokenReads).toBe(1);

    // Back on StatusPage: still NOT Connected because mirrorAdmission is pending.
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await expect(page.getByRole("img", { name: "Connected" })).toHaveCount(0);

    // 9. Admit rootCid in /.well-known/pirate-client.json -> Check again -> Connected!
    activeMirrors = [priorMirrorCid, rootCid];
    await page.getByRole("button", { name: "Manage ENS mirror harbor.eth" }).click();
    await checkBtn.click();
    await expect(
      page.getByText("Found. Your ENS name points to this published listener archive."),
    ).toBeVisible();
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await expect(page.getByRole("img", { name: "Connected" })).toBeVisible();

    // 10. Restart server state on same directory and reload page -> Connected persists.
    ensMirror = await makeEnsMirror();
    ensMirrorCache = await ensMirror.read(selection);
    await page.reload();
    await expect(page.getByRole("img", { name: "Connected" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Manage ENS mirror harbor.eth" })).toBeVisible();

    // 11. Advance clock >168h -> stale publication evidence must NOT show green Connected.
    nowSec += IPNS_PUBLISH_TTL_SECONDS + 1;
    ensMirrorCache = await ensMirror.read(selection);
    await page.reload();
    await expect(page.getByRole("img", { name: "Connected" })).toHaveCount(0);
    await expect(page.getByText("Refresh overdue")).toBeVisible();
    await page.getByRole("button", { name: "Manage ENS mirror harbor.eth" }).click();
    await expect(page.getByText(/IPNS refresh is overdue/)).toBeVisible();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
