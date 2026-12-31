/** What this server's own files say about a first installation, for the
 * collector. It reads only. A missing, changed or unfinished record is a plain
 * reason to stay closed, and never something to repair here. */
import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { hash } from "./backend-state.ts";
import { canonicalDigest, readPrivateText, verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import type { ContainerInstance } from "./container-lifetime.ts";
import type { Web2LaunchConfiguration } from "./web2-launch.ts";
import type { Web2HostAdmission, Web2InstallPlan } from "./web2-profile-authority.ts";

/** A state in which collection stays closed. The message is the whole report. */
export class CollectorClosed extends Error {}

export interface CollectorInstallationFiles {
  planDirectory: string;
  wizardDirectory?: string;
  maintenanceDirectory: string;
  currentAdmissionFile: string;
  trust: TrustAnchor;
}

export interface CollectorInstallationReading {
  record: SignedRecord<Web2InstallPlan>;
  launch: Web2LaunchConfiguration;
  admission: SignedRecord<Web2HostAdmission>;
  /** The exact bytes on disk. The application was started with these texts. */
  activation: string;
  applied: string;
  practice: { text: string; applied: string };
  /** Names the raw text of every file above, key order and spacing included. */
  bytes: string;
}

/** One running application, as the controller inspected it. */
export interface CollectorApplication {
  running: ContainerInstance[];
  /** Whether those same processes still run. Cheap enough for every poll. */
  alive(): boolean;
}

// By name, so that an unreadable or empty journal still counts. Upgrade, return
// and restore records stay behind after a finished one, and those installations
// are not supported here either.
const PLAN_HOLDS = [
  "web2-upgrade", "web2-original-native", "web2-restore", "web2-return", "web2-renewal-",
  "web2-publishing-activation-restart", "web2-private-practice-activation-restart",
];

export async function collectorHolds(files: CollectorInstallationFiles): Promise<string[]> {
  const { planDirectory, wizardDirectory, maintenanceDirectory } = files;
  const [plans, wizard, maintenance, state] = await Promise.all([
    readdir(planDirectory), wizardDirectory ? readdir(wizardDirectory) : [],
    readdir(maintenanceDirectory), readdir(dirname(maintenanceDirectory)),
  ]);
  return [
    ...plans.filter(name => PLAN_HOLDS.some(prefix => name.startsWith(prefix)) || /^\.web2-.*\.tmp/.test(name)),
    ...wizard.filter(name => name.startsWith("web2-renewal-")),
    ...maintenance.filter(name => name === "maintenance-guard.json"),
    ...state.filter(name => name === "returned"),
  ].sort();
}

async function required<T>(reason: string, read: Promise<T>): Promise<T> {
  try { return await read; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new CollectorClosed(reason);
    throw error;
  }
}

export async function readCollectorInstallation(files: CollectorInstallationFiles): Promise<CollectorInstallationReading> {
  const { planDirectory, currentAdmissionFile, trust } = files;
  const admissionDirectory = dirname(currentAdmissionFile);
  const holds = await collectorHolds(files);
  if (holds.length) throw new CollectorClosed("operation_unfinished_or_unsupported");
  const texts: string[] = [];
  async function text(reason: string, path: string, maxBytes?: number) {
    const value = await required(reason, readPrivateText(path, maxBytes));
    if (!value.length) throw new CollectorClosed(reason);
    texts.push(value);
    return value;
  }
  const json = async <T>(...file: Parameters<typeof text>) => JSON.parse(await text(...file)) as T;
  const record = await json<SignedRecord<Web2InstallPlan>>("installation_not_prepared", join(planDirectory, "web2-original.json"));
  const plan = verifyRecord(record, trust);
  if (plan.generation !== 1) throw new CollectorClosed("installation_not_first_generation");
  const intent = await json<Record<string, unknown>>("installation_not_started", join(planDirectory, "web2-start-intent.json"));
  if (canonicalDigest(intent) !== canonicalDigest({ planId: plan.planId, planDigest: canonicalDigest(plan),
    targetDigest: plan.targetDigest, installationId: plan.installationId }))
    throw new CollectorClosed("start_intent_changed");
  const reading = {
    record,
    launch: await json<Web2LaunchConfiguration>("installation_not_launched", join(planDirectory, "web2-launch.json"), 16 * 1024 ** 2),
    admission: await json<SignedRecord<Web2HostAdmission>>("admission_missing", currentAdmissionFile),
    activation: await text("publishing_not_activated", join(admissionDirectory, "web2-publishing-activation.json")),
    applied: await text("publishing_not_applied", join(planDirectory, "web2-publishing-activation-applied.json")),
    practice: {
      text: await text("practice_not_activated", join(admissionDirectory, "web2-private-practice-activation.json")),
      applied: await text("practice_not_applied", join(planDirectory, "web2-private-practice-activation-applied.json")),
    },
  };
  return { ...reading, bytes: hash(JSON.stringify(texts)) };
}
