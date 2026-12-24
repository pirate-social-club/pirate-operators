import { expect, test } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { startPairedOperator } from "../../../deploy/linux/bootstrap-local-target.ts";
import { availablePorts } from "../../../test/fixtures/linux-web2-installation.ts";
import { hostedOriginFixture } from "../../../test/fixtures/web2-hosted-origin.ts";
import { createManualClock } from "../../../test/fixtures/wizard-pairing.ts";
import { createWizardServer } from "../server/http.ts";
import { createWeb2DnsSetup } from "../server/web2-dns-setup.ts";

test("the original paired browser can check yesterday's TXT record once after reload", async ({ page }) => {
  const cleanups: Array<() => Promise<void>> = [];
  const f = await hostedOriginFixture({ after: (cleanup) => cleanups.unshift(cleanup) });
  try {
    const { clock, advance } = createManualClock();
    const pairingSecret = randomBytes(32);
    let published = "";
    delete f.inputs.hostedOrigin;
    // Storage comes before DNS. Expose an accepted key without a provider call.
    const check = { pinCount: 0, responseSha256: "a".repeat(64), checkedAt: 1 };
    f.inputs.mediaStorage = {
      status: async () => ({ generation: 1, savedAt: 1, check, observation: { outcome: "ok", checkedAt: 1 } }),
    } as unknown as typeof f.inputs.mediaStorage;
    f.inputs.dns = await createWeb2DnsSetup({
      directory: f.directory,
      now: clock.now,
      resolver: {
        resolveTxt: async () => [[published]],
        resolve4: async () => [],
        resolve6: async () => [],
      },
    });
    const web2 = await f.open();
    const [frontPort, innerPort] = await availablePorts(2) as [number, number];
    const paired = await startPairedOperator({
      installationId: "test-host",
      setup: "linux-web2",
      frontPort,
      innerPort,
      pairingSecret,
      pairingNonceDirectory: f.directory,
      clock,
      assertHeld: async () => {},
      async createRuntime({ authorize }) {
        const server = createWizardServer(
          undefined,
          fileURLToPath(new URL("../dist", import.meta.url)),
          { infisical: false, cloudflare: false },
          { web2, authorizeWeb2: authorize },
        );
        return {
          server,
          listen: (port) => new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(port, "127.0.0.1", resolve);
          }),
          close: () => new Promise<void>((resolve) => server.close(() => resolve())),
        };
      },
    });
    cleanups.unshift(() => paired.close());
    const posts: string[] = [];
    page.on("request", (req) => {
      if (req.method() === "POST") posts.push(new URL(req.url()).pathname);
    });
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await page.clock.install();
    await page.goto(paired.origin);
    advance(29 * 60_000);
    await page.getByLabel("Private operator pairing code").fill(pairingSecret.toString("base64url"));
    await button("Connect").click();
    await expect(page.getByLabel("Community name")).toBeVisible();
    await page.getByLabel("Community name").fill("Sound club");
    await button("Continue").click();
    await button("Save").click();
    await button("Add Web2 domain").click();
    await page.getByLabel("Domain").fill("audio.example");
    await button("Continue").click();
    const txt = page.getByRole("region", { name: "TXT record" });
    await expect(txt).toBeVisible();
    const original = web2.snapshot().dns!.challenge!;
    const session = page.locator("[data-session-remaining]");
    const daysLeft = async () => Number(await session.getAttribute("data-session-remaining")) / 86_400;
    await expect.poll(daysLeft).toBeCloseTo(30, 1);
    advance(86_400_000);
    await page.clock.fastForward(86_400_000);
    await expect.poll(daysLeft).toBeCloseTo(29, 1);
    await page.reload();
    await expect(txt).toContainText(original.value);
    await expect.poll(daysLeft).toBeCloseTo(29, 1);
    published = original.value;
    await button("Check").click();
    await expect(page.getByRole("img", { name: "Connected" })).toBeVisible();
    expect(web2.snapshot().dns!.challenge).toEqual(original);
    expect(posts.filter((path) => path === "/pair" || path.includes("/dns-"))).toEqual([
      "/pair", "/api/web2/dns-select", "/api/web2/dns-check",
    ]);
    expect(f.preparations).toHaveLength(0);
  } finally {
    for (const cleanup of cleanups) await cleanup();
  }
});
