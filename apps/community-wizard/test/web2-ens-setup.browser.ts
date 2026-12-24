// The owner enters the ENS name once, in choices.json. Ways it can get lost:
// 1. Setup, the signature or the service drops it, so Settings has no ENS row.
// 2. The row is there, but its page does not offer Publish.
// 3. A fault in the signed ENS files hides the row without a word.
import { test, expect } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { hash } from "../../../deploy/linux/backend-state.ts";
import { openWeb2EnsMirrorOrDisable } from "../../../deploy/linux/web2-ens-mirror.ts";
import { hostEnsName } from "../../../deploy/linux/web2-host-ens-name.ts";
import { prepareHostEns } from "../../../deploy/linux/web2-host-ens-setup.ts";
import { communityId, ensHost, hostname, installationId } from "../../../test/fixtures/web2-host-ens.ts";
import { createWizardServer } from "../server/http.ts";
import type { Web2WizardView } from "../server/web2-setup.ts";
import { openSettings } from "./web2-live.ts";

const program = fileURLToPath(new URL("../../../deploy/linux/web2-host-setup-cli.py", import.meta.url));
const origin = "https://" + hostname, selection = { communityId, origin };

function liveView(ens: Pick<Web2WizardView, "ensMirror" | "ensMirrorDown">): Web2WizardView {
  return {
    schema: "pirate.web2-wizard-view/1", revision: 1, phase: "running", busy: false, walletChangeAvailable: false,
    signingOrigin: origin, serverPublisher: null,
    publishing: { authorized: true, attached: true, live: true, pending: false, challenge: null, renewal: null } as unknown as Web2WizardView["publishing"],
    activation: null, mediaStorage: null, speechCredential: null, telegram: null, dns: null, ...ens,
    communityAddress: null, supportedCommunityAddresses: [], notice: "Test",
    policy: { chainId: 6343, serviceOrigin: origin, admissionPolicy: { version: "1", sha256: "a".repeat(64) },
      controllerInitialWei: "0", publisherInitialWei: "0" },
    selection: { name: "Harbor Lights", origin, controller: "0x4444444444444444444444444444444444444444",
      publisher: "0x5555555555555555555555555555555555555555", communityId, installationId: `0x${"ef".repeat(32)}`, configurationUri: "ipfs://test" },
    challenge: null, enrollment: { operations: [{ kind: "registration", state: "consumed" }] } as unknown as Web2WizardView["enrollment"],
    enrollmentStep: "registered", controllerAuthorized: true, approvalExpired: false, registrationRetryRequired: false,
    installationUnconfirmed: false, fundingAvailable: false, fundingAuthorized: false, recipients: [], installationAvailable: true,
    installPlan: null, installationApproved: true, installationChallenge: null,
    observation: { planId: "web2-test", planDigest: "a".repeat(64), installationId: "test", state: "running" },
  };
}

test("an ENS name in choices.json reaches a visible row with its Publish step", async ({ page }) => {
  const cleanup: (() => Promise<void>)[] = [];
  const f = await ensHost({ after: (done) => void cleanup.push(done) });
  try {
    // The shipped choices reader decides what setup gets.
    await writeFile(f.at("choices.json"), JSON.stringify({ schema: "pirate.web2-host-setup/1", hostname, serverIpv4: "203.0.113.10",
      features: [], shipment: { directory: "/srv/shipment", sha256: "1".repeat(64) }, ensName: "community-test.eth" }));
    const { stdout } = await promisify(execFile)("/usr/bin/python3", ["-I", "-B", "-c", `
import importlib.util, json, sys
s = importlib.util.spec_from_file_location("setup", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
setup = m.Setup(m.Host(), m.load_choices(sys.argv[2])); print(json.dumps(setup.ens_choice()))`, program, f.at("choices.json")]);
    const made = await prepareHostEns({ ...f.request, ensName: "", ...JSON.parse(stdout) },
      (request) => hostEnsName(request, async () => ({ kind: "none" })));
    if (made.state !== "ready") throw new Error("setup did not finish: " + made.state);

    // The service opens what setup signed. The site lists the packed page.
    await mkdir(f.at("wizard/ens-mirror"), { recursive: true, mode: 0o700 });
    await writeFile(f.at("wizard/ens-mirror/filebase-ipns.token"), "invented-token", { mode: 0o600 });
    const mirrors = [made.rootCid], records: string[] = [];
    const start = async () => openWeb2EnsMirrorOrDisable({
      wizardDirectory: f.at("wizard"), admissionFile: made.admissionFile, trust: f.trust, installationId,
      bindingPolicy: { origin, ensMirrorAdmissionSha256: admissionSha256,
        graph: { applicationBindings: [{ name: "COMMUNITY_MIRRORS_JSON", text: JSON.stringify(mirrors) }] } } as never,
      canonicalIngress: { port: 1, caFile: "/unused" },
      lease: { installationId, assertHeld: async () => {}, record: async (name: string) => void records.push(name) } as never,
      fetcher: async () => { throw new Error("no request expected"); },
      clientBootstrapTransport: async () => Response.json({ schema: "pirate.community-client-config/1", canonicalOrigin: origin, communityId, mirrors }),
    });
    const admissionSha256 = hash(await readFile(made.admissionFile));
    const mirror = await start();
    if (!mirror) throw new Error("the service switched ENS off: " + records.join());
    let ens: Pick<Web2WizardView, "ensMirror" | "ensMirrorDown"> = { ensMirror: await mirror.read(selection) };

    const actions: string[] = [];
    const server = createWizardServer(undefined, fileURLToPath(new URL("../dist", import.meta.url)), { infisical: false, cloudflare: false }, {
      web2: { snapshot: () => liveView(ens), async send(action: string) { actions.push(action); throw new Error("no action expected"); } } as never,
      authorizeWeb2: async () => {},
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("server address unavailable");
    await page.goto(`http://127.0.0.1:${address.port}/?setup=linux-web2`);
    const row = page.getByRole("region", { name: "ENS name" });
    await expect(row).toContainText("community-test.eth");
    await expect(row).toContainText("Not published");
    await row.getByRole("button", { name: "Open community-test.eth" }).click();
    await expect(page.getByRole("button", { name: "Publish", exact: true })).toBeEnabled();
    expect(actions).toEqual([]);

    // A damaged admission switches only ENS off, and Settings says so.
    await writeFile(made.admissionFile, "{}", { mode: 0o600 });
    expect(await start()).toBeUndefined();
    ens = { ensMirror: null, ensMirrorDown: true };
    await page.reload();
    await expect(page.getByText("This server isn’t set up for ENS.")).toBeVisible();
    // An installed host whose owner never chose a name.
    ens = { ensMirror: { ...(await mirror.read(selection)), ens: null } };
    await page.reload();
    await openSettings(page);
    await expect(page.getByText("No ENS name.", { exact: true })).toBeVisible();
    await expect(row).toHaveCount(0);
  } finally {
    for (const done of cleanup.reverse()) await done();
  }
});
