// The pages where the owner sees which wallet is connected and can change it.
import { Show } from "solid-js";
import { Button, Type } from "../design-system.ts";
import { APPROVALS, APPROVAL_ERRORS, ApprovalSummary, type ApprovalPageProps } from "./setup-pages.tsx";
import { SetupAction, SetupAlert, SetupHeading, SetupShell } from "./setup-shell.tsx";

/** Approval 1. The rows include the full address of the connected wallet. */
export function RegisterApprovalPage(props: {
  rows: ApprovalPageProps["rows"];
  total: number;
  error?: ApprovalPageProps["error"];
  busy?: boolean;
  onApprove?: () => void;
  /** Absent once the wallet can no longer be changed. */
  onUseAnother?: () => void;
}) {
  return (
    <SetupShell step="approve">
      <SetupHeading line={`Approval 1 of ${props.total}`} title={APPROVALS.register.title} />
      <Type as="p" variant="body">{APPROVALS.register.effect}</Type>
      <ApprovalSummary rows={props.rows} />
      <Show when={props.error}>{(error) => <SetupAlert>{APPROVAL_ERRORS[error()]}</SetupAlert>}</Show>
      <div class="flex flex-wrap items-end justify-end gap-3">
        <Show when={props.onUseAnother}>
          <Button class="px-6" disabled={props.busy} onClick={props.onUseAnother} size="lg" variant="outline">
            Use another wallet
          </Button>
        </Show>
        <SetupAction label="Approve" loading={props.busy} onClick={props.onApprove} />
      </div>
    </SetupShell>
  );
}

/** The connected wallet is not the one this server was set up for. */
export function DifferentWalletPage(props: {
  connected: string;
  required?: string;
  /** Why "Use another wallet" did nothing. */
  error?: ApprovalPageProps["error"];
  busy?: boolean;
  onBack?: () => void;
  onUseAnother?: () => void;
}) {
  return (
    <SetupShell step="approve">
      <SetupHeading
        line="This wallet controls your community."
        onBack={props.busy ? undefined : props.onBack}
        title="Connect your wallet"
      />
      <SetupAlert>This server is set up for a different wallet.</SetupAlert>
      <ApprovalSummary
        rows={[
          { label: "Connected wallet", value: props.connected },
          ...(props.required ? [{ label: "Wallet to use", value: props.required }] : []),
        ]}
      />
      <Show when={props.error}>{(error) => <SetupAlert>{APPROVAL_ERRORS[error()]}</SetupAlert>}</Show>
      <Show when={props.onUseAnother}>
        <SetupAction label="Use another wallet" loading={props.busy} onClick={props.onUseAnother} />
      </Show>
    </SetupShell>
  );
}
