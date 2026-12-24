// The ENS name on online Status. It is chosen in host setup, so it is only
// shown here. Publish happens on the owner's click and never by itself. The
// server checks the name and the exact page again.
import { createSignal, Match, Show, Switch } from "solid-js";
import type { EnsCheckOutcome, EnsPublishOutageCode } from "../../server/web2-ens-mirror.ts";
import { Button, buttonVariants, cn, IconCheckCircle, Spinner } from "../design-system.ts";
import {
  ENS_BLOCKED,
  ENS_BLOCKED_FIX,
  ENS_FAILED,
  ENS_FAILED_FIX,
  type EnsBlocked,
  type EnsFix,
} from "./ens-mirror-model.ts";
import { EnsLogo } from "./setup-marks.tsx";
import { RecordRow } from "./setup-pages.tsx";
import { NameRow, SetupAction, SetupBack, SetupHeading, SetupShell, type SetupLinkLine } from "./setup-shell.tsx";
import { StateText } from "./setup-states.tsx";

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

/** A published name still opens nothing, or another page, while its record is
 * known to be wrong or something blocks the page. */
const rowProblem = (props: EnsNameProps & { blocked?: EnsBlocked }) =>
  !props.content
    ? "Not published"
    : props.attention || props.blocked || props.check === "elsewhere" || props.check === "missing"
      ? "Needs attention"
      : undefined;

