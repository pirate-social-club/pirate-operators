// The names page of host setup, opened from its link as the owner opens it.
//
// Ways this can fail:
// - the link shows the code form and waits, or leaves the code in the address;
// - a link clicked in webmail shows raw data, or uses the link up;
// - a refusal does not stand at its own field, or clears what was typed;
// - the records are missing, or the page widens on a phone;
// - Change loses the names, or Finish does not end the page.
//
// The page, its server and the pairing are real. Only the ENS reader is a stand-in.
import { expect, test } from "@playwright/test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { hostEnsName } from "../../../deploy/linux/web2-host-ens-name.ts";
import { serveHostNames } from "../../../deploy/linux/web2-host-names.ts";
import { availablePorts } from "../../../test/fixtures/linux-web2-installation.ts";

test.use({ viewport: { width: 390, height: 844 } });

test("the owner opens one link, enters both names and sees what to set", async ({ page }) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "names-page-")));
  for (const name of ["names", "redirects"]) await mkdir(join(base, name), { mode: 0o700 });
  const [frontPort, innerPort] = await availablePorts(2);
  let state = "key_not_named";
  const served = await serveHostNames({
    schema: "pirate.web2-host-names/1", installationId: "songs-example-com", hostname: "songs.example.com", serverIpv4: "203.0.113.10",
    offer: ["hns", "ens"], portsClosed: false, directory: join(base, "names"), redirects: join(base, "redirects"),
    dist: fileURLToPath(new URL("../dist/", import.meta.url)), frontPort: frontPort!, innerPort: innerPort!,
  }, { readEns: (async ({ ensName }: { ensName: string }) => ({ state, ensName })) as unknown as typeof hostEnsName });
  try {
    const link = /^Then open (\S+)$/m.exec(await readFile(served.accessFile, "utf8"))![1]!;
    expect(new URL(link).origin).toBe("http://localhost:" + frontPort);
    // A link from another local port also needs a fresh tab, even on the same site.
    const mail = createServer((_, reply) => { reply.setHeader("Content-Type", "text/html"); reply.end(`<a href="${link}">Link</a>`); });
    await new Promise<void>((resolve) => mail.listen(0, "127.0.0.1", resolve));
    try {
      for (const host of ["localhost", "127.0.0.1"]) {
        await page.goto(`http://${host}:${(mail.address() as AddressInfo).port}/`);
        await page.getByRole("link", { name: "Link" }).click();
        await expect(page.getByRole("heading", { name: "Paste the link into the address bar" })).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      }
    } finally { mail.closeAllConnections(); mail.close(); }
    await page.goto("about:blank");
    await page.goto(link);
    await expect(page.getByRole("heading", { name: "Add names" })).toBeVisible();
    expect(page.url()).toBe(served.origin + "/?setup=web2-names");
    await expect(page.getByText("After setup, a name can only be added with a new release.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Continue without names" })).toBeEnabled();

    const hns = page.getByLabel("Handshake name"), ens = page.getByLabel("ENS name");
    await hns.fill("club");
    await ens.fill("my-songs.eth");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("Enter a full name like club.example-name.")).toBeVisible();
    await expect(hns).toHaveAttribute("aria-invalid", "true");
    await hns.fill("club.example-name");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("This name already uses an IPNS key.", { exact: false })).toBeVisible();
    await expect(hns).toHaveValue("club.example-name");

    state = "ready";
    await page.getByRole("button", { name: "Save" }).click();
    const handshake = page.getByRole("region", { name: "Handshake name" });
    await expect(handshake.getByText("203.0.113.10", { exact: true })).toBeVisible();
    await expect(handshake.getByText("_443._tcp.club.example-name", { exact: true })).toBeVisible();
    await expect(page.getByRole("region", { name: "ENS name" })).toContainText("publish this name from Settings");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    await page.getByRole("button", { name: "Change" }).click();
    await expect(ens).toHaveValue("my-songs.eth");
    await page.getByRole("button", { name: "Save" }).click();
    await page.getByRole("button", { name: "Finish" }).click();
    await expect(page.getByText("You can close this page.")).toBeVisible();
    await expect(handshake.getByText("203.0.113.10", { exact: true })).toBeVisible();
    await served.done;
  } finally {
    await served.close();
    await rm(base, { recursive: true, force: true });
  }
});

