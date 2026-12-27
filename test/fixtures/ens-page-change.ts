// Both releases use the shipped packer, setup issuer and installed Wizard.
// Only the ENS and storage transports are simulated.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, lchown, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Web2EnsMirrorSetup } from "../../apps/community-wizard/server/web2-ens-mirror.ts";
import { hash } from "../../deploy/linux/backend-state.ts";
import { canonicalPublicKeyIdentity, signRecord, type TrustAnchor } from "../../deploy/linux/installed-records.ts";
import { prepareHostEns } from "../../deploy/linux/web2-host-ens-setup.ts";
import { hostEnsName } from "../../deploy/linux/web2-host-ens-name.ts";
import { openInstalledCommunityEnsMirror } from "../../deploy/linux/web2-ens-mirror.ts";
import { acquireWeb2ServiceControl } from "../../deploy/linux/web2-service-lease.ts";
import { extractConfiguredMirrors } from "../../deploy/linux/web2-state-preserving-upgrade.ts";
import type { Web2RuntimeBindingPolicy } from "../../deploy/linux/web2-runtime-binding.ts";
import { ipns, keyLabel, syntheticProvider } from "./web2-ens-provider.ts";
import { checkoutAccount } from "./web2-shipment-root.ts";

const run = promisify(execFile);
const ens = "community-test.eth";

export async function builtPages(t: { after(fn: () => Promise<void>): void },
  issuer: { trust: TrustAnchor; privateKey: Uint8Array }, installationId: string, origin: string, communityId: `0x${string}`) {
  const root = await mkdtemp(join(tmpdir(), "page-change-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const issuerDir = join(root, "issuer"), directory = join(root, "ens");
  await mkdir(directory, { mode: 0o700 });
  await mkdir(issuerDir, { mode: 0o700 });
  const { trust, privateKey } = issuer;
  await writeFile(join(issuerDir, "issuer-public.json"), JSON.stringify({ schema: "pirate.web2-host-issuer-public/1",
    trust, issuerDigest: canonicalPublicKeyIdentity(trust) }), { mode: 0o600 });
  await writeFile(join(issuerDir, "issuer-ed25519.pkcs8.der"), privateKey, { mode: 0o600 });
  async function build(sourceHead: string) {
    const release = join(root, sourceHead), bundle = join(release, "listener"), bootstrap = join(release, "bootstrap.json");
    // Vite shares its temporary config directory with the member and web tests.
    // Build as the checkout owner, outside the root fixture's private issuer tree.
    const owner = process.getuid?.() === 0 ? checkoutAccount() : undefined;
    const scratch = owner && await mkdtemp("/tmp/ens-listener-");
    try {
      const target = scratch ? join(scratch, "listener") : bundle;
      if (owner && scratch) await lchown(scratch, owner.uid, owner.gid);
      await run(process.execPath, ["--input-type=module", "-e", `
        import { buildListenerBundle } from "./scripts/build-listener-bundle.ts";
        await buildListenerBundle({ sourceCommit: process.argv[1], outDir: process.argv[2] });
      `, sourceHead, target], {
        cwd: "apps/web",
        ...(owner && scratch ? { uid: owner.uid, gid: owner.gid, env: { ...process.env, TMPDIR: scratch } } : {}),
      });
      if (scratch) await cp(target, bundle, { recursive: true, force: false, errorOnExist: true });
    } finally {
      if (scratch) await rm(scratch, { recursive: true, force: true });
    }
    const entries = new Map<string, { content: Buffer; mode: number }>();
    const files: Record<string, string> = {};
    for (const path of await readdir(bundle, { recursive: true, withFileTypes: true })) {
      if (!path.isFile()) continue;
      const file = join(path.parentPath, path.name), name = file.slice(release.length + 1);
      const content = await readFile(file);
      entries.set(name, { content, mode: 0o444 });
      files[name] = hash(content);
    }
    await writeFile(bootstrap, JSON.stringify({ root: release, sourceHead, files }), { mode: 0o600 });
    const outcome = await prepareHostEns({
      installationId, hostname: new URL(origin).hostname, ensName: ens, ensKey: { label: keyLabel, ipns },
      communityId, release, bootstrap, issuerDir, directory,
    }, request => hostEnsName(request, async () => ({ kind: "ipns", ipns })));
    assert(outcome.state === "ready");
    const file = outcome.admissionFile, raw = await readFile(file);
    const { body } = JSON.parse(raw.toString());
    return { entries, file, sha256: hash(raw), rootCid: outcome.rootCid, body };
  }

  const wizard = join(root, "wizard"), controlDirectory = join(root, "control");
  const folder = join(wizard, "ens-mirror"), journal = join(folder, "web2-ens-mirror-original.json");
  for (const path of [wizard, folder, controlDirectory]) await mkdir(path, { mode: 0o700 });
  await writeFile(join(folder, "filebase-ipns.token"), "invented-token", { mode: 0o600 });
  let now = 1_800_000_000;
  const session = (first: string, data = wizard, provider = syntheticProvider(first, first)) => {
    async function act(policy: Web2RuntimeBindingPolicy, page: Awaited<ReturnType<typeof build>>,
      action: "publish" | "renew" | "refuse" | ((setup: Web2EnsMirrorSetup) => Promise<string>),
      active = extractConfiguredMirrors(policy.graph)) {
      const control = await acquireWeb2ServiceControl(controlDirectory, installationId);
      try {
        const mirror = await openInstalledCommunityEnsMirror(data, {
          policy: signRecord(policy, trust, privateKey), trust, lease: control.lease,
        }, {
          admissionFile: page.file, canonicalIngress: { port: 443, caFile: join(root, "ca") },
          fetcher: provider.fetcher, clock: () => now,
          clientBootstrapTransport: async () => Response.json({ schema: "pirate.community-client-config/1",
            canonicalOrigin: origin, communityId, mirrors: active }),
        });
        assert(mirror);
        try {
          if (typeof action === "function") return await action(mirror.setup);
          if (action === "renew") {
            now += 86_400;
            return (await mirror.setup.renewIfDue()).outcome;
          }
          provider.importPage(page.rootCid);
          return (await mirror.setup.act("ens-publish", { expectedEns: ens, expectedRootCid: page.rootCid,
            expectedCarSha256: page.body.receipt.carSha256, confirmPublish: action !== "refuse" }, { communityId, origin })).state;
        } finally { await mirror.close(); }
      } finally { await control.closeControl(); }
    }
    return { provider, act };
  };
  return { build, session, journal, wizard, advanceDays(days: number) { now += days * 86_400; } };
}
