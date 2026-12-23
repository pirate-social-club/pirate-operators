// The ENS name on online Status. It is chosen in host setup, so it is only
// shown here. Publish happens on the owner's click and never by itself. The
// server checks the name and the exact page again.
import { Show } from "solid-js";
import type { EnsCheckOutcome, EnsPublishOutageCode } from "../../server/web2-ens-mirror.ts";
import { Button, buttonVariants, cn, IconCheckCircle, IconGlobe, Spinner } from "../design-system.ts";
import { ENS_BLOCKED, ENS_FAILED, type EnsBlocked } from "./ens-mirror-model.ts";
import { RecordRow } from "./setup-pages.tsx";
import { SetupAction, SetupAlert, SetupBack, SetupHeading, SetupShell } from "./setup-shell.tsx";
import { StateText } from "./setup-states.tsx";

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
  /** Renewal keeps failing. The page says what to do. */
  attention?: boolean;
}

const statusText = (props: EnsNameProps) =>
  !props.content ? "Not published" : props.attention ? "Needs attention" : props.check === "found" ? "Connected" : "Published";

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
    /** The first answer to Check is not here yet. */
    checking?: boolean;
    /** The record was not there yet, and the page keeps looking by itself. */
    waiting?: boolean;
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
  const canCheck = () =>
    Boolean(props.content && props.onCheck && !unconfirmed() && !props.waiting && props.check !== "found");
  const alert = () => {
    const code = failure();
    if (code) return ENS_FAILED[code];
    if (unconfirmed()) return "Couldn’t confirm that it was published.";
    return [props.renewal, props.blocked && ENS_BLOCKED[props.blocked]].filter(Boolean).join(" ") || undefined;
  };
  /** Connected, with nothing to publish and nothing wrong. */
  const connected = () => Boolean(props.content && props.check === "found" && !alert() && !canPublish() && !props.publish);
  const result = () =>
    props.waiting
      ? "Not found yet. It can take a few minutes."
      : props.check === "found"
        ? "Connected"
        : props.check === "elsewhere"
          ? "Content points to another page now."
          : props.check === "unavailable"
            ? "Couldn’t check right now. Try again."
            : undefined;
  return (
    <Show when={!connected()} fallback={<EnsConnected name={props.name} onBack={props.onBack} />}>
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
        <Show when={props.content}>
          <a
            class="w-fit text-sm font-medium text-primary-text hover:underline"
            href={`https://app.ens.domains/${encodeURIComponent(props.name)}`}
            rel="noreferrer"
            target="_blank"
          >
            Open ENS app
          </a>
        </Show>
        <Show when={props.content && result()}>
          {(text) => (
            <div class="flex items-center gap-3">
              <Show when={props.waiting}>
                <Spinner class="size-5 shrink-0 text-primary" decorative />
              </Show>
              <p class="text-base leading-6 text-muted-foreground" role="status">{text()}</p>
            </div>
          )}
        </Show>
        <Show when={unconfirmed()}>
          <SetupAction label="Check again" loading={props.publish?.state === "checking"} onClick={props.onCheckPublish} />
        </Show>
        <Show when={canPublish() || canCheck()}>
          <div class="flex flex-wrap justify-end gap-3 pt-2">
            {/* One main action: checking, until the name is connected. */}
            <Show when={canPublish()}>
              <Button
                class="px-7"
                disabled={props.checking}
                loading={props.publish?.state === "publishing"}
                onClick={props.onPublish}
                size="lg"
                variant={canCheck() ? "outline" : "default"}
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
              >
                Check
              </Button>
            </Show>
          </div>
        </Show>
      </SetupShell>
    </Show>
  );
}

function EnsConnected(props: { name: string; onBack?: () => void }) {
  return (
    <SetupShell>
      <SetupBack onBack={props.onBack} />
      <section class="flex flex-col items-center gap-5" role="status">
        <IconCheckCircle class="size-14 text-success" />
        <div class="[overflow-wrap:anywhere]">
          <StateText line="Connected" title={props.name} />
        </div>
        <div class="flex justify-center pt-2">
          <a
            class={cn(buttonVariants({ size: "lg" }), "px-7")}
            href={`https://${encodeURIComponent(props.name)}.limo`}
            rel="noreferrer"
            target="_blank"
          >
            Open
          </a>
        </div>
      </section>
    </SetupShell>
  );
}
