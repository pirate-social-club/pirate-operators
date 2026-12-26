import assert from "node:assert/strict";
import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  bytes32,
  exact,
  hashJson,
  object,
} from "../../packages/community/common.ts";
import { web2PublishingActivationBody } from "../../packages/community/web2-publishing-activation.ts";
import { videoPinScope } from "../../packages/community-media/video-pin.ts";
import { ownerBudgetKey } from "../../packages/release/owner-grant.ts";
import { privateDirectory } from "./backend-state.ts";
import { openCommunityMediaVault } from "./community-media-bootstrap.ts";
import type { CommunityPackageStorage } from "./community-release-bootstrap.ts";
import { openSqliteD1 } from "./d1-sqlite.ts";
import {
  readPrivateJSON,
  verifyRecord,
  type SignedRecord,
} from "./installed-records.ts";
import type { Web2PublishingAttachment } from "./web2-operator-inputs.ts";
import type { Web2InstallPlan } from "./web2-profile-authority.ts";
import { publishingAttachment } from "./web2-publishing-attachment.ts";
import type { Web2RuntimeBindingInputs } from "./web2-runtime-binding.ts";
import {
  openWeb2ServiceInputs,
  type Web2LocalInstallationConfiguration,
} from "./web2-service.ts";
import { reconcileVideoPurchase } from "./reconcile-video-purchase.ts";

// Local settlement only. Resolve the payer from the signed installation, never
// from operator input. Do not start the application or request a new grant.
export async function reconcileInstalledPin(
  root: string,
  binding: Pick<Web2RuntimeBindingInputs, "policy" | "trust" | "lease">,
  storage: Pick<
    CommunityPackageStorage,
    "keyRef" | "keyGeneration" | "channel" | "send"
  >,
  target: string,
) {
  const { lease, trust } = binding;
  await lease.assertHeld();
  assert(storage.send, "pin_transport_required");
  await privateDirectory(dirname(target));
  const input = object(await readPrivateJSON(target, 1024));
  exact(input, ["postId", "role"]);
  const role = input.role;
  assert(role === "video" || role === "manifest" || role === "hidden");
  const policy = verifyRecord(binding.policy, trust);
  const { installationId, bindingDirectory } = policy;
  assert(
    policy.schema === "pirate.web2-runtime-binding-policy/1" &&
      installationId === lease.installationId,
  );
  await privateDirectory(bindingDirectory);
  const plan = verifyRecord(
    await readPrivateJSON<SignedRecord<Web2InstallPlan>>(
      join(bindingDirectory, "web2-original.json"),
    ),
    trust,
  );
  const config = plan.draft.configuration;
  assert(
    plan.schema === "pirate.linux-web2-install-plan/1" &&
      plan.installationId === installationId &&
      plan.hostFingerprint === policy.hostFingerprint &&
      plan.durableScope === policy.graph.durableScope &&
      plan.draft.origin === policy.origin &&
      config.app.origin === policy.origin,
  );
  const activation = await readPrivateJSON<SignedRecord<unknown>>(
    join(
      dirname(policy.currentAdmissionFile),
      "web2-publishing-activation.json",
    ),
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  let attachment: Web2PublishingAttachment;
  if (activation !== undefined) {
    attachment = web2PublishingActivationBody(
      verifyRecord(activation, trust),
      plan,
    ).attachment;
  } else {
    const intent = await readPrivateJSON<{
      publishingAttachment: Web2PublishingAttachment;
    }>(join(bindingDirectory, "web2-binding-intent.json"), 16 * 1024 ** 2);
    attachment = publishingAttachment(intent.publishingAttachment);
    assert(attachment.digest === plan.publishingAttachmentDigest);
  }
  const { scope, grant } = attachment.selection;
  assert(
    scope.hostInstallationId === installationId &&
      scope.installationId === config.installationId &&
      scope.deploymentDigest === hashJson(plan.draft.deployment) &&
      scope.communityId === config.communityId &&
      scope.origin === policy.origin &&
      scope.postsContract === config.postsContract &&
      scope.publisher === config.publisher &&
      scope.controller === config.controller &&
      scope.chainId === config.chainId,
  );
  const purchase = videoPinScope(config, bytes32(input.postId), role);
  await privateDirectory(root);
  const dir = join(root, "community-pin-journal");
  await privateDirectory(dir);
  const file = join(dir, "pin-journal.sqlite");
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const info = await lstat(file + suffix).catch(
      (error: NodeJS.ErrnoException) => {
        if (suffix && error.code === "ENOENT") return undefined;
        throw error;
      },
    );
    if (info)
      assert(
        info.isFile() && info.nlink === 1 && info.uid === process.getuid!(),
      );
  }
  await privateDirectory(join(root, "community-media-vault"));
  const vault = await openCommunityMediaVault({
    ...storage,
    lease,
    installationId,
    stateRoot: root,
  });
  try {
    const db = openSqliteD1(file);
    try {
      await db.exec("PRAGMA trusted_schema=OFF");
      assert.equal(
        await db.prepare("PRAGMA integrity_check(1)").first("integrity_check"),
        "ok",
      );
      assert.equal(
        await db
          .prepare("SELECT installation_id FROM pin_installation WHERE id=1")
          .first("installation_id"),
        installationId,
      );
      return await reconcileVideoPurchase(
        db as unknown as D1Database,
        purchase,
        ownerBudgetKey(grant, "pin_adds").scope,
        vault,
        lease,
        storage.send,
      );
    } finally {
      db.close();
    }
  } finally {
    vault.dispose();
  }
}

const actions = {
  absent: "Check the original post and role. Do not submit another purchase.",
  prepared:
    "No dispatch recorded. Leave the original request with its publisher.",
  refused:
    "Storage refused this purchase. Preserve the holds and leave retry or withdrawal to the original publisher.",
  withdrawn: "Leave the existing removal workflow in control.",
  shared_root:
    "Another purchase uses this root. Preserve the holds for review.",
  pending:
    "Retention or exact retrieval is unverified. Recheck this same target later.",
  confirmed:
    "Original holds settled. Resume the original job through normal service startup.",
  already_confirmed: "Already settled. No provider check needed.",
  blocked:
    "Check the stopped service, signed installation, private target, vault and journal. Preserve all holds.",
};

export function pinReconciliationReport(state: keyof typeof actions) {
  return {
    line: JSON.stringify({ state, next: actions[state] }),
    exitCode: state === "confirmed" || state === "already_confirmed" ? 0 : 1,
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  let state: keyof typeof actions = "blocked";
  try {
    assert(
      process.argv.length === 4 &&
        process.argv[2]?.startsWith("/") &&
        process.argv[3]?.startsWith("/"),
    );
    await privateDirectory(dirname(process.argv[2]));
    const config = await readPrivateJSON<Web2LocalInstallationConfiguration>(
      process.argv[2],
      16 * 1024 ** 2,
    );
    await privateDirectory(dirname(config.runtimeProfileFile));
    const { inputs, runtime, execution } = await openWeb2ServiceInputs(config, process.argv[2]);
    try {
      assert(
        process.argv[1] ===
          join(dirname(execution.main), "web2-reconcile-pin.ts") &&
          inputs.communityStorage,
      );
      state = (
        await reconcileInstalledPin(
          runtime.wizardDirectory,
          inputs.binding,
          inputs.communityStorage,
          process.argv[3],
        )
      ).state;
    } finally {
      await inputs.closeControl();
    }
  } catch {
    state = "blocked";
  }
  const report = pinReconciliationReport(state);
  console.log(report.line);
  process.exitCode = report.exitCode;
}
