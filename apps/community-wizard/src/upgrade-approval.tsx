// The owner's one approval of an upgrade. The runner writes every sentence
// about the change; this page only shows it, opens the wallet and returns the
// signature. It never builds or alters what is signed.
import { createSignal, For, onSettled, Show } from "solid-js";
import type { Address, Hex } from "viem";
import type { UpgradeRow, Web2UpgradeApprovalView } from "../../../deploy/linux/web2-upgrade-approval-view.ts";
import { IconCheckCircle, Type } from "./design-system.ts";
import { isWeb2SessionEnded, safeErrorCode } from "./setup/setup-failure.ts";
import { SetupAction, SetupAlert, SetupErrorCode, SetupHeading, SetupShell } from "./setup/setup-shell.tsx";
import { createWeb2SigningWindow } from "./web2-signing-window.ts";

interface Snapshot {
  csrf: string;
  view: Web2UpgradeApprovalView;
}
interface Failure {
  text: string;
  code?: string;
}

const MESSAGES: Record<string, string> = {
  web2_upgrade_approval_expired: "The time to approve this upgrade has passed. Nothing changed.",
  web2_upgrade_approval_review_changed: "This upgrade changed since you opened the page. Nothing was approved. Run the upgrade command again.",
  web2_upgrade_approval_signature_invalid: "That signature is not from the account that owns this community. Nothing was approved.",
  web2_upgrade_approval_note_invalid: "The release note does not match the approved release. Nothing was approved.",
  web2_upgrade_approval_chain_late: "The network has not confirmed a recent state yet. Wait a few minutes, then approve again.",
  web2_wallet_account_changed: "Choose the account that owns this community in MOSS, then approve again.",
  web2_wallet_address_missing: "No MOSS account is connected. Sign in to MOSS, then approve again.",
  web2_wallet_network_changed: "MOSS used the wrong network. Nothing was approved. Try again.",
  web2_wallet_connection_cancelled: "No account was chosen in MOSS. Nothing was approved.",
  web2_wallet_popup_blocked_retry: "Your browser blocked the MOSS window. Allow it, then approve again.",
};

/** The MOSS window: open and awaited, or closed without a signature. */
const MOSS_LINES = {
  waiting: "Finish in the MOSS window.",
  closed: "The MOSS window closed. Try again.",
  late: "Signed. Waiting for the network. This can take some minutes. Keep this page open.",
} as const;

function failure(error: unknown): Failure {
  const code = safeErrorCode((error as { code?: unknown } | null)?.code);
  if (code) return { text: MESSAGES[code] ?? "The approval was not saved. Try again.", code };
  if (isWeb2SessionEnded(error)) return { text: "This session ended. Open the page again with a new code." };
  return { text: "Lost connection to your server. Run your ssh command again, then reload this page." };
}

async function call(path: "state" | "approve", csrf?: string, body?: unknown): Promise<Snapshot> {
  const response = await fetch("/api/upgrade/" + path, {
    method: body ? "POST" : "GET",
    credentials: "same-origin",
    cache: "no-store",
    signal: AbortSignal.timeout(30_000),
    ...(body
      ? { headers: { "Content-Type": "application/json", "X-Wizard-Token": csrf! }, body: JSON.stringify(body) }
      : {}),
  });
  const value = await response.json();
  if (!response.ok) throw Object.assign(new Error(String(value?.error)), { status: response.status, code: value?.code });
  if (value?.view?.schema !== "pirate.web2-upgrade-approval-view/1") throw new Error("incompatible upgrade view");
  return value;
}

function Rows(props: { rows: UpgradeRow[]; mono?: boolean }) {
  return (
    <dl class="flex flex-col divide-y divide-border-soft rounded-2xl border border-border px-5">
      <For each={props.rows}>
        {(row) => (
          <div class="flex flex-col gap-1 py-3 sm:flex-row sm:gap-4">
            <dt class="shrink-0 text-sm leading-6 text-muted-foreground sm:w-40">{row.label}</dt>
            <dd class={props.mono ? "min-w-0 break-all font-mono text-xs leading-6" : "min-w-0 break-words text-base leading-6"}>
              {row.text}
            </dd>
          </div>
        )}
      </For>
    </dl>
  );
}

