// The community's ElevenLabs key: a setup step after storage, and later a row
// on the finish page that replaces it. The server checks a key with
// ElevenLabs before it keeps it, so a key is either saved and accepted or not
// saved. Only a lost reply leaves that unknown.
import { IconMicrophone } from "../design-system.ts";
import { SetupKeyForm, SetupRow, SetupShell } from "./setup-shell.tsx";
import { speechErrorText, type SpeechPageError } from "./speech-step.ts";

export interface SpeechPageProps {
  value: string;
  onInput?: (value: string) => void;
  /** Save, or Check again while `confirming`. */
  onContinue?: () => void;
  busy?: boolean;
  error?: SpeechPageError;
  /** An earlier save is unanswered, so the action checks it. */
  confirming?: boolean;
  /** Replacing the key of a live community, outside the setup steps. */
  replacing?: boolean;
  onBack?: () => void;
  /** Ask ElevenLabs about the saved key again, such as after changing it. */
  onCheckSaved?: () => void;
  elevenLabsUrl?: string;
}

export function SpeechPage(props: SpeechPageProps) {
  const error = () => props.error && speechErrorText(props.error);
  return (
    <SetupShell step={props.replacing ? undefined : "speech"}>
      <SetupKeyForm
        action={props.confirming ? "Check again" : "Save"}
        busy={props.busy}
        code={error()?.code}
        error={error()?.inField ? error()!.message : undefined}
        label="ElevenLabs key"
        line={{
          before: "Create a key in ",
          link: { label: "ElevenLabs", href: props.elevenLabsUrl ?? "https://elevenlabs.io/app/developers/api-keys" },
          after: " with Speech to Text, Forced Alignment and User read.",
        }}
        note={error()?.inField ? undefined : error()?.message}
        onAction={props.onContinue}
        onBack={props.onBack}
        onInput={props.onInput}
        secondaryAction={
          props.onCheckSaved ? { label: "Check saved key", onClick: props.onCheckSaved } : undefined
        }
        title={props.replacing ? "Replace ElevenLabs key" : "Connect speech"}
        value={props.value}
      />
    </SetupShell>
  );
}

export interface SpeechRowProps {
  /** ElevenLabs accepted the saved key when it was last checked. */
  connected?: boolean;
  onReplace?: () => void;
}

/** The ElevenLabs row under the live address. */
export function SpeechRow(props: SpeechRowProps) {
  return (
    <SetupRow
      addLabel="Replace ElevenLabs key"
      addText="Replace"
      connected={props.connected}
      icon={<IconMicrophone class="size-[22px]" />}
      label="ElevenLabs"
      onAdd={props.onReplace}
    />
  );
}
