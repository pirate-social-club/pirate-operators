import { createSignal } from "solid-js";
import { SetupKeyForm, SetupShell } from "./setup-shell.tsx";

export function GeniusPage(props: {
  connected: boolean;
  busy: boolean;
  onBack: () => void;
  onChange: (token: string | null) => Promise<string | undefined>;
}) {
  const [value, setValue] = createSignal("");
  const [error, setError] = createSignal<string>();
  async function submit(token: string | null) {
    if (props.busy) return;
    if (token === "") {
      setError("Enter a client access token.");
      return;
    }
    setValue("");
    setError(undefined);
    const message = await props.onChange(token);
    if (message) setError(message);
    else props.onBack();
  }
  return (
    <SetupShell>
      <SetupKeyForm
        title={props.connected ? "Manage song trivia" : "Set up song trivia"}
        line={{
          before: "Create an API client in ",
          link: { label: "Genius", href: "https://genius.com/api-clients" },
          after: " and choose Generate Access Token. Paste only the client access token here.",
        }}
        label="Genius client access token"
        note={error()}
        value={value()}
        onInput={v => { setValue(v); setError(undefined); }}
        onBack={props.busy ? undefined : props.onBack}
        busy={props.busy}
        action={props.connected ? "Replace token" : "Save"}
        onAction={() => void submit(value().trim())}
        secondaryAction={props.connected
          ? { label: "Disconnect", onClick: () => void submit(null) }
          : { label: "Skip", onClick: props.onBack }}
      />
      <p class="text-sm leading-5 text-muted-foreground">
        {props.connected
          ? "Disconnecting stops new quizzes. Existing quizzes stay on their song pages."
          : "Optional. Connecting a token never adds a song or annotation to Genius. Posting a song does not start a quiz."}
      </p>
    </SetupShell>
  );
}
