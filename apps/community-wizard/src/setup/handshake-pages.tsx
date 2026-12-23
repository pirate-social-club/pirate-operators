// The Handshake name on online Status. It comes from the signed policy, so it
// is only shown here. The redirect line is the server's report about itself: it
// does not prove the records or that visitors reach the name.
import { For, Show } from "solid-js";
import { Button, IconGlobe } from "../design-system.ts";
import { RecordRow } from "./setup-pages.tsx";
import { SetupHeading, SetupShell } from "./setup-shell.tsx";

const redirectText = (running: boolean | undefined) =>
  running === undefined ? undefined : running ? "Redirect running" : "Redirect not running";

export interface HandshakeNameProps {
  name: string;
  /** Whether the running site serves the redirect. Omit while not known. */
  redirectRunning?: boolean;
}

/** One row on Status that opens the records. */
export function HandshakeRow(props: HandshakeNameProps & { onOpen?: () => void }) {
  return (
    <section
      aria-label="Handshake name"
      class="flex items-center gap-4 rounded-2xl border border-border px-5 py-4"
    >
      <span aria-hidden="true" class="flex size-10 shrink-0 items-center justify-center rounded-lg bg-secondary">
        <IconGlobe class="size-[22px]" />
      </span>
      <div class="min-w-0 flex-1">
        <p class="text-base font-semibold leading-6 [overflow-wrap:anywhere]">{props.name}</p>
        <Show when={redirectText(props.redirectRunning)}>
          {(text) => <p class="text-sm leading-5 text-muted-foreground">{text()}</p>}
        </Show>
      </div>
      <Button aria-label={`Records for ${props.name}`} onClick={props.onOpen} size="sm" variant="outline">
        Records
      </Button>
    </section>
  );
}

export interface HandshakeRecord {
  type: "A" | "TLSA";
  /** The full record name. */
  at: string;
  value: string;
}

/** The records to copy into the name's DNS settings. Nothing is checked. */
export function HandshakePage(
  props: HandshakeNameProps & { records: readonly HandshakeRecord[]; onBack?: () => void },
) {
  return (
    <SetupShell>
      {/* A name can be one long word. */}
      <div class="[overflow-wrap:anywhere]">
        <SetupHeading
          line={`Add these records where you manage ${props.name}.`}
          onBack={props.onBack}
          title="Handshake records"
        />
      </div>
      <Show when={redirectText(props.redirectRunning)}>
        {(text) => <p class="text-base leading-6 text-muted-foreground">{text()}</p>}
      </Show>
      <div class="flex flex-col gap-5">
        <For each={props.records}>
          {(record) => (
            <section aria-label={`${record.type} record`} class="flex flex-col rounded-lg border border-border px-3 py-1">
              <RecordRow label="Type" value={record.type} />
              <RecordRow copy label="Name" value={record.at} wrap />
              <RecordRow copy label="Value" last value={record.value} />
            </section>
          )}
        </For>
      </div>
    </SetupShell>
  );
}
