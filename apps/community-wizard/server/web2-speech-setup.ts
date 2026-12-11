import { exact, insist } from "../../../packages/community/common.ts";
import type { CommunitySpeechCredential } from "../../../deploy/linux/community-speech-credential.ts";
import type { ElevenLabsKeyRefusal } from "../../../packages/speech/elevenlabs-refusal.ts";

/** Wizard-facing orchestration of the community ElevenLabs speech key vault.
 * The vault is the durable record, so refresh and restart recovery read the
 * committed generations and their latest and last definitive observations back
 * exactly without ever exposing key bytes. */
export interface Web2SpeechCredentialView {
  state: "empty" | "saved";
  generation?: number;
  savedAt?: number;
  checkedAt?: number;
  observation?: {
    outcome: "ok" | "declined" | "unavailable";
    checkedAt: number;
    refusal?: ElevenLabsKeyRefusal;
  };
  definitiveObservation?: {
    outcome: "ok" | "declined";
    checkedAt: number;
    refusal?: ElevenLabsKeyRefusal;
  };
}

export type Web2SpeechOutcome =
  | {
      action: "speech-save";
      state: "saved";
      generation: number;
      recovered: boolean;
    }
  | ({ action: "speech-save"; state: "declined" } & ElevenLabsKeyRefusal)
  | { action: "speech-save"; state: "unavailable" }
  | { action: "speech-reconcile"; state: "saved"; generation: number }
  | { action: "speech-reconcile"; state: "not-saved" }
  | { action: "speech-check"; state: "ok" }
  | ({ action: "speech-check"; state: "declined" } & ElevenLabsKeyRefusal)
  | { action: "speech-check"; state: "unavailable" };

export function createWeb2SpeechSetup(input: {
  speech: CommunitySpeechCredential | null;
}) {
  async function read(): Promise<Web2SpeechCredentialView | null> {
    if (!input.speech) return null;
    const status = await input.speech.status();
    if (!status) return { state: "empty" };
    return {
      state: "saved",
      generation: status.generation,
      savedAt: status.savedAt,
      checkedAt: status.check.checkedAt,
      observation: structuredClone(status.observation),
      definitiveObservation: structuredClone(status.definitiveObservation),
    };
  }
  return {
    read,
    async act(
      action: string,
      body: Record<string, unknown>,
    ): Promise<Web2SpeechOutcome> {
      insist(input.speech, "speech_credential_unavailable", 503);
      if (action === "speech-save") {
        exact(body, ["apiKey", "requestId", "baseGeneration"]);
        insist(
          typeof body.apiKey === "string" &&
            typeof body.requestId === "string" &&
            (body.baseGeneration === null ||
              (Number.isSafeInteger(body.baseGeneration) &&
                (body.baseGeneration as number) > 0)),
          "speech_credential_input_invalid",
        );
        const outcome = await input.speech.checkAndSave({
          requestId: body.requestId,
          apiKey: body.apiKey,
          baseGeneration: body.baseGeneration as number | null,
        });
        return { action, ...outcome } as Web2SpeechOutcome;
      }
      if (action === "speech-reconcile") {
        exact(body, ["requestId"]);
        insist(
          typeof body.requestId === "string",
          "speech_credential_input_invalid",
        );
        const outcome = await input.speech.reconcile({
          requestId: body.requestId,
        });
        return { action, ...outcome } as Web2SpeechOutcome;
      }
      if (action === "speech-check") {
        exact(body, []);
        const outcome = await input.speech.recheckActive();
        insist(
          outcome.state !== "missing",
          "speech_credential_missing",
          409,
        );
        return { action, ...outcome } as Web2SpeechOutcome;
      }
      insist(false, "unknown_web2_action", 404);
    },
  };
}

export type Web2SpeechSetup = ReturnType<typeof createWeb2SpeechSetup>;
