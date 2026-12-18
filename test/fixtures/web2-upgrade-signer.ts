import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Hex } from "viem";
import { canonicalDigest, verifyRecord, type SignedRecord } from "../../deploy/linux/installed-records.ts";
import { startManagedKeyAgent, createManagedKeyClient, type Web2SigningPurpose } from "../../deploy/linux/managed-key-channel.ts";
import { deriveHostAdmissions } from "../../deploy/linux/web2-host-agent.ts";
import { upgradeSigningGuard } from "../../deploy/linux/web2-upgrade-agent.ts";
import type { Web2StatePreservingUpgradeInputs } from "../../deploy/linux/web2-state-preserving-upgrade.ts";
import type { createDisposableInstallationFixture } from "./web2-upgrade-installation.ts";

/** Exercise real signed requests against the runner's journal. The fixture
 * has a separate unpinned key agent for other tests. Never use it here. */
export async function openFixtureUpgradeSigner(
  f: Awaited<ReturnType<typeof createDisposableInstallationFixture>>,
  input: Pick<Web2StatePreservingUpgradeInputs, "lease" | "priorPolicy" | "successorPolicy" | "successorBootstrap" | "controllerApproval">,
  successful: string[],
) {
  const { lease, priorPolicy, successorPolicy, successorBootstrap, controllerApproval } = input;
  const { trust, installationId } = f;
  const directory = join(f.root, "pinned-agent");
  await mkdir(directory, { mode: 0o700, recursive: true });
  const bootstrapFile = join(directory, "bootstrap.json");
  const bindingPolicyFile = join(directory, "policy.json");
  await writeFile(bootstrapFile, JSON.stringify(successorBootstrap), { mode: 0o600 });
  await writeFile(bindingPolicyFile, JSON.stringify(successorPolicy), { mode: 0o600 });
  const policy = verifyRecord(successorPolicy, trust);
  const bootstrap = verifyRecord(successorBootstrap, trust);
  const original = verifyRecord(f.signedOriginalPlan, trust);
  const registrationAuthority = original.registrationAuthority;
  const upgrade = {
    originalPlanDigest: canonicalDigest(original),
    priorPolicyDigest: canonicalDigest(priorPolicy),
    successorPolicyDigest: canonicalDigest(successorPolicy),
    successorBootstrapDigest: canonicalDigest(successorBootstrap),
    controllerApprovalDigest: canonicalDigest(controllerApproval),
  };
  const guard = await upgradeSigningGuard({
    installationId, trust, bootstrapFile, bindingPolicyFile, upgrade, registrationAuthority,
  }, policy, Date.now, upgrade.successorBootstrapDigest);
  // Completed replay must run without any further signing.
  const admissions = deriveHostAdmissions({ bootstrapFile, bindingPolicyFile, policy, bootstrap, registrationAuthority });
  const socket = join(directory, "key.sock");
  const authenticationKey = randomBytes(32);
  const shared = { lease, socket, installationId, authenticationKey };
  const server = await startManagedKeyAgent({
    ...shared, directory, trust, keys: [], signingKeyFile: join(f.dirs.keyAgent, "issuer.pkcs8"),
    permittedProfileDigests: new Set(), capturedRoots: [f.dirs.plan, f.dirs.database, f.dirs.objects],
    web2Signing: {
      directory: f.dirs.web2Signing, beforeSign: guard.beforeSign,
      admissions: guard.pendingAtOpen ? admissions : admissions.filter(a => a.generation === 1),
      bootstrapDigest: upgrade.successorBootstrapDigest,
    },
  });
  try {
    const channel = await createManagedKeyClient({ ...shared, web2SigningDirectory: f.dirs.web2Signing });
    const issue = async <T>(purpose: Web2SigningPurpose, body: T, generation = policy.generation, registrationWitness?: Hex) => {
      assert(guard.pendingAtOpen, "unexpected signature during completed upgrade replay");
      const signed = await channel.signWeb2Record({ purpose, generation, body, registrationWitness }) as SignedRecord<T>;
      assert.equal(canonicalDigest(verifyRecord(signed, trust)), canonicalDigest(body));
      successful.push(purpose);
      return signed;
    };
    const callbacks: Pick<Web2StatePreservingUpgradeInputs, "signRelease" | "signApplicationRelease" | "signAdmission" | "signProfile"> = {
      signRelease: body => issue("full-release", body),
      signApplicationRelease: body => issue("application-release", body),
      signAdmission: body => issue("host-admission", body),
      signProfile: (body, generation, witness) => issue("install-plan", body, generation, witness),
    };
    return { callbacks, async close() { channel.dispose(); await server.close(); } };
  } catch (error) {
    await server.close();
    throw error;
  } finally {
    authenticationKey.fill(0);
  }
}
