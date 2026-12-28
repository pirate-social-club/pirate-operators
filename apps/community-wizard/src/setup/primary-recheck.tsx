import { Show } from "solid-js";
import type { PrimaryRecheckView } from "../../server/web2-primary-recheck.ts";
import { Button } from "../design-system.ts";
import { SetupHeading, SetupShell } from "./setup-shell.tsx";

const lines = {
  required: "The site is closed until you approve this server for your Handshake name.",
  expired: "Your request expired. Approve this server again.",
  unauthorized: "Use the wallet that controls this community to approve this server.",
  outdated: "A newer approval belongs to another server. Approve this one again.",
  waiting: "We’ll keep checking and open the site automatically. A name change can take many hours.",
  unavailable: "We can’t check the name right now. We’ll keep trying, even if you close this page.",
  refused: "Check that your Handshake records point to this server. Changes can take many hours. We’ll keep checking.",
  checking: "We’re checking whether a newer approval already covers this server.",
  opening: "Opening your community. This server is approved. We’ll keep checking until members can get in.",
};

export function PrimaryOpeningPage(props: { awaitingApproval: boolean; onSettings: () => void }) {
  return (
    <SetupShell>
      <SetupHeading title={props.awaitingApproval ? "Waiting for approval" : "Opening your community"}
        line="We’ll keep checking until members can get in." statusLine />
      <Button onClick={props.onSettings} size="lg" type="button" variant="outline">Settings</Button>
    </SetupShell>
  );
}

export function PrimaryRecheckPage(props: {
  hostname: string;
  ipv4: string;
  phones?: boolean;
  state: PrimaryRecheckView["state"];
  disabled?: boolean;
  error?: string;
  onApprove?: () => void;
  onSettings?: () => void;
}) {
  return (
    <SetupShell>
      <SetupHeading title="Handshake name" line={lines[props.state]} statusLine error={props.error} />
      <dl class="flex flex-col gap-3 rounded-lg border border-border p-4">
        <div class="flex items-start justify-between gap-4">
          <dt class="text-muted-foreground">Name</dt>
          <dd class="min-w-0 text-end [overflow-wrap:anywhere]" dir="ltr">{props.hostname}</dd>
        </div>
        <div class="flex items-start justify-between gap-4">
          <dt class="text-muted-foreground">Server address</dt>
          <dd dir="ltr">{props.ipv4}</dd>
        </div>
      </dl>
      <Show when={props.phones}>
        <p class="text-muted-foreground">The .eth page will send phones to this address after you publish it.</p>
      </Show>
      <Show when={props.onApprove}>
        <Button disabled={props.disabled} onClick={() => props.onApprove?.()} size="lg" type="button">
          Approve this server
        </Button>
      </Show>
      <Show when={props.onSettings}>
        <Button onClick={() => props.onSettings?.()} size="lg" type="button" variant="outline">Settings</Button>
      </Show>
    </SetupShell>
  );
}