function Lines(props: { title: string; lines: string[] }) {
  return (
    <section class="flex flex-col gap-2">
      <Type as="h2" class="text-lg leading-6" variant="h2">
        {props.title}
      </Type>
      <ul class="flex list-disc flex-col gap-1 ps-5 text-base leading-6">
        <For each={props.lines}>{(line) => <li>{line}</li>}</For>
      </ul>
    </section>
  );
}

/** Plain props only, so a story can render every state. */
export function UpgradeApprovalPage(props: {
  view: Web2UpgradeApprovalView;
  busy?: boolean;
  failure?: Failure;
  moss?: keyof typeof MOSS_LINES;
  onApprove?: () => void;
}) {
  // Which account to choose is in the view, not in the table of messages.
  const said = (shown: Failure) =>
    shown.code === "web2_wallet_account_changed"
      ? `Choose the account ending in ${props.view.signing.controller.slice(-4)} in MOSS, then approve again.`
      : shown.text;
  const title = () =>
    props.view.state === "approved"
      ? "Upgrade approved"
      : props.view.state === "expired"
        ? "This upgrade can no longer be approved"
        : props.view.kind === "docker"
          ? "Approve this Docker change"
          : "Approve this upgrade";
  // The approver's signed deadline, to the second, here and in UTC.
  const deadline = () => {
    const at = new Date(props.view.approveBeforeMs);
    const local = new Intl.DateTimeFormat(undefined, { dateStyle: "long", timeStyle: "long" }).format(at);
    return `${local} (${at.toISOString().slice(0, 19).replace("T", " ")} UTC)`;
  };
  return (
    <SetupShell>
      <SetupHeading line={props.view.address} title={title()} />
      <section class="flex flex-col gap-2">
        <Type as="h2" class="text-lg leading-6" variant="h2">
          Release note
        </Type>
        <Show
          when={props.view.note}
          fallback={<p class="text-base leading-6 text-muted-foreground">No release note was included.</p>}
        >
          {(lines) => <For each={lines()}>{(line) => <p class="text-base leading-6">{line}</p>}</For>}
        </Show>
      </section>
      <section class="flex flex-col gap-2">
        <Type as="h2" class="text-lg leading-6" variant="h2">
          What changes
        </Type>
        <Rows rows={props.view.changes} />
      </section>
      <Lines lines={props.view.unchanged} title="What stays the same" />
      <Lines lines={props.view.during} title="While it runs" />
      <section class="flex flex-col gap-2">
        <Type as="h2" class="text-lg leading-6" variant="h2">
          {props.view.release ? "Deadline and release" : "Deadline and release approver"}
        </Type>
        <p class="text-base leading-6">
          This upgrade must be approved and started before {deadline()}.
        </p>
        <Show when={props.view.reviewer}>
          {(reviewer) => (
            <p class="text-base leading-6">
              Signature checked for release {reviewer().releaseId}, key {reviewer().keySha256.slice(0, 12)}.
            </p>
          )}
        </Show>
        <Show when={props.view.release}>
          {(release) => (
            <>
              <p class="text-base leading-6">Compare these with what you were given for this release before you approve.</p>
              <Rows
                mono
                rows={[
                  { label: "Version", text: release().version },
                  { label: "Release digest", text: release().digest },
                ]}
              />
            </>
          )}
        </Show>
      </section>
      <details>
        <summary class="cursor-pointer text-base font-semibold leading-6">Details</summary>
        <div class="pt-3">
          <Rows mono rows={props.view.details} />
        </div>
      </details>
      {/* What happened stands at the button, or where it was: the page is long, and the title is out of sight there. */}
      <div class="flex flex-col gap-2">
        <Show when={props.view.state === "approved"}>
          <p class="flex items-center justify-end gap-2 pt-2 text-base leading-6" role="status">
            <IconCheckCircle class="size-5 shrink-0 text-success" />
            The server continues by itself. You can close this page.
          </p>
        </Show>
        <Show when={props.view.state === "review"}>
          {/* One line is always kept, so that nothing moves when it fills. */}
          <p class="flex justify-end text-sm leading-6 text-muted-foreground" role="status">
            {props.moss ? MOSS_LINES[props.moss] : "\u00a0"}
          </p>
        </Show>
        {/* The saved state decides: once approved, a refusal or a lost reply no longer counts. */}
        <Show when={props.view.state !== "approved" && props.failure}>
          {(shown) => (
            <div class="flex flex-col gap-2">
              <SetupAlert>{said(shown())}</SetupAlert>
              <Show when={shown().code}>{(code) => <SetupErrorCode code={code()} />}</Show>
            </div>
          )}
        </Show>
        <Show when={props.view.state === "review"}>
          <SetupAction label="Approve with MOSS" loading={props.busy} onClick={props.onApprove} />
        </Show>
      </div>
    </SetupShell>
  );
}