/** One row on Status that opens the page. */
export function EnsRow(props: EnsNameProps & { blocked?: EnsBlocked; onOpen?: () => void }) {
  return (
    <NameRow
      icon={<EnsLogo class="size-5" />}
      label="ENS name"
      name={props.name}
      onOpen={props.onOpen}
      openLabel={`Open ${props.name}`}
      problem={rowProblem(props)}
    />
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
    renewalFix?: EnsFix;
    onBack?: () => void;
    /** Pass it only while the server would accept a publish. After the first
     * one that means a newer page. */
    onPublish?: () => void;
    onCheckPublish?: () => void;
    onCheck?: () => void;
    onConnectStorage?: () => void;
    /** Read again whether the page can be published. */
    onRefresh?: () => void;
  },
) {
  /** The owner looks at the record while the page keeps looking for it. */
  const [recordShown, setRecordShown] = createSignal(false);
  const failure = () => (props.publish?.state === "failed" ? props.publish.code : undefined);
  const unconfirmed = () => props.publish?.state === "unconfirmed" || props.publish?.state === "checking";
  const fix = (): EnsFix | undefined => {
    const code = failure();
    if (code) return ENS_FAILED_FIX[code];
    if (unconfirmed()) return undefined;
    return props.blocked ? ENS_BLOCKED_FIX[props.blocked] : props.renewalFix;
  };
  const canCheck = () =>
    Boolean(props.content && props.onCheck && !unconfirmed() && !failure() && props.check !== "found");
  // Another account's key cannot publish this name, so trying again cannot help.
  const canPublish = () =>
    Boolean(
      props.onPublish &&
        !props.blocked &&
        !unconfirmed() &&
        (!failure() || fix() === "publish" || fix() === "open-filebase"),
    );
  const problem = (): string | undefined => {
    const code = failure();
    if (code) return ENS_FAILED[code];
    if (unconfirmed()) return "Couldn’t confirm that it was published.";
    return [props.renewal, props.blocked && ENS_BLOCKED[props.blocked]].filter(Boolean).join(" ") || undefined;
  };
  const inEnsApp = (before: string): SetupLinkLine => ({
    before,
    link: { label: "ENS app", href: `https://app.ens.domains/${encodeURIComponent(props.name)}` },
    after: ".",
  });
  const error = () => {
    const text = problem();
    if (text) return text;
    if (!props.content || props.waiting) return undefined;
    if (props.check === "elsewhere") return inEnsApp("Content points elsewhere. Set it in the ");
    if (props.check === "missing") return inEnsApp("Not found yet. Set Content to this value in the ");
    return props.check === "unavailable" ? "Couldn’t check right now." : undefined;
  };
  /** The page says that the record is wrong. */
  const elsewhere = () => props.check === "elsewhere" && !props.waiting && !problem();
  const line = () =>
    !props.content
      ? "Publish your community’s page for this name."
      : props.check === "found"
        ? "Publish your community’s newer page for this name."
        : inEnsApp("Set Content to this value in the ");
  /** Connected, with nothing to publish and nothing wrong. */
  const connected = () =>
    Boolean(props.content && props.check === "found" && !problem() && !canPublish() && !props.publish);
  const looking = () => Boolean(props.waiting && !recordShown() && !problem() && !canPublish() && !props.publish);
  const check = () => {
    setRecordShown(false);
    props.onCheck?.();
  };
  /** One main action: checking, then publishing, then what clears the way. */
  const lead = () => (canCheck() ? "check" : canPublish() ? "publish" : "fix");
  const publishing = () => props.publish?.state === "publishing";
  return (
    <Switch
      fallback={
        <SetupShell>
          {/* A name can be one long word. */}
          <div class="[overflow-wrap:anywhere]">
            <SetupHeading error={error()} line={line()} onBack={props.onBack} title={props.name} />
          </div>
          <Show when={props.check !== "found" && props.content}>
            {(content) => (
              <section
                aria-label="Content record"
                class={cn(
                  "flex flex-col rounded-lg border px-3 py-1",
                  elsewhere() ? "border-destructive" : "border-border",
                )}
              >
                <RecordRow label="Type" value="Content" />
                <RecordRow copy label="Value" last value={content()} />
              </section>
            )}
          </Show>
          <Show when={unconfirmed()}>
            <SetupAction label="Check again" loading={props.publish?.state === "checking"} onClick={props.onCheckPublish} />
          </Show>
          <div class="flex flex-wrap justify-end gap-3 pt-2 empty:hidden">
            <Show when={fix() === "connect-storage"}>
              <Button
                class="px-7"
                disabled={publishing() || props.checking}
                onClick={props.onConnectStorage}
                size="lg"
                variant={lead() === "fix" ? "default" : "outline"}
              >
                Connect storage
              </Button>
            </Show>
            <Show when={fix() === "open-filebase"}>
              <a
                class={cn(buttonVariants({ size: "lg", variant: "outline" }), "px-7")}
                href="https://console.filebase.com/"
                rel="noreferrer"
                target="_blank"
              >
                Open Filebase
              </a>
            </Show>
            <Show when={fix() === "check-again" && !canCheck()}>
              <Button class="px-7" onClick={props.onRefresh} size="lg">
                Check again
              </Button>
            </Show>
            <Show when={canPublish()}>
              <Button
                class="px-7"
                disabled={props.checking}
                loading={publishing()}
                onClick={props.onPublish}
                size="lg"
                variant={lead() === "publish" ? "default" : "outline"}
              >
                {failure() ? "Try again" : props.content ? "Publish update" : "Publish"}
              </Button>
            </Show>
            <Show when={canCheck()}>
              <Button class="px-7" disabled={publishing()} loading={props.checking} onClick={check} size="lg">
                {!props.waiting && (props.check === "missing" || props.check === "unavailable") ? "Check again" : "Check"}
              </Button>
            </Show>
          </div>
        </SetupShell>
      }
    >
      <Match when={connected()}>
        <EnsConnected name={props.name} onBack={props.onBack} />
      </Match>
      <Match when={looking()}>
        <SetupShell>
          <section aria-busy="true" aria-live="polite" class="flex flex-col items-center gap-5">
            <Spinner class="size-14 text-primary" />
            <StateText line="This can take a few minutes." title="Looking for your record" />
            <div class="flex justify-center pt-2">
              <Button class="px-7" onClick={() => setRecordShown(true)} size="lg" variant="outline">
                Show record
              </Button>
            </div>
          </section>
        </SetupShell>
      </Match>
    </Switch>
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
