/** Crash-safe pre-stop verification and post-readback re-attestation of
 * applied publishing and private-practice activation receipts across a
 * state-preserving Web2 upgrade (generation N -> N+1). */
import { randomBytes } from "node:crypto";
import { open, readdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { canonical, CommunityError, insist, object } from "../../packages/community/common.ts";
import type { Web2PrivatePracticeActivation } from "../../packages/community/web2-private-practice-activation.ts";
import {
  hash,
  privateDirectory,
  privateFile,
  syncDirectory,
} from "./backend-state.ts";
import {
  recordedLifetime,
  type ContainerInstance,
} from "./container-lifetime.ts";
import {
  canonicalDigest,
  type SignedRecord,
  type TrustAnchor,
} from "./installed-records.ts";
import { PUBLISHING_CAPABILITY_PROBE_BUDGET_MS } from "./public-ingress.ts";
import type { Web2InstallPlan } from "./web2-profile-authority.ts";
import { readPracticeEvidence } from "./web2-renewal-practice.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";

const unsettled = "web2_upgrade_activation_receipt_unsettled";

export interface Web2UpgradeActivationPin {
  publishingActivationDigest: string;
  priorPublishingReceiptSha256: string;
  privatePracticeActivationDigest?: string;
  priorPrivatePracticeReceiptSha256?: string;
  restartElapsedMs?: number;
  priorContainers: ContainerInstance[];
  successorContainers?: ContainerInstance[];
}

async function optionalPrivateText(
  path: string,
  maxBytes = 256 * 1024,
): Promise<string | null> {
  try {
    const handle = await privateFile(path, maxBytes);
    try {
      return (await handle.readFile()).toString("utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  }
}

async function writeAtomicPrivateText(path: string, text: string) {
  await privateDirectory(dirname(path));
  const temporary = path + ".tmp-" + hash(text + ":" + Date.now()).slice(0, 24);
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(text, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    await syncDirectory(dirname(path));
  } finally {
    await rm(temporary, { force: true });
  }
}

export function extractRunningContainerInstances(
  resources: ReadonlyArray<{
    spec: { key: string };
    actual: {
      Id?: unknown;
      State?: {
        Status?: unknown;
        Running?: unknown;
        Dead?: unknown;
        Restarting?: unknown;
        Paused?: unknown;
        StartedAt?: unknown;
      };
    } | null;
  }>,
  errorCode = unsettled,
): ContainerInstance[] {
  insist(resources.length > 0, errorCode, 409);
  const ids = new Set<string>();
  return resources.map(({ spec, actual }) => {
    insist(actual !== null && typeof actual === "object", errorCode, 409);
    const id = actual.Id;
    const state = actual.State;
    insist(
      typeof id === "string" &&
        /^[a-f0-9]{64}$/.test(id) &&
        !ids.has(id) &&
        state !== undefined &&
        state !== null &&
        state.Status === "running" &&
        state.Running === true &&
        state.Dead === false &&
        state.Restarting === false &&
        state.Paused === false &&
        typeof state.StartedAt === "string" &&
        state.StartedAt.length > 0,
      errorCode,
      409,
    );
    ids.add(id);
    return { key: spec.key, id, startedAt: state.StartedAt as string };
  });
}

function renderPublishingAppliedReceipt(input: {
  originalPlan: Web2InstallPlan;
  publishingActivationDigest: string;
  privatePracticeActivationDigest?: string;
  containers: readonly ContainerInstance[];
}) {
  return (
    canonical({
      schema: "pirate.web2-publishing-activation-applied/1",
      planId: input.originalPlan.planId,
      planDigest: canonicalDigest(input.originalPlan),
      activationDigest: input.publishingActivationDigest,
      ...(input.privatePracticeActivationDigest
        ? {
            privatePracticeActivationDigest:
              input.privatePracticeActivationDigest,
          }
        : {}),
      containers: input.containers,
    }) + "\n"
  );
}

function renderPracticeAppliedReceipt(input: {
  originalPlan: Web2InstallPlan;
  activePrivatePractice: {
    digest: string;
    body: Web2PrivatePracticeActivation;
  };
  publishingActivationDigest?: string;
  restartElapsedMs: number;
  containers: readonly ContainerInstance[];
}) {
  const pp = input.activePrivatePractice.body;
  return (
    canonical({
      schema: "pirate.web2-private-practice-activation-applied/1",
      planId: input.originalPlan.planId,
      planDigest: canonicalDigest(input.originalPlan),
      activationDigest: input.activePrivatePractice.digest,
      configurationRevision: pp.configurationRevision,
      activationTransactionHash: pp.activationTransactionHash,
      learningRecords: pp.learningRecords,
      ...(pp.danceVerdicts !== undefined
        ? { danceVerdicts: pp.danceVerdicts }
        : {}),
      ...(pp.danceOwnerContextExpiresAtSeconds !== undefined
        ? {
            danceOwnerContextExpiresAtSeconds:
              pp.danceOwnerContextExpiresAtSeconds,
          }
        : {}),
      restartElapsedMs: input.restartElapsedMs,
      ...(input.publishingActivationDigest
        ? { publishingActivationDigest: input.publishingActivationDigest }
        : {}),
      containers: input.containers,
    }) + "\n"
  );
}

function parsePublishingOnlyReceipt(
  text: string,
  originalPlan: Web2InstallPlan,
  publishingActivationDigest: string,
  running: readonly ContainerInstance[],
): ContainerInstance[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    insist(false, unsettled, 409);
  }
  const value = object(raw);
  const rows = value.containers;
  insist(
    Array.isArray(rows) &&
      rows.length === running.length &&
      value.privatePracticeActivationDigest === undefined,
    unsettled,
    409,
  );
  const containers = rows.map((row, i) => {
    const parsed = object(row);
    insist(
      parsed.key === running[i]!.key &&
        parsed.id === running[i]!.id &&
        typeof parsed.startedAt === "string" &&
        parsed.startedAt.length > 0,
      unsettled,
      409,
    );
    return {
      key: running[i]!.key,
      id: running[i]!.id,
      startedAt: parsed.startedAt as string,
    };
  });
  insist(
    text ===
      renderPublishingAppliedReceipt({
        originalPlan,
        publishingActivationDigest,
        containers,
      }),
    unsettled,
    409,
  );
  insist(recordedLifetime(containers, running) !== null, unsettled, 409);
  return containers;
}

export async function assertNoInProgressRenewalOrActivationRestart(
  planDirectory: string,
  wizardDirectory?: string,
) {
  const planEntries = await readdir(planDirectory);
  const forbidden = [
    "web2-renewal-cutover",
    "web2-renewal-promotion",
    "web2-publishing-activation-restart",
    "web2-private-practice-activation-restart",
  ];
  for (const name of planEntries) {
    insist(
      !forbidden.some((prefix) => name.startsWith(prefix)) &&
        !/^\.web2-.*\.tmp/.test(name),
      unsettled,
      409,
    );
  }
  if (wizardDirectory) {
    const wizardEntries = await readdir(wizardDirectory);
    for (const name of wizardEntries) {
      insist(
        !name.startsWith("web2-renewal-") && !/^\.web2-.*\.tmp/.test(name),
        unsettled,
        409,
      );
    }
  }
}

export async function hasAppliedActivationReceipts(
  planDirectory: string,
): Promise<boolean> {
  return (
    (await optionalPrivateText(
      join(planDirectory, "web2-publishing-activation-applied.json"),
    )) !== null ||
    (await optionalPrivateText(
      join(planDirectory, "web2-private-practice-activation-applied.json"),
    )) !== null
  );
}

/** Verify existing applied activation receipts (and sidecar when present)
 * before stopping generation N, returning a crash-safe pin for the journal. */
export async function verifyPreStopActivationState(input: {
  planDirectory: string;
  wizardDirectory?: string;
  trust: TrustAnchor;
  priorPolicy: SignedRecord<Web2RuntimeBindingPolicy>;
  originalPlan: Web2InstallPlan;
  publishingActivationDigest?: string;
  activePrivatePractice?: {
    digest: string;
    body: Web2PrivatePracticeActivation;
  };
  running: ContainerInstance[];
}): Promise<Web2UpgradeActivationPin | undefined> {
  await assertNoInProgressRenewalOrActivationRestart(
    input.planDirectory,
    input.wizardDirectory,
  );
  const pubPath = join(
    input.planDirectory,
    "web2-publishing-activation-applied.json",
  );
  const ppPath = join(
    input.planDirectory,
    "web2-private-practice-activation-applied.json",
  );
  const pubText = await optionalPrivateText(pubPath);
  const ppText = await optionalPrivateText(ppPath);

  if (input.activePrivatePractice) {
    insist(
      Boolean(input.publishingActivationDigest) &&
        pubText !== null &&
        ppText !== null,
      unsettled,
      409,
    );
    insist(typeof input.wizardDirectory === "string", unsettled, 409);
    let evidence: Awaited<ReturnType<typeof readPracticeEvidence>>;
    try {
      evidence = await readPracticeEvidence(
        {
          trust: input.trust,
          policy: input.priorPolicy,
          wizardDirectory: input.wizardDirectory!,
        },
        input.originalPlan,
      );
      insist(
        evidence?.pair !== null &&
          evidence?.pair !== undefined &&
          evidence.pair.digest === input.activePrivatePractice.digest,
        unsettled,
        409,
      );
      evidence.pair.verify(
        pubText!,
        input.publishingActivationDigest!,
        input.running,
        false,
      );
      await evidence.stable();
    } catch {
      insist(false, unsettled, 409);
    }
    const sidecarText = await optionalPrivateText(
      join(input.wizardDirectory!, "web2-activation-sidecar.json"),
    );
    insist(sidecarText !== null, unsettled, 409);
    const sidecar = object(JSON.parse(sidecarText!));
    const restartElapsedMs = sidecar.restartElapsedMs;
    insist(
      typeof restartElapsedMs === "number" &&
        Number.isSafeInteger(restartElapsedMs) &&
        restartElapsedMs >= 0,
      unsettled,
      409,
    );
    return {
      publishingActivationDigest: input.publishingActivationDigest!,
      priorPublishingReceiptSha256: hash(pubText!),
      privatePracticeActivationDigest: input.activePrivatePractice.digest,
      priorPrivatePracticeReceiptSha256: hash(ppText!),
      restartElapsedMs,
      priorContainers: input.running.map((row) => ({ ...row })),
    };
  }

  if (input.publishingActivationDigest && pubText !== null) {
    insist(ppText === null, unsettled, 409);
    parsePublishingOnlyReceipt(
      pubText,
      input.originalPlan,
      input.publishingActivationDigest,
      input.running,
    );
    return {
      publishingActivationDigest: input.publishingActivationDigest,
      priorPublishingReceiptSha256: hash(pubText),
      priorContainers: input.running.map((row) => ({ ...row })),
    };
  }

  insist(pubText === null && ppText === null, unsettled, 409);
  return undefined;
}

interface ActivationTransition {
  pin: Web2UpgradeActivationPin;
  planDirectory: string;
  originalPlan: Web2InstallPlan;
  activePrivatePractice?: {
    digest: string;
    body: Web2PrivatePracticeActivation;
  };
  successorRunning: readonly ContainerInstance[];
}

async function inspectActivationTransition(input: ActivationTransition) {
  const { pin, planDirectory, originalPlan, activePrivatePractice } = input;
  // If a prior interrupted attempt already pinned successorContainers in the
  // journal, require the live containers to be that exact lineage (same or
  // later StartedAt of the same container IDs) and keep the pinned containers.
  const targetContainers = pin.successorContainers
    ? (() => {
        insist(
          pin.successorContainers.length === input.successorRunning.length &&
            recordedLifetime(pin.successorContainers, input.successorRunning) !==
              null,
          unsettled,
          409,
        );
        return pin.successorContainers;
      })()
    : input.successorRunning;
  const pubPath = join(planDirectory, "web2-publishing-activation-applied.json");
  const nextPubText = renderPublishingAppliedReceipt({
    originalPlan,
    publishingActivationDigest: pin.publishingActivationDigest,
    privatePracticeActivationDigest: pin.privatePracticeActivationDigest,
    containers: targetContainers,
  });
  const currentPubText = await optionalPrivateText(pubPath);
  insist(
    currentPubText !== null &&
      (hash(currentPubText) === pin.priorPublishingReceiptSha256 ||
        currentPubText === nextPubText),
    unsettled,
    409,
  );

  let nextPracticeText: string | undefined;
  const ppPath = join(
    planDirectory,
    "web2-private-practice-activation-applied.json",
  );
  const currentPracticeText = await optionalPrivateText(ppPath);
  if (pin.privatePracticeActivationDigest) {
    insist(
      activePrivatePractice !== undefined &&
        activePrivatePractice.digest === pin.privatePracticeActivationDigest &&
        pin.priorPrivatePracticeReceiptSha256 !== undefined &&
        typeof pin.restartElapsedMs === "number" &&
        Number.isSafeInteger(pin.restartElapsedMs) &&
        pin.restartElapsedMs >= 0,
      unsettled,
      409,
    );
    nextPracticeText = renderPracticeAppliedReceipt({
      originalPlan,
      activePrivatePractice,
      publishingActivationDigest: pin.publishingActivationDigest,
      restartElapsedMs: pin.restartElapsedMs,
      containers: targetContainers,
    });
    insist(
      currentPracticeText !== null &&
        (hash(currentPracticeText) === pin.priorPrivatePracticeReceiptSha256 ||
          currentPracticeText === nextPracticeText),
      unsettled,
      409,
    );
  } else {
    insist(currentPracticeText === null, unsettled, 409);
  }
  return { targetContainers, pubPath, ppPath, currentPubText, currentPracticeText,
    nextPubText, nextPracticeText };
}

/** Recover either side of each atomic receipt write while Stage 5 is incomplete.
 * The archived prior pin and journal fix both possible payloads independently. */
export async function pinInterruptedActivation(input: ActivationTransition & {
  priorPolicy: SignedRecord<Web2RuntimeBindingPolicy>;
  trust: TrustAnchor;
  wizardDirectory?: string;
}): Promise<Web2UpgradeActivationPin> {
  const { successorContainers, ...prior } = input.pin;
  insist(successorContainers?.length, unsettled, 409);
  if (prior.privatePracticeActivationDigest) {
    const { wizardDirectory, trust, priorPolicy } = input;
    insist(wizardDirectory, unsettled, 409);
    try {
      const evidence = await readPracticeEvidence(
        { trust, policy: priorPolicy, wizardDirectory }, input.originalPlan,
      );
      insist(evidence?.pair?.digest === prior.privatePracticeActivationDigest, unsettled, 409);
      const text = await optionalPrivateText(join(wizardDirectory, "web2-activation-sidecar.json"));
      insist(text && object(JSON.parse(text)).restartElapsedMs === prior.restartElapsedMs, unsettled, 409);
      await evidence.stable();
    } catch {
      insist(false, unsettled, 409);
    }
  }
  return pinAppliedReceipts(input);
}

/** Pin what both applied receipts say now, each on either side of its write. */
export async function pinAppliedReceipts(input: ActivationTransition): Promise<Web2UpgradeActivationPin> {
  const { successorContainers: _, ...prior } = input.pin;
  const { currentPubText, currentPracticeText } = await inspectActivationTransition(input);
  return {
    ...prior,
    priorPublishingReceiptSha256: hash(currentPubText),
    ...(currentPracticeText !== null
      ? { priorPrivatePracticeReceiptSha256: hash(currentPracticeText) } : {}),
  };
}

/** Re-attest only after checking both applied receipts. */
export async function reattestAppliedActivationReceipts(
  input: ActivationTransition,
): Promise<Web2UpgradeActivationPin> {
  const { pin } = input;
  const { targetContainers, pubPath, ppPath, currentPubText, currentPracticeText,
    nextPubText, nextPracticeText } = await inspectActivationTransition(input);
  if (currentPubText !== nextPubText) {
    await writeAtomicPrivateText(pubPath, nextPubText);
  }
  if (nextPracticeText !== undefined) {
    if (currentPracticeText !== nextPracticeText) {
      await writeAtomicPrivateText(ppPath, nextPracticeText);
    }
  }
  return {
    ...pin,
    successorContainers: targetContainers.map((row) => ({ ...row })),
  };
}

/** Verify completed-receipt replay against the pinned successor container
 * instances and on-disk applied receipts so replay never blesses unrelated
 * container replacements or partially rewritten receipts, while still
 * preserving legitimate post-upgrade publishing renewals on the same containers. */
export async function verifyCompletedActivationReattestation(input: {
  pin: Web2UpgradeActivationPin;
  planDirectory: string;
  wizardDirectory?: string;
  trust: TrustAnchor;
  policy: SignedRecord<Web2RuntimeBindingPolicy>;
  originalPlan: Web2InstallPlan;
  currentPublishingActivationDigest?: string;
  activePrivatePractice?: {
    digest: string;
    body: Web2PrivatePracticeActivation;
  };
  currentRunning: readonly ContainerInstance[];
}): Promise<void> {
  const { pin, planDirectory, originalPlan, activePrivatePractice } = input;
  insist(
    Array.isArray(pin.successorContainers) &&
      pin.successorContainers.length === input.currentRunning.length &&
      recordedLifetime(pin.successorContainers, input.currentRunning) !== null,
    unsettled,
    409,
  );
  const pubDigest = input.currentPublishingActivationDigest;
  insist(typeof pubDigest === "string" && /^[a-f0-9]{64}$/.test(pubDigest), unsettled, 409);
  const pubPath = join(planDirectory, "web2-publishing-activation-applied.json");
  const currentPubText = await optionalPrivateText(pubPath);
  insist(currentPubText !== null, unsettled, 409);
  if (pubDigest === pin.publishingActivationDigest) {
    const expectedPubText = renderPublishingAppliedReceipt({
      originalPlan,
      publishingActivationDigest: pin.publishingActivationDigest,
      privatePracticeActivationDigest: pin.privatePracticeActivationDigest,
      containers: pin.successorContainers,
    });
    insist(currentPubText === expectedPubText, unsettled, 409);
  } else {
    // Legitimate future renewal rotated publishing activation on the same
    // successor containers; verify exact canonical receipt formatting and
    // container lineage rather than accepting loosely parsed JSON.
    let parsedPub: Record<string, unknown>;
    try {
      parsedPub = object(JSON.parse(currentPubText!));
    } catch {
      insist(false, unsettled, 409);
    }
    const rows = parsedPub!.containers;
    insist(
      Array.isArray(rows) && rows.length === pin.successorContainers.length,
      unsettled,
      409,
    );
    const rotatedContainers = rows.map((row, i) => {
      const parsed = object(row);
      insist(
        parsed.key === pin.successorContainers![i]!.key &&
          parsed.id === pin.successorContainers![i]!.id &&
          typeof parsed.startedAt === "string" &&
          parsed.startedAt.length > 0,
        unsettled,
        409,
      );
      return {
        key: pin.successorContainers![i]!.key,
        id: pin.successorContainers![i]!.id,
        startedAt: parsed.startedAt as string,
      };
    });
    insist(
      recordedLifetime(pin.successorContainers, rotatedContainers) !== null &&
        recordedLifetime(rotatedContainers, input.currentRunning) !== null,
      unsettled,
      409,
    );
    // A gen-2 practice activation can postdate the completed publishing-only
    // upgrade. Check the signed pair and sidecar before trusting a new link.
    if (!pin.privatePracticeActivationDigest && activePrivatePractice) {
      const active = await verifyPreStopActivationState({
        planDirectory,
        wizardDirectory: input.wizardDirectory,
        trust: input.trust,
        priorPolicy: input.policy,
        originalPlan,
        publishingActivationDigest: pubDigest,
        activePrivatePractice,
        running: [...input.currentRunning],
      });
      insist(active?.privatePracticeActivationDigest === activePrivatePractice.digest, unsettled, 409);
      return;
    }
    const expectedRotatedPubText = renderPublishingAppliedReceipt({
      originalPlan,
      publishingActivationDigest: pubDigest,
      privatePracticeActivationDigest: pin.privatePracticeActivationDigest,
      containers: rotatedContainers,
    });
    insist(currentPubText === expectedRotatedPubText, unsettled, 409);
  }

  if (pin.privatePracticeActivationDigest) {
    insist(
      typeof input.wizardDirectory === "string" &&
        activePrivatePractice !== undefined &&
        activePrivatePractice.digest === pin.privatePracticeActivationDigest &&
        typeof pin.restartElapsedMs === "number" &&
        Number.isSafeInteger(pin.restartElapsedMs) &&
        pin.restartElapsedMs >= 0,
      unsettled,
      409,
    );
    // Verify the full sidecar and private-practice activation via
    // readPracticeEvidence so tampered or missing sidecars are refused.
    let evidence: Awaited<ReturnType<typeof readPracticeEvidence>>;
    try {
      evidence = await readPracticeEvidence(
        {
          trust: input.trust,
          policy: input.policy,
          wizardDirectory: input.wizardDirectory!,
        },
        originalPlan,
      );
      insist(
        evidence?.pair !== null &&
          evidence?.pair !== undefined &&
          evidence.pair.digest === pin.privatePracticeActivationDigest,
        unsettled,
        409,
      );
      await evidence.stable();
    } catch {
      insist(false, unsettled, 409);
    }
    const sidecarText = await optionalPrivateText(
      join(input.wizardDirectory!, "web2-activation-sidecar.json"),
    );
    insist(sidecarText !== null, unsettled, 409);
    const sidecar = object(JSON.parse(sidecarText!));
    insist(sidecar.restartElapsedMs === pin.restartElapsedMs, unsettled, 409);
    const ppPath = join(
      planDirectory,
      "web2-private-practice-activation-applied.json",
    );
    const expectedPracticeText = renderPracticeAppliedReceipt({
      originalPlan,
      activePrivatePractice,
      publishingActivationDigest: pin.publishingActivationDigest,
      restartElapsedMs: pin.restartElapsedMs,
      containers: pin.successorContainers,
    });
    insist(
      (await optionalPrivateText(ppPath)) === expectedPracticeText,
      unsettled,
      409,
    );
  }
}

/** Verify live internal publishing and private-practice capabilities over the
 * authenticated upstream channel during Stage 5 upgrade completion. When the
 * installed publishing grant has expired, requires upload and publication to
 * both be boolean false while preserving all active capability checks. */
export async function verifyInternalActivationCapabilities(input: {
  fetchUpstream: (path: string, headers: Record<string, string>) => Promise<{ status: number; body: Buffer }>;
  activePrivatePractice?: {
    digest: string;
    body: Web2PrivatePracticeActivation;
  };
  publishingGrantExpiresAt?: number;
  now?: () => number;
  timeoutMs: number;
  checkLive: () => Promise<void>;
}) {
  const expectedStudy = Boolean(
    input.activePrivatePractice?.body.privatePractice.learning?.study,
  );
  const expectedKaraoke = Boolean(
    input.activePrivatePractice?.body.privatePractice.learning?.karaoke,
  );
  const expectedDance = Boolean(
    input.activePrivatePractice?.body.privatePractice.dance,
  );
  const expectedDanceExpiresAt =
    input.activePrivatePractice?.body.danceOwnerContextExpiresAtSeconds;
  const deadline =
    Date.now() +
    Math.max(5_000, Math.min(input.timeoutMs, PUBLISHING_CAPABILITY_PROBE_BUDGET_MS));
  let lastError: unknown;
  while (Date.now() <= deadline) {
    await input.checkLive();
    try {
      // The setup's question: nothing the site keeps for its pages answers it.
      const capsRes = await input.fetchUpstream("/api/capabilities", {
        "X-Pirate-Setup-Nonce": randomBytes(32).toString("hex"),
      });
      insist(
        capsRes.status === 200,
        "web2_publishing_capabilities_inactive",
        503,
      );
      const caps = JSON.parse(capsRes.body.toString("utf8")) as {
        schema?: string;
        upload?: unknown;
        publication?: unknown;
        waiting?: unknown;
        study?: unknown;
        studyRuntime?: unknown;
        learningServiceMode?: unknown;
      };
      const publishingExpired =
        input.publishingGrantExpiresAt !== undefined &&
        Math.floor((input.now ?? Date.now)() / 1000) >=
          input.publishingGrantExpiresAt;
      const publishingReady = publishingExpired
        ? caps.upload === false && caps.publication === false
        : caps.upload === true && caps.publication === true;
      const activitiesReady =
        caps.schema === "pirate.community-capabilities/1" &&
        // Posting is off in an answer given while the chain is slow, which says
        // nothing about the permission.
        caps.waiting === undefined &&
        publishingReady &&
        (!expectedStudy ||
          (caps.study === true && caps.studyRuntime === "private-v5")) &&
        (!expectedKaraoke || caps.learningServiceMode === "internal");
      insist(
        activitiesReady,
        input.activePrivatePractice
          ? "web2_private_practice_capabilities_inactive"
          : "web2_publishing_capabilities_inactive",
        503,
      );
      if (expectedDance && expectedDanceExpiresAt !== undefined) {
        const healthRes = await input.fetchUpstream("/health", {});
        insist(
          healthRes.status === 200,
          "web2_private_practice_capabilities_inactive",
          503,
        );
        const health = JSON.parse(healthRes.body.toString("utf8")) as {
          schema?: string;
          danceOwnerContextExpiresAt?: number;
        };
        insist(
          health.schema === "pirate.community-application/1" &&
            health.danceOwnerContextExpiresAt === expectedDanceExpiresAt,
          "web2_private_practice_capabilities_inactive",
          503,
        );
      }
      return;
    } catch (error) {
      lastError = error;
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new CommunityError(
        input.activePrivatePractice
          ? "web2_private_practice_capabilities_inactive"
          : "web2_publishing_capabilities_inactive",
        503,
      );
}
