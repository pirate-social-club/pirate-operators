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
import { filebasePinLs } from "../../../test/fixtures/filebase-pin-ls.ts";
import { filebaseIpnsCredential } from "../../../deploy/linux/filebase-ipns-credential.ts";
import { directoryInstanceId } from "../../../packages/community/shared-identity.ts";
import { encodeIpnsContenthash } from "../server/ens-contenthash.ts";
import { createWizardServer } from "../server/http.ts";
import {
  createOriginMirrorAdmissionVerifier,
  createWeb2EnsMirrorSetup,
  IPNS_PUBLISH_TTL_SECONDS,
  IPNS_REFRESH_INTERVAL_SECONDS,
  type CheckedListenerReceipt,
  type Web2EnsMirrorOutcome,
  type Web2EnsMirrorSelection,
  type Web2EnsMirrorView,
} from "../server/web2-ens-mirror.ts";
import type { Web2ActionView, Web2WizardView } from "../server/web2-setup.ts";
import { openSettings, settingsRow } from "./web2-live.ts";
import { routeFirst } from "./route-first.ts";

const COMMUNITY_KEY: Hex = `0x${"ab".repeat(32)}`;
const COMMUNITY_ID: Hex = directoryInstanceId(6343, COMMUNITY_KEY);
const INSTALLATION_ID: Hex = `0x${"ef".repeat(32)}`;
const CANONICAL_ORIGIN = "https://songs.example.com";
const SOURCE_COMMIT = "1234567890abcdef1234567890abcdef12345678";
const RELEASE_MANIFEST_SHA256 = "f".repeat(64);
const RPC_URL = "https://rpc.example.invalid";
const RESOLVER_ADDRESS = "0x4976fb03C32e5B8cfe2b6cCB31c09Ba78EBaBa41";
const SAFE_BLOCK_HASH: Hex = `0x${"11".repeat(32)}`;

