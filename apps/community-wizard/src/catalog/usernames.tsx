import { createSignal, Show } from "solid-js";
import { SetupAlert, SetupField, SetupHeading, SetupShell } from "../setup/setup-shell.tsx";
import { Actions, Hint, Step, SummaryLine, TextAction } from "./preview-parts.tsx";

export function UsernameChoice(props: {
  available?: string;
  ending: string;
  back: () => void;
  add: () => void;
  skip: () => void;
  next: (ending: string) => void;
}) {
  const [custom, setCustom] = createSignal(props.ending !== props.available);
  const [ending, setEnding] = createSignal(props.ending);
  const suffix = () => "." + ending().trim().replace(/^\./, "");
  return (
    <Step step="usernames" title="Usernames" back={props.back}>
      <Show
        when={props.available}
        fallback={
          <>
            <p class="text-muted-foreground">
              Usernames need a Handshake TLD. Add one, or skip usernames for now.
            </p>
            <Actions label="Add a Handshake TLD" next={props.add}>
              <TextAction onClick={props.skip}>Skip usernames</TextAction>
            </Actions>
          </>
        }
      >
        <label class="flex cursor-pointer items-start gap-3 rounded-xl border border-input p-4 has-checked:border-primary-text has-checked:bg-primary-subtle">
          <input
            class="mt-0.5 size-5 accent-primary"
            type="radio"
            name="ending"
            checked={!custom()}
            onChange={() => setCustom(false)}
          />
          <span>
            Use {props.available}
            <span class="mt-1 block text-sm text-muted-foreground">
              Members get names like nightowl{props.available}.
            </span>
          </span>
        </label>
        <label class="flex cursor-pointer items-center gap-3 rounded-xl border border-input p-4 has-checked:border-primary-text has-checked:bg-primary-subtle">
          <input
            class="size-5 accent-primary"
            type="radio"
            name="ending"
            checked={custom()}
            onChange={() => setCustom(true)}
          />
          Use another Handshake TLD
        </label>
        <Show when={custom()}>
          <div class="grid gap-2">
            <SetupField label="Username ending" value={ending()} onInput={setEnding} />
            <Hint>Members can claim nightowl{suffix()}.</Hint>
          </div>
        </Show>
        <Actions
          label="Continue"
          next={() => props.next(custom() ? suffix() : props.available!)}
          disabled={custom() && suffix() === "."}
        >
          <TextAction onClick={props.skip}>Skip usernames</TextAction>
        </Actions>
      </Show>
    </Step>
  );
}

export function VerifyUsernames(props: {
  ending: string;
  state: "verify-usernames" | "usernames-proof-mismatch" | "usernames-awaiting-approval";
  back: () => void;
  next: () => void;
}) {
  const pending = props.state === "usernames-awaiting-approval";
  const mismatch = props.state === "usernames-proof-mismatch";
  return (
    <SetupShell step="usernames">
      <SetupHeading
        title={
          pending
            ? "Waiting for approval"
            : mismatch
              ? `Couldn’t verify ${props.ending}`
              : `Verify ${props.ending}`
        }
        line={
          pending
            ? `You can finish setup while ${props.ending} is checked.`
            : mismatch
              ? undefined
              : `Get the DNS records to connect ${props.ending} and prove ownership.`
        }
        onBack={props.back}
      />
      <Show when={mismatch}>
        <SetupAlert>The verification record doesn’t match your wallet.</SetupAlert>
      </Show>
      <SummaryLine label="Member usernames" value={"name" + props.ending}>
        <TextAction onClick={props.back}>Edit</TextAction>
      </SummaryLine>
      <Hint>
        {pending
          ? "Members can claim usernames once free claims are approved."
          : mismatch
            ? "Update the TXT record in your Handshake records, then try again."
            : "Free claims need approval. You can finish setup while you wait."}
      </Hint>
      <Actions
        label={pending ? "Continue setup" : mismatch ? "Try again" : "Get records"}
        next={props.next}
      />
    </SetupShell>
  );
}

export function ReserveName(props: { ending: string; back: () => void; reserve: (name: string) => void }) {
  const [name, setName] = createSignal("support");
  const taken = () => ["ns1", "ns2"].includes(name().trim().toLowerCase());
  return (
    <Step step="usernames" title="Reserve usernames" back={props.back}>
      <div class="grid gap-2">
        <SetupField label="Username" suffix={props.ending} value={name()} onInput={setName} />
        <Hint>
          {name()}
          {props.ending} · Reserved for your wallet.
        </Hint>
      </div>
      <Hint>
        Protected for this domain · ns1{props.ending}, ns2{props.ending}
      </Hint>
      <Actions
        label="Reserve username"
        disabled={!name().trim() || taken()}
        next={() => props.reserve(name().trim() + props.ending)}
      />
    </Step>
  );
}
