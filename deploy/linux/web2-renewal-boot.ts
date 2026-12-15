import { join } from "node:path";
import { insist } from "../../packages/community/common.ts";
import type { OperationLease } from "./backend-state.ts";
import {
  verifyInstalledRelease,
  type FullRelease,
} from "./installed-release.ts";
import {
  canonicalDigest,
  readPrivateJSON,
  type SignedRecord,
  verifyRecord,
} from "./installed-records.ts";
import { createLocalController } from "./local-target-controller.ts";
import {
  renewalCutoverPin,
  resumeCommittedRenewal,
} from "./web2-renewal-cutover.ts";
import type { Web2RenewalHostInputs } from "./web2-renewal-host.ts";
import { readVerifiedCompletedWeb2Upgrade } from "./web2-state-preserving-upgrade.ts";

type StartupHost = Omit<
  Web2RenewalHostInputs,
  "previous" | "runningRelease" | "lease"
> & { lease: OperationLease };

// Only launch invokes this hook. Pin reconciliation must never roll a host
// forward. No binder, Wizard journal or mutable release path selects the code.
export async function resumePublishingBeforeBinding(
  value: StartupHost,
  previousPath: string,
  pin: string,
) {
  const { lease, now, ...source } = value;
  const records = structuredClone(source);
  await lease.assertHeld();
  const p = verifyRecord(records.policy, records.trust);
  insist(
    p.installationId === lease.installationId &&
      Number.isSafeInteger(p.generation) &&
      p.generation >= 1 &&
      p.publisherCustody &&
      !p.privatePractice &&
      (!p.privatePracticeTemplate ||
        (p.preassignedCommunityKey && p.privatePracticeTemplate.dance)) &&
      (await renewalCutoverPin(p.bindingDirectory)) === pin,
    "web2_renewal_cutover_changed",
    409,
  );
  let runningRelease: SignedRecord<FullRelease>;
  if (p.generation === 1) {
    const bound = await readPrivateJSON<{
      schema: string;
      intent: {
        bootstrapDigest: string;
        policyDigest: string;
        release: FullRelease;
      };
      release: SignedRecord<FullRelease>;
    }>(join(p.bindingDirectory, "web2-bound-runtime.json"), 16 * 1024 ** 2);
    insist(
      bound?.schema === "pirate.web2-bound-runtime/1" &&
        bound.intent?.bootstrapDigest === canonicalDigest(records.bootstrap) &&
        bound.intent.policyDigest === canonicalDigest(records.policy) &&
        canonicalDigest(verifyRecord(bound.release, records.trust)) ===
          canonicalDigest(bound.intent.release),
      "web2_renewal_bound_release_required",
      409,
    );
    // Reject a different signed inventory before opening any of its paths.
    const bootstrap = verifyRecord(records.bootstrap, records.trust);
    const { graph, requiredRoles, schema, ...inventory } = bound.release.body;
    insist(
      schema === "pirate.complete-linux-web2-release/1" &&
        canonicalDigest({ ...inventory, schema: bootstrap.schema }) ===
          canonicalDigest(bootstrap),
      "web2_renewal_bound_release_required",
      409,
    );
    await verifyInstalledRelease(bound.release, records.trust);
    runningRelease = bound.release;
  } else {
    let verified: Awaited<ReturnType<typeof readVerifiedCompletedWeb2Upgrade>>;
    try {
      verified = await readVerifiedCompletedWeb2Upgrade({
        policy: records.policy,
        bootstrap: records.bootstrap,
        trust: records.trust,
      });
    } catch {
      insist(false, "web2_renewal_bound_release_required", 409);
    }
    insist(verified !== null, "web2_renewal_bound_release_required", 409);
    runningRelease = verified.launch.release;
  }
  await lease.assertHeld();
  let observer: Awaited<ReturnType<typeof createLocalController>> | undefined;
  try {
    const result = await resumeCommittedRenewal({
      expectedPin: pin,
      host: { ...records, lease, now, runningRelease },
      previousPath,
      successorPath: previousPath + ".renewal",
      // Reuse ordinary identity and mount checks, including local command
      // evidence. Only inspect is exposed, with no container mutations.
      controller: {
        async inspect(signal) {
          observer ??= await createLocalController(p.target, lease);
          return observer.inspect(signal);
        },
      },
    });
    insist(
      result?.completed &&
        (await renewalCutoverPin(p.bindingDirectory)) === null,
      "web2_renewal_cutover_changed",
      409,
    );
    await lease.assertHeld();
  } finally {
    await observer?.dispose();
  }
}