const UNIVERSAL_RESOLVER_ABI = parseAbi([
  "function resolve(bytes name, bytes data) view returns (bytes, address)",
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

test("Status publishes the ENS name set on the server with one click, shows Content to copy, and says Connected only when all of it holds", async ({
  page,
  context,
}) => {
  test.setTimeout(150_000);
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
  let publishedPath = "", providerWrites = 0;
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
        return filebasePinLs(url, pinnedRoot ? [rootCid] : []);
      }
      if (url.pathname === "/api/v0/dag/import") {
        pinnedRoot = true;
        return new Response(
          JSON.stringify({ Root: { Cid: { "/": rootCid }, PinErrorMsg: "" } }) + "\n",
          { status: 200 },
        );
      }
      if (url.pathname === "/api/v0/name/publish") {
        providerWrites++;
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
        expect(call.to.toLowerCase()).toBe("0xeeeeeeee14d718c2b47d9923deab1335e144eeee");
        return Response.json({
          jsonrpc: "2.0",
          id: payload.id,
          result: encodeFunctionResult({
            abi: UNIVERSAL_RESOLVER_ABI,
            functionName: "resolve",
            result: [
              encodeFunctionResult({ abi: RESOLVER_ABI, functionName: "contenthash", result: ensContenthash }),
              RESOLVER_ADDRESS,
            ],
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
      ensConfig: { rpcUrl: RPC_URL, keyLabel: "community-listener", allowCreate: true, ens: "harbor.eth" },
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

    const row = settingsRow(page, "harbor.eth");
    const publishButton = page.getByRole("button", { name: "Publish", exact: true });
    const back = () => page.getByRole("button", { name: "Back", exact: true }).click();
    const open = () => row.click();
    const sentPublishes = () => received.filter((path) => path.endsWith("/ens-publish")).length;

    // 1. The name comes from the server, and nothing here can change it.
    await expect(page.getByRole("heading", { level: 1, name: "Settings", exact: true })).toBeVisible();
    await expect(row).toContainText("ENS");
    await expect(row).toContainText("Not published");

    // 2. The site does not list the page yet, so it cannot be published.
    await open();
    await expect(page.getByRole("heading", { level: 1, name: "harbor.eth" })).toBeVisible();
    await expect(page.getByText("Your community needs an update before you can publish.")).toBeVisible();
    await expect(page.getByRole("textbox")).toHaveCount(0);
    await expect(page.getByRole("checkbox")).toHaveCount(0);
    await expect(publishButton).toHaveCount(0);

    // 3. Opening the page reads again. It never publishes.
    activeMirrors = [priorMirrorCid, rootCid];
    await back();
    await open();
    await expect(publishButton).toBeEnabled();
    expect(sentPublishes()).toBe(0);
    expect(providerCalls).toBe(0);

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

    // 4. Metadata alone cannot establish a usable credential. Bad contents and
    // a removed file both refuse, before anything reaches Filebase.
    for (const removed of [false, true]) {
      if (removed) {
        await writeFile(tokenFile, projected);
        await back();
        await open();
        await expect(publishButton).toBeEnabled();
        await rm(tokenFile);
      }
      const refresh = page.waitForResponse(origin + "/api/web2/state");
      const reply = await clickAndRead("ens-publish", publishButton);
      expect(reply.status).toBe(503);
      const body = JSON.parse(reply.text);
      expect(body.code).toBe("ens_mirror_credential_unavailable");
      expect(JSON.stringify(body).includes(projected)).toBe(false);
      expect((await refresh).status()).toBe(200);
      await expect(page.getByText("Storage isn’t connected.", { exact: true })).toBeVisible();
      await expect(publishButton).toHaveCount(0);
      expect(providerCalls).toBe(0);
      expect(tokenReads).toBe(0);
    }

    // 5. After a restart without a key, a key that arrives later is found when
    // the page opens, and the saved state does not change.
    await ensMirror.stopRenewal();
    ensMirror = await makeEnsMirror();
    ensMirrorCache = await ensMirror.read(selection);
    expect(ensMirrorCache).toMatchObject({ storageReady: false, published: null, ens: "harbor.eth" });
    const journal = join(dir, "web2-ens-mirror-original.json");
    const saved = await readFile(journal, "utf8");
    await page.reload();
    await open();
    await expect(page.getByText("Storage isn’t connected.")).toBeVisible();
    await expect(publishButton).toHaveCount(0);
    await back();
    await writeFile(tokenFile + ".next", projected, { mode: 0o600 });
    await rename(tokenFile + ".next", tokenFile);
    const refreshReply = await clickAndRead("ens-refresh", row);
    expect(refreshReply.status).toBe(200);
    await expect(publishButton).toBeEnabled();
    expect(await readFile(journal, "utf8")).toBe(saved);
    expect(providerCalls).toBe(0);
    expect(tokenReads).toBe(0);

    // 6. One click publishes. Publication saves its journal twice and may take
    // longer than the default page wait, so wait for the server's own reply.
    const publishReply = await clickAndRead("ens-publish", publishButton);
    expect(publishReply.status).toBe(200);
    expect(JSON.parse(publishReply.text).view.outcome).toMatchObject({
      action: "ens-publish", state: "published", ipns: ipnsKey, rootCid,
    });
    const contentCard = page.getByRole("region", { name: "Content record" });
    await expect(contentCard).toContainText(`ipns://${ipnsKey}`);
    expect(publishedPath).toBe(`/ipfs/${rootCid}`);
    expect(tokenReads).toBe(1);
    await expect(page.getByRole("button", { name: /^Publish/ })).toHaveCount(0);
    await contentCard.getByRole("button", { name: "Copy value", exact: true }).click();
    await expect(contentCard.getByRole("button", { name: "value copied" })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`ipns://${ipnsKey}`);
    await back();
    await expect(row).toBeVisible();
    await expect(row).not.toContainText(/Not published|Needs attention/);

    // 7. One press of Check starts the looking. It goes on by itself, and each
    // look only reads.
    await open();
    const checkBtn = page.getByRole("button", { name: "Check", exact: true });
    const connected = page.getByText("Connected", { exact: true });
    const notFound = page.getByRole("heading", { name: "Looking for your record", exact: true });
    const looks = () => received.filter((path) => path.endsWith("/ens-check")).length;
    expect(looks()).toBe(0);
    await checkBtn.click();
    await expect(notFound).toBeVisible();
    await expect(checkBtn).toHaveCount(0);
    // A failed look keeps the last answer.
    failEnsRpc = true;
    const failedFrom = looks();
    await expect.poll(looks, { timeout: 15_000 }).toBeGreaterThan(failedFrom);
    await expect(notFound).toBeVisible();
    await expect(page.getByText("Couldn’t check right now.")).toHaveCount(0);
    failEnsRpc = false;
    ensContenthash = elsewhereContenthash;
    await expect(page.getByText(/^Content points elsewhere\./)).toBeVisible({ timeout: 30_000 });
    await expect(checkBtn).toBeEnabled();
    await expect(connected).toHaveCount(0);

    // 8. A right record is not enough while the site does not list the page.
    ensContenthash = expectedContenthash;
    activeMirrors = [priorMirrorCid];
    await checkBtn.click();
    await expect(page.getByText("Your community needs an update before you can publish.")).toBeVisible();
    await expect(connected).toHaveCount(0);
    await back();
    await expect(row).toContainText("Needs attention");
    activeMirrors = [priorMirrorCid, rootCid];
    await open();
    await expect(connected).toBeVisible();
    await expect(page.getByRole("link", { name: "Open", exact: true })).toHaveAttribute("href", "https://harbor.eth.limo");
    await expect(checkBtn).toHaveCount(0);
    await back();
    await expect(row).toBeVisible();
    await expect(row).not.toContainText("Needs attention");
    expect(tokenReads).toBe(1);
    expect(sentPublishes()).toBe(3);

    // A page opened on a missing record looks by itself and moves on when the
    // record is there. Out of sight it does not look.
    ensContenthash = "0x";
    await ensMirror.act("ens-check", {}, selection);
    ensMirrorCache = await ensMirror.read(selection);
    await page.reload();
    await open();
    await expect(notFound).toBeVisible();
    await expect(checkBtn).toHaveCount(0);
    const sight = (state: "hidden" | "visible") => page.evaluate((value) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value });
      document.dispatchEvent(new Event("visibilitychange"));
    }, state);
    await sight("hidden");
    await page.waitForTimeout(1_000);
    const hiddenFrom = looks();
    await page.waitForTimeout(6_000);
    expect(looks()).toBe(hiddenFrom);
    ensContenthash = expectedContenthash;
    await sight("visible");
    await expect(connected).toBeVisible();
    expect(sentPublishes()).toBe(3);

    // 9. A restart keeps it. Two days without a renewal ask for the owner, and
    // publishing the same page again ends that. An expired publication does not
    // stay connected.
    ensMirror = await makeEnsMirror();
    ensMirrorCache = await ensMirror.read(selection);
    await page.reload();
    await openSettings(page);
    await expect(row).toBeVisible();
    await expect(row).not.toContainText("Needs attention");
    nowSec += 2 * IPNS_REFRESH_INTERVAL_SECONDS;
    ensMirrorCache = await ensMirror.read(selection);
    await page.reload();
    await expect(row).toContainText("Needs attention");
    await open();
    await expect(page.getByText("This name wasn’t renewed for two days.")).toBeVisible();
    const again = await clickAndRead("ens-publish", page.getByRole("button", { name: "Publish update", exact: true }));
    expect(again.status).toBe(200);
    await expect(page.getByText("This name wasn’t renewed for two days.")).toHaveCount(0);
    await back();
    await expect(row).toBeVisible();
    await expect(row).not.toContainText("Needs attention");
    nowSec += IPNS_PUBLISH_TTL_SECONDS + 1;
    ensMirrorCache = await ensMirror.read(selection);
    await page.reload();
    await expect(row).toContainText("Needs attention");
    await open();
    await expect(page.getByText(/^This name may no longer open your page\./)).toBeVisible();
    await expect(page.getByRole("button", { name: "Publish update", exact: true })).toBeEnabled();

    // A lost browser reply must lead to a fresh read and a separate owner click.
    const update = page.getByRole("button", { name: "Publish update", exact: true });
    await routeFirst(page, "**/ens-publish", route => route.abort());
    await update.click();
    const before = sentPublishes();
    const recheck = page.waitForResponse(response => response.url().endsWith("/ens-refresh"), { timeout: 5000 });
    await page.getByRole("button", { name: "Check again", exact: true }).click();
    expect((await recheck).ok()).toBe(true);
    await expect(update).toBeEnabled();
    expect(sentPublishes()).toBe(before);
    await update.click();
    await expect(connected).toBeVisible();
    expect(sentPublishes()).toBe(before + 1);

    // Lose the HTTP reply after the mounted handler completed publication.
    nowSec += IPNS_PUBLISH_TTL_SECONDS + 1;
    ensMirrorCache = await ensMirror.read(selection);
    await page.reload();
    await open();
    await expect(update).toBeEnabled();
    const written = providerWrites;
    await routeFirst(page, "**/ens-publish", async route => {
      const reply = await route.fetch();
      expect(reply.status()).toBe(200);
      expect((await reply.json()).view.outcome.state).toBe("published");
      await route.abort();
    });
    await update.click();
    await expect(connected).toBeVisible();
    await expect(update).toHaveCount(0);
    expect(providerWrites).toBe(written + 1);
    expect(sentPublishes()).toBe(before + 2);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
