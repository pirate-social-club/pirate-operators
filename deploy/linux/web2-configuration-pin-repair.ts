import { join } from "node:path";
import type { Address, Hex } from "viem";
import { bytes32, canonical, hashJson, insist } from "../../packages/community/common.ts";
import { parsePlan } from "../../packages/community/hosted-enrollment.ts";
import { preparePin, type IpfsTransport } from "../../packages/community/ipfs.ts";
import { address, ipfsUri } from "../../packages/community/manifest-core.ts";
import {
  validateWeb2Configuration,
  type Web2CommunityConfig,
} from "../../packages/community/web2-config-manifest.ts";
import {
  parseWeb2ProfileDocument,
  type Web2DirectoryProfile,
} from "../../packages/community/web2-directory.ts";
import {
  web2PrivatePracticeActivationBody,
  type Web2PrivatePracticeActivation,
} from "../../packages/community/web2-private-practice-activation.ts";
import { prepareWeb2Registration } from "../../packages/community/web2-registration-chain.ts";
import type { OperationLease } from "./backend-state.ts";
import type { CommunityMediaStorage } from "./community-media-storage.ts";
import {
  readPrivateJSON,
  readPrivateText,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "./installed-records.ts";
import { openWeb2ConfigurationPins } from "./web2-configuration-pins.ts";
import {
  web2PrivatePracticeRevisionBinding,
  type Web2PrivatePracticePolicySelection,
} from "./web2-private-practice-release.ts";
import type { Web2InstallPlan } from "./web2-profile-authority.ts";

interface ConfigurationDocument {
  operationId: Hex;
  uri: string;
  bytes: Uint8Array;
  sha256: Hex;
}

interface Rev1Document {
  doc: ConfigurationDocument;
  config: Web2CommunityConfig;
  profile: Web2DirectoryProfile;
  registered: boolean;
}

interface Rev2Source {
  learningRecords: Address;
  communityId?: Hex;
  configurationUri?: string;
  configurationSha256?: Hex;
}

async function readOptionalPrivateJson<T>(path: string): Promise<T | null> {
  try {
    return await readPrivateJSON<T>(path);
  } catch {
    return null;
  }
}

type OriginalPlanState =
  | { state: "present"; plan: Web2InstallPlan }
  | { state: "missing" }
  | { state: "unreadable" };

async function loadOriginalPlan(input: {
  originalPlan?: Web2InstallPlan;
  planDirectory?: string;
  trust?: TrustAnchor;
}): Promise<OriginalPlanState> {
  if (input.originalPlan) return { state: "present", plan: input.originalPlan };
  if (!input.planDirectory || !input.trust) return { state: "missing" };
  let record: SignedRecord<Web2InstallPlan>;
  try {
    record = await readPrivateJSON<SignedRecord<Web2InstallPlan>>(
      join(input.planDirectory, "web2-original.json"),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT")
      return { state: "missing" };
    return { state: "unreadable" };
  }
  try {
    return { state: "present", plan: verifyRecord(record, input.trust) };
  } catch {
    return { state: "unreadable" };
  }
}

async function buildRev1(
  wizardDirectory: string,
  originalPlanState: OriginalPlanState,
): Promise<Rev1Document | null> {
  if (originalPlanState.state === "unreadable") return null;
  if (originalPlanState.state === "present") {
    const originalPlan = originalPlanState.plan;
    try {
      const profile = parseWeb2ProfileDocument(originalPlan.draft.deployment.directoryProfile);
      const plan = prepareWeb2Registration(
        profile,
        originalPlan.draft.configuration,
        originalPlan.draft.enrollment.configurationUri,
        originalPlan.registrationAuthority.registrar,
        BigInt(originalPlan.registrationAuthority.registrarRevision),
      );
      const bytes = new TextEncoder().encode(canonical(plan.config));
      const sha256 = hashJson(plan.config);
      const prepared = await preparePin(bytes, "application/json");
      if (prepared.uri === plan.uri && prepared.sha256 === sha256) {
        return {
          doc: { operationId: plan.commitment, uri: plan.uri, bytes, sha256 },
          config: plan.config,
          profile: plan.profile,
          registered: true,
        };
      }
    } catch {
      return null;
    }
    return null;
  }
  const wizardJournal = await readOptionalPrivateJson<{
    schema?: unknown;
    enrollment?: unknown;
    plan?: unknown;
  }>(join(wizardDirectory, "web2-wizard-original.json"));
  if (
    wizardJournal?.schema === "pirate.web2-wizard-original/1" &&
    wizardJournal.plan &&
    typeof wizardJournal.plan === "object"
  ) {
    try {
      const plan = parsePlan(wizardJournal.plan);
      const bytes = new TextEncoder().encode(canonical(plan.config));
      const sha256 = hashJson(plan.config);
      const prepared = await preparePin(bytes, "application/json");
      if (prepared.uri === plan.uri && prepared.sha256 === sha256) {
        return {
          doc: { operationId: plan.commitment, uri: plan.uri, bytes, sha256 },
          config: plan.config,
          profile: plan.profile,
          registered: Boolean(wizardJournal.enrollment),
        };
      }
    } catch {
      return null;
    }
  }
  return null;
}

async function resolveRev2Source(
  wizardDirectory: string,
  originalPlan: Web2InstallPlan | null,
  input: {
    activePrivatePractice?: Web2PrivatePracticeActivation;
    privatePracticeActivationFile?: string;
    privatePracticePolicy?: Web2PrivatePracticePolicySelection;
    trust?: TrustAnchor;
  },
): Promise<Rev2Source | null> {
  if (input.activePrivatePractice?.configurationRevision === 2) {
    return {
      learningRecords: input.activePrivatePractice.learningRecords,
      communityId: input.activePrivatePractice.communityId,
      configurationUri: input.activePrivatePractice.configurationUri,
      configurationSha256: input.activePrivatePractice.configurationSha256,
    };
  }
  if (input.privatePracticeActivationFile && input.trust && originalPlan) {
    try {
      const raw = await readPrivateText(input.privatePracticeActivationFile);
      if (raw.length > 0) {
        const verified = web2PrivatePracticeActivationBody(
          verifyRecord(JSON.parse(raw) as SignedRecord<unknown>, input.trust),
          originalPlan,
        );
        if (verified.configurationRevision === 2) {
          return {
            learningRecords: verified.learningRecords,
            communityId: verified.communityId,
            configurationUri: verified.configurationUri,
            configurationSha256: verified.configurationSha256,
          };
        }
      }
    } catch {
      // Fall through to wizard sidecar or policy.
    }
  }
  const sidecar = await readOptionalPrivateJson<{
    schema?: unknown;
    configurationRevision?: unknown;
    communityId?: unknown;
    learningRecords?: unknown;
    configurationUri?: unknown;
    configurationSha256?: unknown;
  }>(join(wizardDirectory, "web2-activation-sidecar.json"));
  if (
    sidecar?.schema === "pirate.web2-activation-sidecar/1" &&
    sidecar.configurationRevision === 2
  ) {
    try {
      return {
        learningRecords: address(sidecar.learningRecords),
        communityId: bytes32(sidecar.communityId),
        configurationUri: ipfsUri(sidecar.configurationUri),
        configurationSha256: bytes32(sidecar.configurationSha256),
      };
    } catch {
      // Fall through to policy.
    }
  }
  if (input.privatePracticePolicy) {
    try {
      const binding = web2PrivatePracticeRevisionBinding(input.privatePracticePolicy);
      if (binding.configurationRevision === 2) {
        return { learningRecords: binding.learningContract };
      }
    } catch {
      return null;
    }
  }
  return null;
}

async function buildRev2(
  rev1: Rev1Document,
  source: Rev2Source,
): Promise<ConfigurationDocument | null> {
  try {
    const rev2Config = validateWeb2Configuration(
      {
        ...structuredClone(rev1.config),
        configurationRevision: 2,
        learningRecords: address(source.learningRecords),
      },
      rev1.profile,
    );
    const bytes = new TextEncoder().encode(canonical(rev2Config));
    const sha256 = hashJson(rev2Config);
    const prepared = await preparePin(bytes, "application/json");
    if (source.configurationUri && prepared.uri !== source.configurationUri) return null;
    if (
      source.configurationSha256 &&
      sha256 !== source.configurationSha256.toLowerCase()
    )
      return null;
    if (
      source.communityId &&
      rev2Config.communityId.toLowerCase() !== source.communityId.toLowerCase()
    )
      return null;
    const operationId = hashJson({
      schema: "pirate.web2-activation-rev2-pin/1",
      communityId: rev2Config.communityId,
      sha256,
    });
    return { operationId, uri: prepared.uri, bytes, sha256 };
  } catch {
    return null;
  }
}

/** Ensures every reconstructible configuration file (rev 1, and rev 2 when
 * present) is held by the active storage generation. Already-confirmed rows at
 * the active generation return immediately without contacting Filebase; missing
 * files are uploaded to the active bucket without sending anything twice where
 * already held and without deleting anything. */
export async function repairWeb2ConfigurationPins(input: {
  wizardDirectory: string;
  vault: CommunityMediaStorage;
  lease: OperationLease;
  installationId: string;
  send?: IpfsTransport;
  planDirectory?: string;
  privatePracticeActivationFile?: string;
  trust?: TrustAnchor;
  originalPlan?: Web2InstallPlan;
  activePrivatePractice?: Web2PrivatePracticeActivation;
  privatePracticePolicy?: Web2PrivatePracticePolicySelection;
}): Promise<{ checked: number; repaired: number }> {
  const active = await input.vault.activeGeneration();
  if (active === null) return { checked: 0, repaired: 0 };

  // An "unavailable" observation means nobody knew whether Filebase was up;
  // probe once on startup even when configuration pins are already confirmed.
  // Replace key stages these documents under the new number. A probe
  // cannot make the overlapping generation safe for a startup repair.
  if ((await input.vault.recheckIfUnavailable()).status?.needsResave)
    return { checked: 0, repaired: 0 };

  const originalPlanState = await loadOriginalPlan(input);
  const rev1 = await buildRev1(input.wizardDirectory, originalPlanState);
  if (!rev1) return { checked: 0, repaired: 0 };

  const docs: ConfigurationDocument[] = [rev1.doc];
  const originalPlan = originalPlanState.state === "present" ? originalPlanState.plan : null;
  const rev2Source = await resolveRev2Source(input.wizardDirectory, originalPlan, input);
  if (rev2Source) {
    const rev2 = await buildRev2(rev1, rev2Source);
    if (rev2) docs.push(rev2);
  }

  const pins = await openWeb2ConfigurationPins({
    stateRoot: input.wizardDirectory,
    vault: input.vault,
    lease: input.lease,
    installationId: input.installationId,
    ...(input.send ? { send: input.send } : {}),
  });
  try {
    const needed: Array<{ doc: ConfigurationDocument; checkBeforeAdd: boolean }> = [];
    for (const doc of docs) {
      const row = await pins.journal(doc.operationId);
      if (row === null && !rev1.registered) continue;
      if (row?.state === "confirmed" && row.result && row.generation === active) continue;
      needed.push({ doc, checkBeforeAdd: row === null || row.state === "prepared" });
    }
    if (!needed.length) return { checked: docs.length, repaired: 0 };

    const status = await input.vault.status();
    if (!status) return { checked: docs.length, repaired: 0 };
    if (status.observation.outcome !== "ok") {
      if (status.observation.outcome === "unavailable") {
        const rechecked = await input.vault.recheckIfUnavailable();
        insist(
          rechecked.status?.observation.outcome === "ok",
          "community_storage_access_unconfirmed",
          503,
        );
      } else {
        const rechecked = await input.vault.recheckActive();
        insist(rechecked.state === "ok", "community_storage_access_unconfirmed", 503);
      }
    }

    let repaired = 0;
    for (const { doc, checkBeforeAdd } of needed) {
      await pins.pin({ ...doc, ...(checkBeforeAdd ? { checkBeforeAdd: true } : {}) });
      repaired++;
    }
    return { checked: docs.length, repaired };
  } finally {
    await pins.close();
  }
}
