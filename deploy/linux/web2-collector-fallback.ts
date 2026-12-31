/** A first installation that an update has left again, in one of two ways.
 * Either the new version failed while it started, nobody could open it, and the
 * updater restored the old one: two records stay for good. Or the update ended
 * before the new version was started and was rolled back: only the original
 * stays. This reads only. Whatever it cannot verify keeps collection closed. */
import { fstatSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { nativeDigest } from "../../packages/community/native-business-binding.ts";
import type { Web2NativeOriginal } from "../../packages/community/web2-native-business-binding.ts";
import { RESTORE_COMPLETED, verifyUnopenedRestoreReceipt } from "../../services/linux-discussion-policy.ts";
import { canonicalDigest, readPrivateBytes, readPrivateText, verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import { readFileNow, withFileNow } from "./private-files-now.ts";
import type { Web2LaunchConfiguration } from "./web2-launch.ts";
import type { Web2InstallPlan } from "./web2-profile-authority.ts";
import { verifyHostRestoreEvidenceOnHost } from "./web2-state-preserving-upgrade.ts";

const ORIGINAL_NATIVE = "web2-original-native.json";
interface Places { planDirectory: string; maintenanceDirectory: string }

/** The records of both ways in the plan directory. A receipt never stands alone.
 * The updater writes the original under its journal, which it removes last. */
const FALLBACK_RECORDS: readonly string[] = [ORIGINAL_NATIVE, RESTORE_COMPLETED];
export const fallbackRecords = (plans: string[]) =>
  plans.includes(ORIGINAL_NATIVE) ? FALLBACK_RECORDS.filter(name => plans.includes(name)) : [];
const restored = (records: readonly string[]) => records.includes(RESTORE_COMPLETED);

/** What no rollback leaves. Without its receipt a restore looks like one, also
 * a restore after the new version was open, but its pin and marker remain. */
function laterEvidence(backups: string) {
  const present = readdirSync(backups);
  return ["restore-pin", "upgrade-opened"].map(name => present.includes(name) ? readdirSync(join(backups, name)) : []);
}

/** All that `verifyFallback` looks at, in one turn. The records and the pin are
 * read. The updater never writes to its archive again, and that can be as
 * large as the list of stored files, so its files count by their identity: a
 * write, a replacement or a removal changes it. */
export function fallbackBytes({ planDirectory, maintenanceDirectory }: Places, records: readonly string[]): Buffer[] {
  const backups = join(maintenanceDirectory, "backups");
  if (!restored(records)) return [readFileNow(join(planDirectory, ORIGINAL_NATIVE), Infinity),
    Buffer.from(JSON.stringify(laterEvidence(backups)))];
  const pin = readFileNow(join(backups, "restore-pin", "web2-restore-current.json"));
  const { backupManifestPath, preservedSuccessorDir } = JSON.parse(pin.toString()) as Record<string, string>;
  const archive = [
    backupManifestPath!, join(dirname(backupManifestPath!), "control-files", "web2Launch.json"),
    ...["web2-preserved-successor.json", "control-files/web2-upgrade.json", "control-files/web2-upgrade-journal.json"]
      .map(name => join(preservedSuccessorDir!, name)),
  ].map(path => withFileNow(path, Infinity, file => {
    const { dev, ino, size, mtimeNs, ctimeNs } = fstatSync(file, { bigint: true });
    return [dev, ino, size, mtimeNs, ctimeNs].join();
  }));
  // A version that was opened to anybody has its marker here.
  const [, opened] = laterEvidence(backups);
  return [pin, ...FALLBACK_RECORDS.map(name => readFileNow(join(planDirectory, name), Infinity)),
    Buffer.from(JSON.stringify([archive, opened]))];
}

/** The checks of the launcher and of the next update, on the same records.
 * Returns the exact text of each, nothing if the new version may have been open,
 * and throws for everything it cannot verify. */
export async function verifyFallback({ planDirectory, maintenanceDirectory, trust }: Places & { trust: TrustAnchor },
  record: SignedRecord<Web2InstallPlan>, launch: Web2LaunchConfiguration, records: readonly string[]): Promise<string[] | undefined> {
  const plan = verifyRecord(record, trust), { durableScope } = verifyRecord(launch.release, trust).graph;
  const errorCode = "restore_not_verified", backups = join(maintenanceDirectory, "backups");
  const original: Web2NativeOriginal = { schema: "pirate.web2-native-application-original/1",
    record, release: launch.applicationRelease, trust, durableScope };
  const originalDigest = nativeDigest(original), native = await readPrivateText(join(planDirectory, ORIGINAL_NATIVE), 16 * 1024 ** 2);
  if (nativeDigest(JSON.parse(native)) !== originalDigest) throw Error(errorCode);
  if (!restored(records)) {
    if (launch.minimumGeneration !== 1 || launch.upgradeDigest !== undefined || laterEvidence(backups).flat().length) throw Error(errorCode);
    return [native];
  }
  const rawReceiptBytes = await readPrivateBytes(join(planDirectory, RESTORE_COMPLETED), Infinity), receipt = rawReceiptBytes.toString("utf8");
  // Only the updater knows that it kept the site closed, and only then says so.
  if ((JSON.parse(receipt) as { successorNeverOpened?: unknown }).successorNeverOpened !== true) return;
  const verified = await verifyUnopenedRestoreReceipt(receipt, { installationId: plan.installationId, durableScope, original, originalDigest,
    originalPlanDigest: canonicalDigest(plan), generation: 1, launchDigest: canonicalDigest(launch), code: errorCode, status: 409 });
  await verifyHostRestoreEvidenceOnHost({ maintenanceDirectory, planDirectory, verified, rawReceiptBytes, errorCode });
  return [native, receipt];
}
