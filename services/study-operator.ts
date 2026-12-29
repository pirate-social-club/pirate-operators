import {
  studyPrivateV5OperatorRoute,
  privateStudyV5Binding,
  expirePrivateStudyV5Bindings,
} from "./study-v5-operator.ts";
import {
  prepareLinkedBind,
  commitLinkedBind,
} from "./study-linked-withdrawal.ts";
// The public operator accepts Study work only from its existing community issuer.
import { sha256, type Hex } from "viem";
import { canonical, check, digest } from "../packages/protocol/index.ts";
import {
  STUDY_LESSON_NO_DEADLINE,
  STUDY_MAX_TAKES,
  studyPresentationCap,
} from "../packages/study/lesson.ts";
import { verifyStudyAuthorization } from "../packages/study/operator-auth.ts";
import {
  validateStudyOffer,
  studyId,
  type AnyStudyLessonOffer,
  type StudyLessonOffer,
  type StudySpeechParameters,
  type StudySpeechReceipt,
} from "../packages/study/operator-contract.ts";
import {
  makeStudyTranscriber,
  type StudyTranscriber,
} from "../packages/study/speech-transcriber.ts";
import { readStudyAudio } from "./study-spoken.ts";
import { publishStudyTerminal } from "./study-publication.ts";
import { STUDY_SOURCE_MAX_BYTES } from "../packages/study/public-source.ts";
import { closedStudyPublication } from "./study-private-publication.ts";
import {
  activeEnrollment,
  checkLearningDisclosure,
  type BoundEnrollment,
} from "./learning-enrollment.ts";
import {
  retainedTarget,
  sameResultsTarget,
  type ResultsTarget,
} from "./learning-contract.ts";
import {
  bindAuthorizedLesson,
  studyAuthorityTarget,
  studyAuthorizationPermits,
  type StudyAuthorizationBinding,
} from "./study-authorization.ts";
export type { StudyAuthorizationBinding };
import { reserveSponsorship, sponsorLimits } from "./sponsor-budget.ts";
import type { ResultStore } from "./learning-transactions.ts";
import type { Env } from "./runtime.ts";
import type { SpeechAdmissionEnv } from "./study-speech-reservation.ts";
import { withSafeStudySpeechRetries } from "../packages/study/speech-retries.ts";
import {
  recoverStudySpeech,
  type StudySpeechJob as SpeechJob,
} from "./study-speech-receipt.ts";
import {
  checkTelegramStudyPublication,
  persistTelegramStudyDenial,
  studyTelegramPublication,
} from "./study-telegram-publication.ts";
import { privateStudySource } from "./study-private-assessment.ts";
import { completeStudySpeech } from "./study-speech-receipt.ts";
import { dispatchStudySpeech } from "./study-speech-dispatch.ts";

/** A V3 lesson binding: the learner's learning enrollment. */
export interface StudyOperatorBinding {
  offer: StudyLessonOffer;
  offerHash: Hex;
  exercisesHash: Hex;
  target: ResultsTarget;
  enrollment: BoundEnrollment;
  authorization?: never;
}
export type StudyBinding = StudyOperatorBinding | StudyAuthorizationBinding;
export const studyBinding = (store: ResultStore, id: string) =>
  store.get<StudyBinding>(`studyBinding:${id}`);

async function bindStudyLesson(
  env: Env,
  store: ResultStore,
  offer: AnyStudyLessonOffer,
  target: ResultsTarget,
) {
  check(
    !closedStudyPublication(store, offer.lessonId),
    "study_history_expired",
  );
  if (offer.speechChannel === "telegram-linked")
    validateStudyOffer(offer, store.now(), 4);
  const linkedCapture =
    offer.speechChannel === "telegram-linked"
      ? await prepareLinkedBind(store, {
          communityId: env.COMMUNITY_ID,
          learner: offer.learner,
          target,
        })
      : undefined;
  await checkTelegramStudyPublication(
    env,
    store,
    studyTelegramPublication(offer, target, env.COMMUNITY_ID),
    target,
  );
  if (offer.privateSpeechSource) privateStudySource(offer, env.COMMUNITY_ID);
  check(
    !privateStudyV5Binding(store, offer.lessonId),
    "study_private_v5_entry_changed",
  );
  const key = `studyBinding:${offer.lessonId}`;
  const old = studyBinding(store, offer.lessonId),
    hash = digest(offer) as Hex;
  if (old) {
    retainedTarget(env, old.target);
    check(
      old.offerHash === hash && sameResultsTarget(old.target, target),
      "study_lesson_binding_changed",
    );
    if (linkedCapture) {
      check(store.durableStudyWrite, "study_binding_wake_unconfigured");
      return store.durableStudyWrite(() => {
        commitLinkedBind(store, linkedCapture, old.authorization!.issuedAt);
        return old;
      });
    }
    return old;
  }
  if (target.version === 4)
    return bindAuthorizedLesson(env, store, offer, target, hash, linkedCapture);
  check(target.version === 3, "unsupported_results_version");
  const exercisesHash = validateStudyOffer(offer, store.now(), 3);
  await checkLearningDisclosure(env, target);
  const enrollment = await activeEnrollment(env, offer.learner, target, 2);
  // A new lesson has no deadline; it can continue only while this consent is
  // live, because speech below requires it, and the application closes it at
  // the consent's last second. A legacy lesson keeps its one-hour rule.
  check(
    enrollment.issuedAt * 1000 <= offer.startedAt &&
      (offer.expiresAt === STUDY_LESSON_NO_DEADLINE
        ? enrollment.expiresAt * 1000 >= store.now() * 1000 + 60000
        : enrollment.expiresAt * 1000 >= offer.expiresAt + 60000),
    "study_enrollment_window_too_short",
  );
  return store.transaction(() => {
    check(
      !closedStudyPublication(store, offer.lessonId),
      "study_history_expired",
    );
    const concurrent = studyBinding(store, offer.lessonId);
    if (concurrent) {
      check(concurrent.offerHash === hash, "study_lesson_binding_changed");
      return concurrent;
    }
    reserveSponsorship(
      store,
      sponsorLimits(env),
      `record_result:study:${offer.lessonId}:1`,
    );
    reserveSponsorship(
      store,
      sponsorLimits(env),
      `record_result:study:${offer.lessonId}:2`,
    );
    const binding = {
      offer,
      offerHash: hash,
      exercisesHash,
      target,
      enrollment,
    };
    store.set(key, binding);
    return binding;
  });
}

