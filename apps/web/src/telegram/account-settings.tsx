// Presentation primitives are the existing c7cb8783 vendored Solid UI. Routes,
// account sign-in and global styling are supplied by the shell lane.
import { Show } from "solid-js";
import { Button, Type } from "../design-system.ts";

export function TelegramConnectionResult(props: {
  state: "checking" | "connected" | "failed";
  error?: string;
  onReturn(): void;
  onRetry(): void;
}) {
  return (
    <section
      aria-label="Telegram account connection"
      style={{ display: "flex", "flex-direction": "column", gap: "16px" }}
    >
      <Type as="h1" variant="h2">
        {props.state === "connected" ? "Connected" : "Connect account"}
      </Type>
      <Show when={props.state === "checking"}>
        <Type as="p" role="status">
          Checking your connection.
        </Type>
      </Show>
      <Show when={props.state === "connected"}>
        <Button onClick={() => props.onReturn()}>Back to Telegram</Button>
      </Show>
      <Show when={props.state === "failed"}>
        <Type as="p" role="alert">
          {props.error ?? "That didn’t work. Try again."}
        </Type>
        <Button onClick={() => props.onRetry()}>Try again</Button>
      </Show>
    </section>
  );
}
