/** A first installation that an update has left again. The new version failed
 * while it started, nobody could open it, and the updater restored the old one.
 * Two records stay beside the installation for good, and this verifies both.
 * It reads only. Whatever it cannot verify keeps collection closed. */
import { fstatSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { nativeCanonical, nativeDigest } from "../../packages/community/native-business-binding.ts";
import { web2NativeOriginal, type Web2NativeOriginal } from "../../packages/community/web2-native-business-binding.ts";
import { RESTORE_COMPLETED, verifyUnopenedRestoreReceipt } from "../../services/linux-discussion-policy.ts";
import { canonicalDigest, readPrivateBytes, readPrivateText, verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import { readFileNow, withFileNow } from "./private-files-now.ts";
import type { Web2LaunchConfiguration } from "./web2-launch.ts";
import type { Web2InstallPlan } from "./web2-profile-authority.ts";
import { verifyHostRestoreEvidenceOnHost } from "./web2-state-preserving-upgrade.ts";

const ORIGINAL_NATIVE = "web2-original-native.json";
interface Places { planDirectory: string; maintenanceDirectory: string }

/** What a finished restore leaves in the plan directory. The original alone
 * also follows a rollback, which leaves no receipt and is not supported. */
export const FALLBACK_RECORDS: readonly string[] = [ORIGINAL_NATIVE, RESTORE_COMPLETED];
export const fellBack = (plans: string[]) => FALLBACK_RECORDS.every(name => plans.includes(name));

/** All that `verifyFallback` looks at, in one turn. The two records and the pin
 * are read. The updater never writes to its archive again, and that can be as
 * large as the list of stored files, so its files count by their identity: a
 * write, a replacement or a removal changes it. */
export function fallbackBytes({ planDirectory, maintenanceDirectory }: Places): Buffer[] {
  const backups = join(maintenanceDirectory, "backups");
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
  const opened = readdirSync(backups).includes("upgrade-opened") ? readdirSync(join(backups, "upgrade-opened")) : [];
  return [pin, ...FALLBACK_RECORDS.map(name => readFileNow(join(planDirectory, name), Infinity)),
    Buffer.from(JSON.stringify([archive, opened]))];
}

/** The checks of the launcher and of the next update, on the same records.
 * Returns the exact text of both, nothing if the new version may have been
 * open, and throws for everything it cannot verify. */
export async function verifyFallback({ planDirectory, maintenanceDirectory, trust }: Places & { trust: TrustAnchor },
  record: SignedRecord<Web2InstallPlan>, launch: Web2LaunchConfiguration): Promise<string[] | undefined> {
  const plan = verifyRecord(record, trust), { durableScope } = verifyRecord(launch.release, trust).graph;
  const rawReceiptBytes = await readPrivateBytes(join(planDirectory, RESTORE_COMPLETED), Infinity);
  const receipt = rawReceiptBytes.toString("utf8"), errorCode = "restore_not_verified";
  // Only the updater knows that it kept the site closed, and only then says so.
  if ((JSON.parse(receipt) as { successorNeverOpened?: unknown }).successorNeverOpened !== true) return;
  const original: Web2NativeOriginal = { schema: "pirate.web2-native-application-original/1",
    record, release: launch.applicationRelease, trust, durableScope };
  const originalDigest = nativeDigest(original), native = await readPrivateText(join(planDirectory, ORIGINAL_NATIVE));
  if (nativeDigest(await web2NativeOriginal(nativeCanonical(JSON.parse(native)))) !== originalDigest) throw Error(errorCode);
  const verified = await verifyUnopenedRestoreReceipt(receipt, { installationId: plan.installationId, durableScope, original, originalDigest,
    originalPlanDigest: canonicalDigest(plan), generation: 1, launchDigest: canonicalDigest(launch), code: errorCode, status: 409 });
  await verifyHostRestoreEvidenceOnHost({ maintenanceDirectory, planDirectory, verified, rawReceiptBytes, errorCode });
  return [native, receipt];
}
