/** What this server's own files say about a first installation, for the
 * collector. It reads only. A missing, changed or unfinished record is a plain
 * reason to stay closed, and never something to repair here. */
import { readdirSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { hash } from "./backend-state.ts";
import { canonicalDigest, readPrivateText, verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import type { ContainerInstance } from "./container-lifetime.ts";
import { fallbackBytes, fallbackRecords, verifyFallback } from "./web2-collector-fallback.ts";
import { readFileNow } from "./private-files-now.ts";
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
// are not supported here either. The one exception is an update that went back
// before anybody could open it. What it left is verified instead.
const PLAN_HOLDS = [
  "web2-upgrade", "web2-original-native", "web2-restore", "web2-return", "web2-renewal-",
  "web2-publishing-activation-restart", "web2-private-practice-activation-restart",
];

const folders = ({ planDirectory, wizardDirectory, maintenanceDirectory }: CollectorInstallationFiles) =>
  [planDirectory, wizardDirectory, maintenanceDirectory, dirname(maintenanceDirectory)];

function holdsAmong([plans = [], wizard = [], maintenance = [], state = []]: string[][]) {
  const verified = fallbackRecords(plans);
  return [
    ...plans.filter(name => !verified.includes(name) &&
      (PLAN_HOLDS.some(prefix => name.startsWith(prefix)) || /^\.web2-.*\.tmp/.test(name))),
    ...wizard.filter(name => name.startsWith("web2-renewal-")),
    ...maintenance.filter(name => name === "maintenance-guard.json"),
    ...state.filter(name => name === "returned"),
  ].sort();
}

const listed = (files: CollectorInstallationFiles) => Promise.all(folders(files).map(path => path ? readdir(path) : []));

export async function collectorHolds(files: CollectorInstallationFiles): Promise<string[]> {
  return holdsAmong(await listed(files));
}

function recordFiles({ planDirectory, currentAdmissionFile }: CollectorInstallationFiles) {
  const admissionDirectory = dirname(currentAdmissionFile);
  return {
    record: [join(planDirectory, "web2-original.json")],
    intent: [join(planDirectory, "web2-start-intent.json")],
    launch: [join(planDirectory, "web2-launch.json"), 16 * 1024 ** 2],
    admission: [currentAdmissionFile],
    activation: [join(admissionDirectory, "web2-publishing-activation.json")],
    applied: [join(planDirectory, "web2-publishing-activation-applied.json")],
    practice: [join(admissionDirectory, "web2-private-practice-activation.json")],
    practiceApplied: [join(planDirectory, "web2-private-practice-activation-applied.json")],
  } satisfies Record<string, [path: string, maxBytes?: number]>;
}

/** All that `readCollectorInstallation` looks at, in one turn. Equal bytes give
 * the same answer there: it asks no clock and nothing outside these files. */
export function collectorInstallationBytes(files: CollectorInstallationFiles): Buffer[] {
  const names = folders(files).map(path => path ? readdirSync(path) : []), records = fallbackRecords(names[0]!);
  return [Buffer.from(JSON.stringify([holdsAmong(names), records])), ...(records.length ? fallbackBytes(files, records) : []),
    ...Object.values(recordFiles(files)).map(([path, maxBytes]: [string, number?]) => readFileNow(path, maxBytes))];
}

async function required<T>(reason: string, read: Promise<T>): Promise<T> {
  try { return await read; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new CollectorClosed(reason);
    throw error;
  }
}

export async function readCollectorInstallation(files: CollectorInstallationFiles): Promise<CollectorInstallationReading> {
  const { trust } = files, at = recordFiles(files);
  // One listing decides both. A record that is gone after it is a refusal.
  const names = await listed(files);
  if (holdsAmong(names).length) throw new CollectorClosed("operation_unfinished_or_unsupported");
  const texts: string[] = [];
  async function text(reason: string, [path, maxBytes]: [string, number?]) {
    const value = await required(reason, readPrivateText(path, maxBytes));
    if (!value.length) throw new CollectorClosed(reason);
    texts.push(value);
    return value;
  }
  const json = async <T>(...file: Parameters<typeof text>) => JSON.parse(await text(...file)) as T;
  const record = await json<SignedRecord<Web2InstallPlan>>("installation_not_prepared", at.record);
  const plan = verifyRecord(record, trust);
  if (plan.generation !== 1) throw new CollectorClosed("installation_not_first_generation");
  const intent = await json<Record<string, unknown>>("installation_not_started", at.intent);
  if (canonicalDigest(intent) !== canonicalDigest({ planId: plan.planId, planDigest: canonicalDigest(plan),
    targetDigest: plan.targetDigest, installationId: plan.installationId }))
    throw new CollectorClosed("start_intent_changed");
  const launch = await json<Web2LaunchConfiguration>("installation_not_launched", at.launch);
  const records = fallbackRecords(names[0]!);
  if (records.length) {
    const fallback = await verifyFallback(files, record, launch, records)
      .catch(cause => { throw new CollectorClosed("restore_not_verified", { cause }); });
    if (!fallback) throw new CollectorClosed("new_version_may_have_opened");
    texts.push(...fallback);
  }
  const reading = {
    record,
    launch,
    admission: await json<SignedRecord<Web2HostAdmission>>("admission_missing", at.admission),
    activation: await text("publishing_not_activated", at.activation),
    applied: await text("publishing_not_applied", at.applied),
    practice: {
      text: await text("practice_not_activated", at.practice),
      applied: await text("practice_not_applied", at.practiceApplied),
    },
  };
  return { ...reading, bytes: hash(JSON.stringify(texts)) };
}
