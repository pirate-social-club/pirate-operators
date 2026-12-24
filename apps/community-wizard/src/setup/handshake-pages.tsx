// The Handshake name in Settings. It comes from the signed policy, so it
// is only shown here. The redirect line is the server's report about itself: it
// does not prove the records or that visitors reach the name.
import { For } from "solid-js";
import { RecordRow } from "./setup-pages.tsx";
import { SetupHeading, SetupShell } from "./setup-shell.tsx";

export interface HandshakeRecord {
  type: "A" | "TLSA";
  /** The full record name. */
  at: string;
  value: string;
}

/** The records to copy into the name's DNS settings. Nothing is checked. */
export function HandshakePage(props: { records: readonly HandshakeRecord[]; onBack?: () => void }) {
  return (
    <SetupShell>
      <SetupHeading line="Add these to your name." onBack={props.onBack} title="Handshake records" />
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
