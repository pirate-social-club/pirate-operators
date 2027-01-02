import assert from "node:assert/strict";
import { publicIngressFrom } from "./public-ingress.ts";
import { policySpeechUnits, speechRaiseKeys } from "./web2-maintenance-transition.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";
import { validateWeb2TelegramPolicy } from "./web2-telegram-release.ts";

export type Web2BootstrapSpeechReason =
  | "confirmed_no_speech_policy"
  | "private_practice_learning"
  | "private_practice_selected"
  | "private_practice_template_learning"
  | "private_practice_template_activation"
  | "telegram_community_speech"
  | "direct_graph_speech_binding"
  | "direct_graph_speech_role"
  | "incomplete_signed_policy_authority";

export interface Web2BootstrapSpeechDecision {
  required: boolean;
  reason: Web2BootstrapSpeechReason;
  /** Exact missing signed authority fields when failing closed on an incomplete or legacy policy. */
  missingAuthority?: string[];
}

const DIRECT_SPEECH_BINDING_NAMES = new Set([
  "COMMUNITY_SPEECH_SERVICE",
  "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON",
  "SPEECH_ADMISSION_POLICY_JSON",
  "SPEECH_BUDGET",
  "SPEECH_DAILY_UNITS",
  "SPEECH_MEMBER_DAILY_UNITS",
  "SPEECH_GUEST_DAILY_UNITS",
  "ALIGNMENT_ELEVENLABS_API_KEY",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSpeechOrTelegramBinding(entry: unknown): boolean {
  if (!isPlainObject(entry) || typeof entry.name !== "string") return false;
  return DIRECT_SPEECH_BINDING_NAMES.has(entry.name) || entry.name.startsWith("TELEGRAM_");
}

function assertValidPrivatePracticeSelection(value: unknown) {
  assert(
    isPlainObject(value) && value.schema === "pirate.web2-private-practice-policy/1",
    "web2_private_practice_policy_invalid",
  );
  if (value.learning !== undefined) {
    assert(isPlainObject(value.learning), "web2_private_practice_policy_invalid");
    assert(
      typeof value.learning.study === "boolean" &&
        typeof value.learning.karaoke === "boolean" &&
        (value.learning.study || value.learning.karaoke),
      "web2_learning_activity_required",
    );
  }
}

/** Derive whether a verified Linux Web2 host policy requires community speech
 * (ElevenLabs). Only a complete, signature-verified policy with no Study,
 * Karaoke, private-practice activation, Telegram community-speech-service,
 * speech unit raises, or direct speech graph bindings may skip speech setup.
 * Incomplete or legacy policies fail closed with exact missing authority. */
export function resolveWeb2BootstrapSpeechDecision(
  policy: Web2RuntimeBindingPolicy,
): Web2BootstrapSpeechDecision {
  assert(isPlainObject(policy.graph), "web2_binding_policy_changed");
  if (policy.privatePracticeTemplate !== undefined) {
    assert(
      policy.privatePractice === undefined,
      "web2_private_practice_template_conflict",
    );
  }
  assert(
    !speechRaiseKeys.some((key) => Object.hasOwn(policy.graph, key)),
    "web2_speech_units_direct_binding",
  );
  policySpeechUnits(policy);

  if (
    Object.hasOwn(policy, "privatePracticeTemplate") &&
    policy.privatePracticeTemplate !== undefined
  ) {
    assertValidPrivatePracticeSelection(policy.privatePracticeTemplate);
    if (policy.privatePracticeTemplate.learning !== undefined) {
      return { required: true, reason: "private_practice_template_learning" };
    }
    return { required: true, reason: "private_practice_template_activation" };
  }

  if (
    Object.hasOwn(policy, "privatePractice") &&
    policy.privatePractice !== undefined
  ) {
    assertValidPrivatePracticeSelection(policy.privatePractice);
    if (policy.privatePractice.learning !== undefined) {
      return { required: true, reason: "private_practice_learning" };
    }
    return { required: true, reason: "private_practice_selected" };
  }

  if (Object.hasOwn(policy, "telegram") && policy.telegram !== undefined) {
    validateWeb2TelegramPolicy(policy.telegram);
    if (
      policy.telegram.enabled &&
      (policy.telegram.speech?.mode ?? "community-speech-service") ===
        "community-speech-service"
    ) {
      return { required: true, reason: "telegram_community_speech" };
    }
  }

  const graph = policy.graph;
  const directBindings = [
    ...(Array.isArray(graph.applicationBindings) ? graph.applicationBindings : []),
    ...(Array.isArray(graph.secretBindings) ? graph.secretBindings : []),
    ...(Array.isArray(graph.actors)
      ? graph.actors.flatMap((actor) =>
          isPlainObject(actor) && Array.isArray(actor.bindings)
            ? actor.bindings
            : [],
        )
      : []),
  ];
  if (directBindings.some(isSpeechOrTelegramBinding)) {
    return { required: true, reason: "direct_graph_speech_binding" };
  }
  if (
    Array.isArray(graph.requiredRoles) &&
    graph.requiredRoles.some((role) => role === "operator" || role === "telegram")
  ) {
    return { required: true, reason: "direct_graph_speech_role" };
  }

  const missingAuthority: string[] = [];
  if (!(Number.isSafeInteger(policy.generation) && policy.generation > 0)) {
    missingAuthority.push("generation");
  }
  if (
    !(
      Number.isSafeInteger(policy.issuedAt) &&
      Number.isSafeInteger(policy.expiresAt) &&
      policy.issuedAt < policy.expiresAt
    )
  ) {
    missingAuthority.push("validityWindow");
  }
  if (!(typeof policy.hostFingerprint === "string" && policy.hostFingerprint.length > 0)) {
    missingAuthority.push("hostFingerprint");
  }
  if (
    !(
      typeof policy.nativeRuntimeDirectory === "string" &&
      policy.nativeRuntimeDirectory.startsWith("/")
    )
  ) {
    missingAuthority.push("nativeRuntimeDirectory");
  }
  let ingressValid = false;
  if (policy.ingress !== undefined) {
    try {
      ingressValid = publicIngressFrom(policy.ingress).origin === policy.origin;
    } catch {
      ingressValid = false;
    }
  }
  if (!ingressValid) {
    missingAuthority.push("ingress");
  }
  if (
    !(
      isPlainObject(policy.target) &&
      policy.target.installationId === policy.installationId
    )
  ) {
    missingAuthority.push("target");
  }
  if (!(typeof graph.durableScope === "string" && graph.durableScope.length > 0)) {
    missingAuthority.push("graph.durableScope");
  }
  if (
    !(
      Array.isArray(graph.requiredRoles) &&
      graph.requiredRoles.length > 0 &&
      graph.requiredRoles.every(
        (role) => typeof role === "string" && role.length > 0,
      )
    )
  ) {
    missingAuthority.push("graph.requiredRoles");
  }
  if (!isPlainObject(graph.stateRoots)) {
    missingAuthority.push("graph.stateRoots");
  }
  if (
    !(
      typeof graph.readbackKeyFile === "string" &&
      graph.readbackKeyFile.startsWith("/")
    )
  ) {
    missingAuthority.push("graph.readbackKeyFile");
  }
  if (
    !(
      Array.isArray(graph.applicationBindings) &&
      Array.isArray(graph.secretBindings) &&
      Array.isArray(graph.actors)
    )
  ) {
    missingAuthority.push("graph.bindings");
  }

  if (missingAuthority.length > 0) {
    return {
      required: true,
      reason: "incomplete_signed_policy_authority",
      missingAuthority,
    };
  }

  return { required: false, reason: "confirmed_no_speech_policy" };
}
