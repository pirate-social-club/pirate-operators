// The ENS name on online Status. It is chosen in host setup, so it is only
// shown here. Publish happens on the owner's click and never by itself. The
// server checks the name and the exact page again.
import { Show } from "solid-js";
import type { EnsCheckOutcome, EnsPublishOutageCode } from "../../server/web2-ens-mirror.ts";
import { Button, IconGlobe } from "../design-system.ts";
import { RecordRow } from "./setup-pages.tsx";
import { SetupAction, SetupAlert, SetupHeading, SetupShell } from "./setup-shell.tsx";

/** Why the owner cannot publish now. */
export type EnsBlocked =
  | "not-set-up"
  | "page-missing"
  | "update-pending"
  | "storage-missing"
  | "storage-refused"
  | "name-limit"
  /** Filebase holds another key than the one recorded for this site. A Content
   * record that points elsewhere is not this: that is only named. */
  | "key-mismatch";

const BLOCKED: Record<EnsBlocked, string> = {
  "not-set-up": "This server isn’t set up for ENS.",
  "page-missing": "The page to publish isn’t ready on this server.",
  "update-pending": "Your community needs an update before you can publish.",
  "storage-missing": "Storage isn’t connected. Connect it first.",
  "storage-refused": "Filebase refused the key. Save a new one in Connect storage.",
  "name-limit": "Filebase allows no further name on this plan.",
  "key-mismatch": "Filebase holds a different key for this name. Don’t create a new one.",
};
const FAILED: Record<EnsPublishOutageCode, string> = {
  ens_mirror_storage_auth_failed: BLOCKED["storage-refused"],
  ens_mirror_ipns_quota_exceeded: BLOCKED["name-limit"],
  ens_mirror_ipns_key_missing: "The key for this name is missing in Filebase. Don’t create a new one.",
  ens_mirror_ipns_key_custody_conflict: BLOCKED["key-mismatch"],
  ens_mirror_publish_unavailable: "Couldn’t publish right now. Try again.",
};
/** Trying again cannot fix a wrong key. */
const FINAL: readonly EnsPublishOutageCode[] = ["ens_mirror_ipns_key_custody_conflict"];

export type EnsPublishState =
  | { state: "publishing" | "checking" }
  /** It may have landed, so it is checked and not repeated. */
  | { state: "unconfirmed" }
  | { state: "failed"; code: EnsPublishOutageCode };

export interface EnsNameProps {
  name: string;
  /** The Content value of the published page. Omit until it is published. */
  content?: string;
  /** The last read of the name's Content record. */
  check?: EnsCheckOutcome | null;
}

const statusText = (props: EnsNameProps) =>
  !props.content ? "Not published" : props.check === "found" ? "Connected" : "Published";

/** One row on Status that opens the page. */
export function EnsRow(props: EnsNameProps & { onOpen?: () => void }) {
  return (
    <section aria-label="ENS name" class="flex items-center gap-4 rounded-2xl border border-border px-5 py-4">
      <span aria-hidden="true" class="flex size-10 shrink-0 items-center justify-center rounded-lg bg-secondary">
        <IconGlobe class="size-[22px]" />
      </span>
      <div class="min-w-0 flex-1">
        <p class="text-base font-semibold leading-6 [overflow-wrap:anywhere]">{props.name}</p>
        <p class="text-sm leading-5 text-muted-foreground">{statusText(props)}</p>
      </div>
      <Button aria-label={`Open ${props.name}`} onClick={props.onOpen} size="sm" variant="outline">
        Open
      </Button>
    </section>
  );
}

export function EnsPage(
  props: EnsNameProps & {
    publish?: EnsPublishState;
    blocked?: EnsBlocked;
    checking?: boolean;
    /** A problem with keeping the published page up to date. */
    renewal?: string;
    onBack?: () => void;
    /** Pass it only while the server would accept a publish. After the first
     * one that means a newer page. */
    onPublish?: () => void;
    onCheckPublish?: () => void;
    onCheck?: () => void;
  },
) {
  const failure = () => (props.publish?.state === "failed" ? props.publish.code : undefined);
  const unconfirmed = () => props.publish?.state === "unconfirmed" || props.publish?.state === "checking";
  const canPublish = () =>
    props.onPublish && !props.blocked && !unconfirmed() && !(failure() && FINAL.includes(failure()!));
  const alert = () => {
    const code = failure();
    if (code) return FAILED[code];
    if (unconfirmed()) return "Couldn’t confirm that it was published.";
    return props.blocked ? BLOCKED[props.blocked] : props.renewal;
  };
  return (
    <SetupShell>
      {/* A name can be one long word. */}
      <div class="[overflow-wrap:anywhere]">
        <SetupHeading
          line={props.content ? "Set Content to this value in the ENS app." : "Publish your community’s page for this name."}
          onBack={props.onBack}
          title={props.name}
        />
      </div>
      <Show when={alert()}>{(text) => <SetupAlert>{text()}</SetupAlert>}</Show>
      <Show when={props.content}>
        {(content) => (
          <section aria-label="Content record" class="flex flex-col rounded-lg border border-border px-3 py-1">
            <RecordRow label="Type" value="Content" />
            <RecordRow copy label="Value" last value={content()} />
          </section>
        )}
      </Show>
      <Show when={props.content && props.check}>
        <p class="text-base leading-6 text-muted-foreground" role="status">
          {props.check === "found"
            ? "Connected"
            : props.check === "missing"
              ? "Not found yet. It can take a few minutes."
              : props.check === "elsewhere"
                ? "Content points to another page now."
                : "Couldn’t check right now. Try again."}
        </p>
      </Show>
      <Show when={unconfirmed()}>
        <SetupAction label="Check again" loading={props.publish?.state === "checking"} onClick={props.onCheckPublish} />
      </Show>
      <Show when={canPublish()}>
        <SetupAction
          disabled={props.checking}
          label={props.content ? "Publish update" : "Publish"}
          loading={props.publish?.state === "publishing"}
          onClick={props.onPublish}
        />
      </Show>
      <Show when={props.content && props.onCheck && !unconfirmed()}>
        <SetupAction
          disabled={props.publish?.state === "publishing"}
          label="Check"
          loading={props.checking}
          onClick={props.onCheck}
        />
      </Show>
    </SetupShell>
  );
}
