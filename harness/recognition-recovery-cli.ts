// Inspects, and after review resolves or repairs, the song holding a shared
// recognition gate. See docs/self-hosting/recognition-recovery.md for its limits.
import { parseArgs } from "node:util";
import { CommunityError, hashJson, insist } from "../packages/community/common.ts";
import type { ProviderTransport } from "../packages/moderation/provider-http.ts";
import { adoptCatalogFile, readbackCatalog } from "../packages/recognition/catalog-adoption.ts";
import { acrCatalog } from "../packages/recognition/catalog-provider.ts";
import type { RecognitionCatalog } from "../packages/recognition/model.ts";
import { inspectRecognition, resolveRecognition } from "../packages/recognition/operator-recovery.ts";
import { managedDigest } from "../packages/release/managed-publishing-admission.ts";
import { readPrivateJSON } from "../deploy/linux/installed-records.ts";
import { cloud } from "./managed-install-cloud.ts";
import type { InstallConfig } from "./managed-install.ts";
import { loadManagedWeb2Package, originalDeployReceipt, originalReadback, requireSameDeployment, verifyManagedWeb2DeploymentReadback,
  type LoadedManagedWeb2Package } from "./managed-web2-operations.ts";

type Installation = { profile: { namespace: string; sha256: string }; journal: LoadedManagedWeb2Package["recognition"]["journal"] };
type Reviewed = { reservation?: string; evidence?: string };
/** Reading takes no reviewed values. Changing takes exactly what was reviewed. */
const actions: ReadonlyMap<string, { changes: boolean; listing: boolean }> = new Map([
  ["recognition-inspect", { changes: false, listing: false }],
  ["recognition-resolve", { changes: true, listing: false }],
  ["recognition-readback", { changes: false, listing: true }],
  ["recognition-adopt", { changes: true, listing: true }],
]);
function selected(action: string | undefined, reviewed: Reviewed) {
  const kind = actions.get(action ?? "");
  insist(kind && (kind.changes ? reviewed.reservation && reviewed.evidence : reviewed.reservation === undefined && reviewed.evidence === undefined),
    "recognition_recovery_arguments_required");
  return kind;
}

/** Runs one action against the exact reviewed installation's own database. */
export async function recognitionRecovery(action: string, db: D1Database, { profile, journal }: Installation,
  reviewed: Reviewed, now = Date.now(), catalog?: Pick<RecognitionCatalog, "find">) {
  const { changes, listing } = selected(action, reviewed);
  const { results } = await db.withSession("first-primary").prepare("SELECT * FROM shared_recognition_installation LIMIT 2")
    .all<{ namespace: string; profile_sha256: string; journal_epoch: string; restore_anchor_sha256: string }>();
  const row = results[0];
  insist(results.length === 1 && row!.namespace === profile.namespace && row!.profile_sha256 === profile.sha256 &&
    row!.journal_epoch === journal.epoch && row!.restore_anchor_sha256 === journal.restoreAnchorSha256,
    "recognition_recovery_installation_changed", 409);
  if (listing) insist(catalog, "recognition_recovery_catalog_token_required", 409);
  if (!changes) return { action, inspectedAt: now,
    ...await (listing ? readbackCatalog(db, profile.namespace, catalog!, now) : inspectRecognition(db, profile.namespace, now)) };
  const exact = { reservationId: managedDigest(reviewed.reservation), evidenceSha256: managedDigest(reviewed.evidence) };
  return { action, ranAt: now, ...await (listing ? adoptCatalogFile(db, profile.namespace, catalog!, exact, now)
    : resolveRecognition(db, profile.namespace, exact, now)) };
}

export type OpenInstallation = (config: InstallConfig, action: string, reviewed?: { reservation: string; evidence: string }) => Promise<{ db: D1Database; installation: LoadedManagedWeb2Package["recognition"] }>;
const openInstalled: OpenInstallation = async (config, action, reviewed) => {
  const loaded = await loadManagedWeb2Package(config.packageDir, managedDigest(config.profileHash));
  // The same read-only identity, version, bundle and binding checks as health.
  const live = await cloud(config, action, reviewed).inspect(loaded);
  // An updated Worker counts only when its verified receipt continues the original deploy receipt.
  const receipt = live.workerUpdate && await originalDeployReceipt(config.stateDir, loaded);
  const readback = originalReadback(live.readback, live.workerUpdate, receipt);
  verifyManagedWeb2DeploymentReadback(loaded, readback);
  if (receipt) requireSameDeployment(receipt, readback);
  return { db: live.recognitionDb, installation: loaded.recognition };
};
/** The command itself. Tests replace only the installed service and network. */
export async function recoveryCommand(argv: string[], ports: { open?: OpenInstallation; transport?: ProviderTransport;
  environment?: Record<string, string | undefined>; now?: () => number } = {}) {
  const { values: args } = parseArgs({ args: argv, options: {
    action: { type: "string" }, config: { type: "string" }, commitment: { type: "string" },
    reservation: { type: "string" }, evidence: { type: "string" },
  } });
  const { changes, listing } = selected(args.action, args);
  insist(args.config && args.commitment, "recognition_recovery_arguments_required");
  const config = await readPrivateJSON<InstallConfig>(args.config);
  insist(hashJson(config) === managedDigest(args.commitment), "install_intent_changed", 409);
  const { db, installation } = await (ports.open ?? openInstalled)(config, args.action!,
    changes ? { reservation: args.reservation!, evidence: args.evidence! } : undefined), { binding, profile } = installation;
  const token = (ports.environment ?? process.env).ACRCLOUD_CATALOG_TOKEN;
  // One listing request to the bucket named by the reviewed signed binding.
  const catalog = listing && token ? acrCatalog({ namespace: profile.namespace, origin: binding.catalogOrigin, bucketId: binding.bucketId, token,
    transport: ports.transport, received: async () => {} }) : undefined;
  return recognitionRecovery(args.action!, db, installation, args, (ports.now ?? Date.now)(), catalog);
}

if (import.meta.main) {
  process.umask(0o077);
  recoveryCommand(process.argv.slice(2)).then(result => process.stdout.write(JSON.stringify(result) + "\n")).catch(error => {
    const code = error instanceof CommunityError && /^[a-z0-9_]{1,80}$/.test(error.code) ? error.code : "recognition_recovery_unconfirmed";
    process.stderr.write(JSON.stringify({ error: code }) + "\n");
    process.exitCode = 1;
  });
}