async function speak(
  env: Env & { ELEVENLABS_API_KEY?: string },
  store: ResultStore,
  parameters: StudySpeechParameters,
  request: Request,
  bodyHash: Hex,
  transcriber?: StudyTranscriber,
) {
  check(
    parameters && studyId(parameters.lessonId) && studyId(parameters.attemptId),
    "invalid_study_speech_request",
  );
  check(
    !closedStudyPublication(store, parameters.lessonId),
    "study_history_expired",
  );
  const binding = studyBinding(store, parameters.lessonId);
  check(binding, "study_lesson_not_bound");
  retainedTarget(env, binding.target);
  if (binding.offer.speechChannel === "telegram-linked")
    privateStudySource(binding.offer, env.COMMUNITY_ID);
  const line = binding.offer.exercises.find(
    (line) => line.lineId === parameters.lineId,
  );
  check(
    line &&
      Number.isSafeInteger(parameters.presentationNumber) &&
      parameters.presentationNumber > 0 &&
      parameters.presentationNumber <=
        studyPresentationCap(binding.offer.exercises.length) &&
      Number.isSafeInteger(parameters.takeNumber) &&
      parameters.takeNumber > 0 &&
      parameters.takeNumber <= STUDY_MAX_TAKES,
    "invalid_study_speech_request",
  );
  const audioRequest = new Request(request.url, {
    method: "POST",
    body: request.body,
    headers: {
      "content-type": parameters.contentType,
      "x-study-duration-ms": String(parameters.durationMs),
    },
    duplex: "half",
  } as RequestInit);
  const audio = await readStudyAudio(audioRequest);
  check(sha256(audio.audio) === bodyHash, "study_audio_changed");
  const requestHash = digest({ parameters, bodyHash }) as Hex,
    key = `studySpeech:${parameters.attemptId}`;
  const previous = store.get<SpeechJob>(key);
  if (previous) {
    check(previous.expiresAt > store.now(), "study_history_expired");
    check(
      previous.requestHash === requestHash &&
        previous.bindingHash === binding.offerHash,
      "study_speech_request_changed",
    );
    const safe = completeStudySpeech(
      store,
      key,
      previous.requestHash,
      previous.receipt,
    );
    check(safe, "study_history_expired");
    return safe.receipt;
  }
  check(store.now() * 1000 < binding.offer.expiresAt, "study_lesson_expired");
  await checkLearningDisclosure(env, binding.target);
  // Consent that ended, was revoked or was replaced is a known refusal before
  // any slot or provider call. The application closes the lesson privately.
  // A V4 lesson re-checks its sign-in authorization the same way.
  const permitted = binding.authorization
    ? await studyAuthorizationPermits(
        env,
        binding.authorization,
        binding.offer.learner,
        binding.offer.startedAt,
      )
    : await activeEnrollment(env, binding.offer.learner, binding.target, 2)
        .catch((error: unknown) => {
          if (error instanceof Error && error.message === "enrollment_required")
            return null;
          throw error;
        })
        .then((active) => !!active && active.id === binding.enrollment.id);
  if (!permitted)
    return {
      state: "unavailable",
      error: "enrollment_required",
    } satisfies StudySpeechReceipt;
  check(env.SPEECH_BUDGET, "speech_budget_unconfigured");
  const provider =
    transcriber ??
    withSafeStudySpeechRetries(
      makeStudyTranscriber(env.ELEVENLABS_API_KEY ?? ""),
    );
  const slot = `studySpeechSlot:${parameters.lessonId}:${parameters.presentationNumber}:${parameters.takeNumber}`;
  const inserted = store.transaction(() => {
    check(
      !closedStudyPublication(store, parameters.lessonId),
      "study_history_expired",
    );
    const concurrent = store.get<SpeechJob>(key);
    if (concurrent) {
      check(
        concurrent.requestHash === requestHash,
        "study_speech_request_changed",
      );
      return false;
    }
    const used = store.get<string>(slot);
    check(
      !used ||
        used === parameters.attemptId ||
        store.get<SpeechJob>(`studySpeech:${used}`)?.receipt.state ===
          "unavailable",
      "study_speech_slot_spent",
    );
    check(store.now() * 1000 < binding.offer.expiresAt, "study_lesson_expired");
    store.set(slot, parameters.attemptId);
    store.set(key, {
      bindingHash: binding.offerHash,
      requestHash,
      audioDigest: bodyHash,
      parameters,
      receipt: { state: "assessing", error: "speech_pending" },
      expiresAt: store.now() + 30 * 86400,
      channel: binding.offer.speechChannel ?? "website-study",
    } satisfies SpeechJob);
    return true;
  });
  if (!inserted) return store.get<SpeechJob>(key)!.receipt;
  return dispatchStudySpeech({
    env: env as Env & SpeechAdmissionEnv,
    store,
    parameters,
    key,
    requestHash,
    bodyHash,
    expiresAtMs: binding.offer.expiresAt,
    channel: binding.offer.speechChannel ?? "website-study",
    member: binding.offer.learner,
    // Telegram has no way to say that a member is proven.
    proven: binding.offer.speechChannel === "telegram-linked" ? false : undefined,
    audio: audio.audio,
    contentType: audio.contentType,
    language: line.language,
    provider,
  });
}

