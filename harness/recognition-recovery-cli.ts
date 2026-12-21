// Inspects, and after review resolves, the song holding a shared recognition
// gate. See docs/self-hosting/recognition-recovery.md for its limits.
import { parseArgs } from "node:util";
import { CommunityError, hashJson, insist } from "../packages/community/common.ts";
import { inspectRecognition, resolveRecognition } from "../packages/recognition/operator-recovery.ts";
import { managedDigest } from "../packages/release/managed-publishing-admission.ts";
import { readPrivateJSON } from "../deploy/linux/installed-records.ts";
import { cloud } from "./managed-install-cloud.ts";
import type { InstallConfig } from "./managed-install.ts";
import { loadManagedWeb2Package, verifyManagedWeb2DeploymentReadback, type LoadedManagedWeb2Package } from "./managed-web2-operations.ts";

type Installation = { profile: { namespace: string; sha256: string }; journal: LoadedManagedWeb2Package["recognition"]["journal"] };
/** Runs one action against the exact reviewed installation's own database. */
export async function recognitionRecovery(action: string, db: D1Database, { profile, journal }: Installation,
  reviewed: { reservation?: string; evidence?: string }, now = Date.now()) {
  insist(action === "recognition-inspect" || action === "recognition-resolve", "recognition_recovery_arguments_required");
  const { results } = await db.withSession("first-primary").prepare("SELECT * FROM shared_recognition_installation LIMIT 2")
    .all<{ namespace: string; profile_sha256: string; journal_epoch: string; restore_anchor_sha256: string }>();
  const row = results[0];
  insist(results.length === 1 && row!.namespace === profile.namespace && row!.profile_sha256 === profile.sha256 &&
    row!.journal_epoch === journal.epoch && row!.restore_anchor_sha256 === journal.restoreAnchorSha256,
    "recognition_recovery_installation_changed", 409);
  if (action === "recognition-inspect") {
    insist(reviewed.reservation === undefined && reviewed.evidence === undefined, "recognition_recovery_arguments_required");
    return { action, inspectedAt: now, ...await inspectRecognition(db, profile.namespace, now) };
  }
  insist(reviewed.reservation && reviewed.evidence, "recognition_recovery_arguments_required");
  return { action, resolvedAt: now, ...await resolveRecognition(db, profile.namespace,
    { reservationId: managedDigest(reviewed.reservation), evidenceSha256: managedDigest(reviewed.evidence) }, now) };
}

async function main() {
  const { values: args } = parseArgs({ options: {
    action: { type: "string" }, config: { type: "string" }, commitment: { type: "string" },
    reservation: { type: "string" }, evidence: { type: "string" },
  } });
  insist(args.action && args.config && args.commitment, "recognition_recovery_arguments_required");
  const config = await readPrivateJSON<InstallConfig>(args.config);
  insist(hashJson(config) === managedDigest(args.commitment), "install_intent_changed", 409);
  const loaded = await loadManagedWeb2Package(config.packageDir, managedDigest(config.profileHash));
  // The same read-only identity, version, bundle and binding checks as health.
  const live = await cloud(config, args.action).inspect(loaded);
  verifyManagedWeb2DeploymentReadback(loaded, live.readback);
  return recognitionRecovery(args.action, live.recognitionDb, loaded.recognition, args);
}

if (import.meta.main) {
  process.umask(0o077);
  main().then(result => process.stdout.write(JSON.stringify(result) + "\n")).catch(error => {
    const code = error instanceof CommunityError && /^[a-z0-9_]{1,80}$/.test(error.code) ? error.code : "recognition_recovery_unconfirmed";
    process.stderr.write(JSON.stringify({ error: code }) + "\n");
    process.exitCode = 1;
  });
}