for (const firstVisit of [false, true]) test(firstVisit
  ? "a fresh primary reaches member approval from a blank name without contacting the resolver"
  : "the paired owner selects the native member address and reviews the optional gateway", async ({ page }) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "member-page-")));
  for (const name of ["names", "redirects"]) await mkdir(join(base, name), { mode: 0o700 });
  const [frontPort, innerPort] = await availablePorts(2);
  const hostname = "club.eth", installationId = "club-eth", serverIpv4 = "192.0.2.1";
  const cfg = {
    schema: "pirate.web2-host-names/1" as const, installationId, hostname, serverIpv4,
    offer: [], portsClosed: false, directory: join(base, "names"), redirects: join(base, "redirects"),
    dist: fileURLToPath(new URL("../dist/", import.meta.url)), frontPort: frontPort!, innerPort: innerPort!,
    member: { schema: "pirate.member-install/1" as const, installationId, canonicalOrigin: "https://" + hostname,
      expectedCommunityId: "0x" + "c".repeat(64), ens: "site.eth", generation: 2 as const, sourceCommit: "a".repeat(40),
      version: "1.0.0+aaaaaaaa", inventorySha256: "b".repeat(64), packerSha256: "d".repeat(64),
      phone: { ipv4: serverIpv4, revision: 2, publicKey: Buffer.alloc(32, 7).toString("base64url") } },
  };
  let lookups = 0;
  const unavailable: typeof hostEnsName = async ({ ensName }) => {
    lookups++;
    return { state: "rpc_unavailable" as const, ensName, reason: "ens_rpc_unavailable" };
  };
  if (firstVisit) {
    const { member, ...common } = cfg;
    const names = { ...common, offer: ["ens" as const], freshPrimary: true as const };
    const first = await serveHostNames(names, { readEns: unavailable });
    try {
      await page.goto(/^Then open (\S+)$/m.exec(await readFile(first.accessFile, "utf8"))![1]!);
      const input = page.getByLabel("ENS name");
      await expect(input).toHaveValue("");
      await input.fill(hostname);
      await page.getByRole("button", { name: "Save" }).click();
      await expect(input).toHaveAttribute("aria-invalid", "true");
      expect(existsSync(join(cfg.directory, "names.json"))).toBe(false);
      expect(lookups).toBe(0);
      await input.fill("site.eth");
      await page.getByRole("button", { name: "Save" }).click();
      await expect(page.getByRole("button", { name: "Finish" }).or(page.getByText(/Couldn.t read this name/))).toBeVisible();
      expect(lookups).toBe(0);
      await page.getByRole("button", { name: "Finish" }).click();
      await expect(page.getByText("You can close this page.")).toBeVisible();
      await first.done;
      const saved = JSON.parse(await readFile(join(cfg.directory, "names.json"), "utf8"));
      expect(saved.ens).toBe(member.ens);
      cfg.member.ens = saved.ens;
    } finally {
      await first.close();
      await page.goto("about:blank");
    }
  }
  const served = await serveHostNames(cfg, { readEns: unavailable });
  try {
    await page.goto(/^Then open (\S+)$/m.exec(await readFile(served.accessFile, "utf8"))![1]!);
    const review = page.getByRole("button", { name: "Review addresses" });
    await expect(review).toBeDisabled();
    const gateway = page.getByLabel("https://site.eth.limo", { exact: true });
    await expect(gateway).not.toBeChecked();
    await page.getByLabel("https://site.eth", { exact: true }).check();
    await review.click();
    await expect(page.getByText("https://site.eth", { exact: true })).toBeVisible();
    await expect(page.getByText("https://site.eth.limo", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Change" }).click();
    await gateway.check();
    await review.click();
    for (const text of [cfg.member.canonicalOrigin, "https://site.eth", "https://site.eth.limo"])
      await expect(page.getByText(text, { exact: true })).toBeVisible();
    expect(lookups).toBe(0);
    await page.getByRole("button", { name: "Approve addresses" }).click();
    await expect(page.getByText("You can close this page.")).toBeVisible();
    await served.done;
  } finally {
    await served.close();
    await rm(base, { recursive: true, force: true });
  }
});