export function UpgradeApproval() {
  const [snapshot, setSnapshot] = createSignal<Snapshot>();
  const [shown, setShown] = createSignal<Failure>();
  const [busy, setBusy] = createSignal(false);
  const [moss, setMoss] = createSignal<keyof typeof MOSS_LINES>();
  onSettled(() => {
    void call("state").then(setSnapshot, (error) => setShown(failure(error)));
  });
  const approve = () => {
    const current = snapshot();
    if (!current || busy()) return;
    const { signing, planDigest } = current.view;
    setBusy(true);
    setShown(undefined);
    setMoss("waiting");
    void (async () => {
      try {
        // This runs up to window.open before the first await, so the browser
        // still counts it as the owner's click.
        const signed = await createWeb2SigningWindow({ signingOrigin: signing.origin }).signTypedData({
          data: signing.data,
          expectedController: signing.controller as Address,
          requestDigest: signing.requestDigest as Hex,
        });
        // Also a window that a blocker or a hand closed at once reads as cancelled.
        setMoss(signed.status === "cancelled" ? "closed" : undefined);
        if (signed.status === "cancelled") return;
        if (signed.status === "error") throw Object.assign(new Error(signed.code), { code: signed.code });
        const body = { planDigest, requestDigest: signing.requestDigest, signature: signed.signature };
        // The network's safe block is sometimes a little too old. The signature
        // stays good, so send it again for up to ten minutes.
        for (let left = 40; ; left--) {
          try {
            setSnapshot(await call("approve", current.csrf, body));
            break;
          } catch (error) {
            if (left === 0 || failure(error).code !== "web2_upgrade_approval_chain_late") throw error;
            setMoss("late");
            await new Promise((resolve) => setTimeout(resolve, 15_000));
          }
        }
        setMoss(undefined);
      } catch (error) {
        setMoss(undefined);
        setShown(failure(error));
        // The server's saved state decides, also when only its reply was lost.
        await call("state").then(setSnapshot, () => {});
      } finally {
        setBusy(false);
      }
    })();
  };
  return (
    <Show
      when={snapshot()}
      fallback={
        <SetupShell>
          <Show when={shown()} fallback={<p role="status">Opening the upgrade…</p>}>
            {(error) => (
              <>
                <SetupAlert>{error().text}</SetupAlert>
                <Show when={error().code}>{(code) => <SetupErrorCode code={code()} />}</Show>
              </>
            )}
          </Show>
        </SetupShell>
      }
    >
      {(current) => (
        <UpgradeApprovalPage busy={busy()} failure={shown()} moss={moss()} onApprove={approve} view={current().view} />
      )}
    </Show>
  );
}
