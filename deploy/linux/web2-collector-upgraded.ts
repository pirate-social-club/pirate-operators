/** An installation after one or more finished updates. The updater's own check
 * decides whether the present one is finished. This adds what that check leaves
 * out: no version outside the present chain of updates was ever open to anybody.
 * It reads only. Whatever it cannot verify keeps collection closed. */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { canonical } from "../../packages/community/common.ts";
import { nativeCanonical } from "../../packages/community/native-business-binding.ts";
import { RESTORE_COMPLETED } from "../../services/linux-discussion-policy.ts";
import { recordedLifetime, type ContainerInstance } from "./container-lifetime.ts";
import { canonicalDigest, verifyRecord, type SignedRecord } from "./installed-records.ts";
import { readFileNow } from "./private-files-now.ts";
import type { Web2LaunchConfiguration } from "./web2-launch.ts";
import type { Web2InstallationHostInputs } from "./web2-local-installation.ts";
import type { Web2InstallPlan } from "./web2-profile-authority.ts";
import { checkRecoveryHistory } from "./web2-renewal-host.ts";
import type { VerifiedCompletedWeb2Upgrade } from "./web2-state-preserving-upgrade.ts";

const COMPLETED = "web2-upgrade-completed.json", UPGRADE = "web2-upgrade.json", ORIGINAL_NATIVE = "web2-original-native.json";
const PREDECESSOR = /^web2-upgrade-predecessor-[0-9a-f]{64}\.json$/;
interface Places { planDirectory: string; maintenanceDirectory: string }

export interface CollectorUpgrade {
  active: NonNullable<Web2InstallationHostInputs["activeUpgrade"]>;
  /** Exactly the two texts that the launcher hands to the application. */
  original: string;
  text: string;
}

/** The records of finished updates in the plan directory. An attempt that was
 * rolled back leaves a predecessor too. A restore's receipt is another state. */
export const upgradedRecords = (plans: string[]) =>
  [COMPLETED, UPGRADE, ORIGINAL_NATIVE].every(name => plans.includes(name)) && !plans.includes(RESTORE_COMPLETED)
    ? [COMPLETED, UPGRADE, ORIGINAL_NATIVE, ...plans.filter(name => PREDECESSOR.test(name)).sort()] : [];

/** All that `verifyUpgraded` looks at beside the launch file and the plan, in one turn. */
function snapshot({ planDirectory, maintenanceDirectory }: Places, records: readonly string[]) {
  const backups = join(maintenanceDirectory, "backups"), opened = join(backups, "upgrade-opened");
  const pin = join(backups, "restore-pin"), pins = readdirSync(backups).includes("restore-pin") ? readdirSync(pin) : [];
  const read = (directory: string, names: readonly string[]) =>
    names.map(name => [name, readFileNow(join(directory, name), 16 * 1024 ** 2).toString()] as const);
  return { records: read(planDirectory, records), opened: read(opened, readdirSync(opened).sort()), pins: read(pin, pins.sort()) };
}
export const upgradedBytes = (places: Places, records: readonly string[]) => [Buffer.from(JSON.stringify(snapshot(places, records)))];

/** Returns the texts it verified and the update, nothing if a version that is
 * not part of the present one was open, and throws for everything else. */
export async function verifyUpgraded(places: Places, completedUpgrade: () => Promise<VerifiedCompletedWeb2Upgrade | null>,
  record: SignedRecord<Web2InstallPlan>, launch: Web2LaunchConfiguration, applied: string[], records: readonly string[],
): Promise<{ texts: string; upgrade: CollectorUpgrade } | undefined> {
  const refuse = (): never => { throw Error("upgrade_not_verified"); };
  const now = snapshot(places, records), text = JSON.stringify(now), saved = new Map(now.records);
  const verified = await completedUpgrade() ?? refuse(), { completed, upgrade, originalNative } = verified;
  for (const [name, value] of [[COMPLETED, completed], [UPGRADE, upgrade], [ORIGINAL_NATIVE, originalNative]] as const)
    if (canonicalDigest(JSON.parse(saved.get(name)!)) !== canonicalDigest(value)) refuse();
  if (canonicalDigest(launch) !== canonicalDigest(verified.launch) || canonicalDigest(record) !== canonicalDigest(originalNative.record)) refuse();

  const { installationId, durableScope, originalDigest, generation } = completed;
  const chain = await checkRecoveryHistory({ bindingDirectory: places.planDirectory, installationId, generation,
    graph: verifyRecord(launch.release, launch.trust).graph }, records.filter(name => PREDECESSOR.test(name)));
  // Each update writes its marker as soon as anybody can open the new version.
  // One more than the chain has is a version that was open and then given up.
  const markers = new Map(chain.map(hop => ["web2-upgrade-opened-" + hop.upgradeDigest + ".json", {
    schema: "pirate.web2-upgrade-opened/1", installationId, durableScope, originalDigest, previousGeneration: hop.previousGeneration,
    generation: hop.generation, upgradeDigest: hop.upgradeDigest, priorPolicyDigest: hop.priorPolicyDigest,
    successorPolicyDigest: hop.successorPolicyDigest }]));
  if (now.opened.some(([name]) => !markers.has(name))) return;
  if (now.opened.length !== markers.size) refuse();
  for (const [name, marker] of now.opened) {
    const { openedAt, ...rest } = JSON.parse(marker) as { openedAt?: unknown };
    if (typeof openedAt !== "string" || !Number.isFinite(Date.parse(openedAt)) || canonical(rest) !== canonical(markers.get(name))) refuse();
  }
  // A restore before one of these updates leaves its pin, which that update cleared.
  for (const [name, value] of now.pins) {
    const pin = JSON.parse(value) as Record<string, unknown>;
    if (name !== "web2-restore-current.json" || pin.schema !== "pirate.web2-restore-pin/1" || pin.state !== "cleared" ||
        pin.installationId !== installationId || pin.durableScope !== durableScope || pin.originalDigest !== originalDigest ||
        !chain.some(hop => hop.generation === pin.clearedAtGeneration && hop.upgradeDigest === pin.clearedByUpgradeDigest)) refuse();
  }
  // The applied receipts are compared with what runs. Here only that the update means the same container.
  const started = completed.activationPin?.successorContainers;
  if (started) for (const receipt of applied) {
    const { containers } = JSON.parse(receipt) as { containers: ContainerInstance[] };
    if (!recordedLifetime(started, containers) && !recordedLifetime(containers, started)) refuse();
  }
  if (JSON.stringify(snapshot(places, records)) !== text) refuse();
  return { texts: text, upgrade: { original: nativeCanonical(originalNative) + "\n", text: nativeCanonical(upgrade) + "\n",
    active: { upgrade, upgradeDigest: verified.upgradeDigest, originalNativeDigest: verified.originalNativeDigest } } };
}
