import type { Web2EnrollmentEvidence } from "../deploy/linux/web2-profile-authority.ts";
import type { Web2CollectorGraph } from "../deploy/linux/web2-runtime-binding.ts";

// The host supplies a selected policy and settled evidence. The application
// adds its own bindings. Keep Worker types and peer code out of this module.
export interface SitePins {
  choice: NonNullable<Web2CollectorGraph["recognitionCollector"]>;
  installationId: string;
  planDigest: string;
  originalSha256: string;
  registrationTransaction: string;
  safe: Extract<Web2EnrollmentEvidence, { safeBlock: string }>;
  managedProfileHash: string;
  managedProfileGeneration: number;
  attachmentDigest: string;
  custodyBindingDigest: string;
  selectionDigest: string;
  active?: { configurationRevision: 2; learningRecords: string; digest: string;
    configurationSha256: string; profileHash: string };
}

// Local only. Never accept a verifier, grant or operation result from HTTP.
// The two recipients consume separate decisions for the same held exchange.
export type SiteVerifier = (stage: "startup" | "application", bootId: string, signal: AbortSignal) =>
  Promise<{
    bootId: string; lost: AbortSignal; expiresAt: number; check(): void;
    pins: SitePins; expectedLoaded: string; beforeEnter(): Promise<void>;
  }>;

// Positive field list at every level. The receiver compares the complete line
// byte for byte and uses its own values. No input JSON is parsed or merged.
export function siteStart(appBootId: string, input: SitePins) {
  const { choice, active, safe, installationId, planDigest, originalSha256, registrationTransaction,
    managedProfileHash, managedProfileGeneration, attachmentDigest, custodyBindingDigest, selectionDigest } = input;
  if (!choice || safe.schema !== "pirate.linux-web2-enrollment-evidence/1" ||
      !("safeBlock" in safe) || "includedBlock" in safe) throw Error("collector_unsettled");
  const { generation, targetDigest, expectedLearningRecords, privatePracticeDigest } = choice;
  const { schema, transactionHash, registrationBlock, registrationBlockHash, safeBlock, safeBlockHash,
    observedAt, configurationRevision, configurationSha256 } = safe;
  if (!installationId || !planDigest || !originalSha256 || !registrationTransaction ||
      !managedProfileHash || !Number.isSafeInteger(managedProfileGeneration) || managedProfileGeneration < 1 ||
      !attachmentDigest || !custodyBindingDigest || !selectionDigest || !targetDigest ||
      !Number.isSafeInteger(generation) || generation < 1 || transactionHash !== registrationTransaction ||
      !registrationBlock || !registrationBlockHash || !safeBlock || !safeBlockHash || !observedAt || !configurationSha256)
    throw Error("collector_start_invalid");
  if (configurationRevision === 1) {
    if (active !== undefined || "expectedLearningRecords" in choice || "privatePracticeDigest" in choice ||
        originalSha256 !== "0x" + configurationSha256) throw Error("collector_start_invalid");
  } else if (configurationRevision !== 2 || active?.configurationRevision !== 2 || !expectedLearningRecords ||
      !privatePracticeDigest || active.learningRecords !== expectedLearningRecords || active.digest !== privatePracticeDigest ||
      active.configurationSha256 !== "0x" + configurationSha256 || !active.profileHash) {
    throw Error("collector_start_invalid");
  }
  const installation = {
    choice: { generation, targetDigest, expectedLearningRecords, privatePracticeDigest },
    installationId, planDigest, originalSha256, registrationTransaction,
    safe: { schema, transactionHash, registrationBlock, registrationBlockHash, safeBlock, safeBlockHash,
      observedAt, configurationRevision, configurationSha256 },
    managedProfileHash, managedProfileGeneration, attachmentDigest, custodyBindingDigest, selectionDigest,
    active: active && { configurationRevision: active.configurationRevision, learningRecords: active.learningRecords,
      digest: active.digest, configurationSha256: active.configurationSha256, profileHash: active.profileHash },
  };
  const line = JSON.stringify({ action: "start", appBootId, installation }) + "\n";
  if (line.length > 4096 || !/^[ -~]+\n$/.test(line)) throw Error("collector_start_invalid");
  return line;
}

/** A site's own end and its reason, after every entered call has settled. The
 * other side then stops the stream as usual, and only the receipt for that stop
 * is the proof. */
export const collectorEnded = (reason: string) => JSON.stringify({ status: "ended", reason }) + "\n";
/** Splits that record off a reply. What follows has to be the receipt. */
export function readCollectorEnded(text: string) {
  const found = /^\{"status":"ended","reason":"([a-z0-9_]{1,80})"\}\n/.exec(text);
  return found ? { reason: found[1]!, rest: text.slice(found[0].length) } : { reason: undefined, rest: text };
}
export const collectorReplyLimit = 256;
/** The reason for a 404. Both peers give it before their slot, and only where a
 * boot has no connection for collection. So no exchange of that boot ever began. */
export const collectorNotConnected = "collector_not_connected";
