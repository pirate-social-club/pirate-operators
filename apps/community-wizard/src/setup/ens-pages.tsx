// The ENS name on online Status. It is chosen in host setup, so it is only
// shown here. Publish happens on the owner's click and never by itself. The
// server checks the name and the exact page again.
import { Show } from "solid-js";
import type { EnsCheckOutcome, EnsPublishOutageCode } from "../../server/web2-ens-mirror.ts";
import { Button, IconGlobe, cn } from "../design-system.ts";
import { ENS_BLOCKED, ENS_FAILED, ensValidity, type EnsBlocked } from "./ens-mirror-model.ts";
import { RecordRow } from "./setup-pages.tsx";
import { SetupAction, SetupAlert, SetupHeading, SetupShell } from "./setup-shell.tsx";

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
  /** Seconds that the published record still lasts, by the server's clock. */
  validForSeconds?: number;
  /** The server has a newer page than the published one. */
  newVersion?: boolean;
}

const NEW_VERSION = "New version not published yet.";

const statusText = (props: EnsNameProps) =>
  !props.content ? "Not published" : props.newVersion ? NEW_VERSION : props.check === "found" ? "Connected" : "Published";

function Validity(props: { seconds?: number }) {
  return (
    <Show when={ensValidity(props.seconds)}>
      {(validity) => (
        <p class={cn("text-sm leading-5", validity().urgent ? "text-destructive-text" : "text-muted-foreground")}>
          {validity().text}
        </p>
      )}
    </Show>
  );
}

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
        <Validity seconds={props.validForSeconds} />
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
    /** Opens the storage page, where a missing or refused key is saved. */
    onConnectStorage?: () => void;
  },
) {
  const failure = () => (props.publish?.state === "failed" ? props.publish.code : undefined);
  const unconfirmed = () => props.publish?.state === "unconfirmed" || props.publish?.state === "checking";
  const canPublish = () =>
    props.onPublish && !props.blocked && !unconfirmed() && !(failure() && FINAL.includes(failure()!));
  const canCheck = () => Boolean(props.content && props.onCheck && !unconfirmed());
  const needsStorage = () =>
    Boolean(props.onConnectStorage) &&
    (props.blocked === "storage-missing" ||
      props.blocked === "storage-refused" ||
      failure() === "ens_mirror_storage_auth_failed");
  const publishFirst = () => !canCheck() || props.newVersion || props.check === "found";
  const alert = () => {
    const code = failure();
    if (code) return ENS_FAILED[code];
    if (unconfirmed()) return "Couldn’t confirm that it was published.";
    return props.blocked ? ENS_BLOCKED[props.blocked] : props.renewal;
  };
  return (
    <SetupShell>
      {/* A name can be one long word. */}
      <div class="[overflow-wrap:anywhere]">
        <SetupHeading
          line={
            !props.content
              ? "Publish your community’s page for this name."
              : props.newVersion
                ? NEW_VERSION
                : props.check === "found"
                  ? undefined
                  : "Set Content to this value in the ENS app."
          }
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
      <Show when={props.content}>
        <a
          class="self-start text-base font-semibold leading-6 text-primary-text underline-offset-4 hover:underline"
          href={`https://app.ens.domains/${encodeURIComponent(props.name)}`}
          rel="noreferrer"
          target="_blank"
        >
          Open ENS app
        </a>
      </Show>
      <Validity seconds={props.validForSeconds} />
      <Show when={props.content && props.check}>
        <p
          class={cn("text-base leading-6", props.check === "found" ? "text-success" : "text-muted-foreground")}
          role="status"
        >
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
      <Show when={needsStorage() || canPublish() || canCheck()}>
        <div class="flex flex-wrap justify-end gap-3 pt-2">
          {/* One main action: a missing key first, then a new version, else
              checking until the name is connected. */}
          <Show when={needsStorage()}>
            <Button class="px-7" onClick={props.onConnectStorage} size="lg">
              Connect storage
            </Button>
          </Show>
          <Show when={canPublish()}>
            <Button
              class="px-7"
              disabled={props.checking}
              loading={props.publish?.state === "publishing"}
              onClick={props.onPublish}
              size="lg"
              variant={publishFirst() && !needsStorage() ? "default" : "outline"}
            >
              {props.content ? "Publish update" : "Publish"}
            </Button>
          </Show>
          <Show when={canCheck()}>
            <Button
              class="px-7"
              disabled={props.publish?.state === "publishing"}
              loading={props.checking}
              onClick={props.onCheck}
              size="lg"
              variant={
                needsStorage() || props.check === "found" || (canPublish() && publishFirst()) ? "outline" : "default"
              }
            >
              Check
            </Button>
          </Show>
        </div>
      </Show>
    </SetupShell>
  );
}