export async function studyOperatorRoute(
  request: Request,
  env: Env,
  store: ResultStore,
  transcriber?: StudyTranscriber,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (!path.startsWith("/study/")) return null;
  if (path.startsWith("/study/v5/"))
    return studyPrivateV5OperatorRoute(request, env, store, transcriber);
  const reply = (value: unknown) =>
    Response.json(value, {
      headers: { "cache-control": "no-store" },
    });
  const target = studyAuthorityTarget(env, request);
  const auth = await verifyStudyAuthorization(
    request,
    {
      chainId: target.chainId,
      communityId: env.COMMUNITY_ID as Hex,
      operator: env.OPERATOR_ADDRESS,
      contract: target.contract,
    },
    env.ISSUER,
    store.now(),
  );
  // A V4 lesson is served only under V4 authority, and a V3 lesson only under
  // V3 authority. V3 contract changes keep their existing refusals.
  const sameContract = (lessonId: unknown) => {
    const bound =
      typeof lessonId === "string" && studyId(lessonId)
        ? studyBinding(store, lessonId)
        : undefined;
    check(
      !bound ||
        (bound.target.version !== 4 && target.version !== 4) ||
        sameResultsTarget(bound.target, target),
      "study_contract_changed",
    );
  };
  if (path === "/study/speech") {
    sameContract(auth.parameters.lessonId);
    return reply(
      await speak(
        env,
        store,
        auth.parameters as unknown as StudySpeechParameters,
        request,
        auth.bodyHash,
        transcriber,
      ),
    );
  }
  const reader = request.body?.getReader();
  check(reader, "invalid_study_request_body");
  const chunks: Uint8Array[] = [];
  const maximum =
    path === "/study/terminal" || path === "/study/bind"
      ? STUDY_SOURCE_MAX_BYTES + 65536
      : 16000;
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      check(size <= maximum, "invalid_study_request_body");
      chunks.push(next.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  check(
    bytes.length <= maximum && sha256(bytes) === auth.bodyHash,
    "invalid_study_request_body",
  );
  check(canonical(auth.parameters) === "{}", "invalid_study_parameters");
  const value = JSON.parse(new TextDecoder().decode(bytes));
  if (path === "/study/telegram/deny") {
    check(target.version === 4, "study_telegram_fence_missing");
    return reply(persistTelegramStudyDenial(store, env.COMMUNITY_ID, value));
  }
  if (path === "/study/bind")
    return reply(await bindStudyLesson(env, store, value, target));
  sameContract(value?.lessonId);
  if (path === "/study/terminal")
    return reply(await publishStudyTerminal(env, store, value));
  check(
    path === "/study/speech/status" &&
      studyId(value.lessonId) &&
      studyId(value.attemptId),
    "invalid_study_status_request",
  );
  let job = store.get<SpeechJob>(`studySpeech:${value.attemptId}`);
  check(
    job &&
      job.parameters.lessonId === value.lessonId &&
      job.expiresAt > store.now(),
    "study_speech_not_found",
  );
  job = await recoverStudySpeech(
    env as Env & SpeechAdmissionEnv,
    store,
    `studySpeech:${value.attemptId}`,
    job,
    transcriber,
  );
  return reply({
    parameters: job.parameters,
    audioDigest: job.audioDigest,
    receipt: job.receipt,
  });
}

export function expireStudySpeech(store: ResultStore) {
  expirePrivateStudyV5Bindings(store);
  for (const { key, value } of store.entries("studySpeech:"))
    if ((value as SpeechJob).expiresAt <= store.now()) store.delete(key);
}
