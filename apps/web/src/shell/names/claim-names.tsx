// Planned. Claiming a handle with more than one TLD, after Paper Names/Claim
// (a2R3C). ChooseHandle with a line for each TLD, and its words for waiting and done.
import { For, Show, createSignal, createUniqueId, untrack } from "solid-js";
import { Button, IconArrowSquareOut, IconPlus, Modal, ModalContent, ModalTitle, Spinner } from "../../design-system.ts";
import { ErrorState } from "../../ui/error-state.tsx";
import { liveStatusLocale, liveStatusLocaleAttrs } from "../../live-status-locale.ts";
import { nameText, yearsText } from "./names-locale.ts";
import { REMIND_DAYS, dollars, expiryLine, isFree, yearly, type OwnedName } from "./names-model.ts";
import { ChoiceRow, Lines, NameField, Row, Rows, SheetMessage, focusSheet } from "./names-parts.tsx";

const language = () => liveStatusLocaleAttrs(liveStatusLocale());

export type NameAnswer =
  /** `invalid`: it has a character no name can have. `used`: the member has their one free name on this TLD already. */
  /** `hyphens`: one stands where it can't. `short`: it has a price, and only free names can be had here.
   *  `paused`: nobody can claim on this TLD now. `unchecked`: the check got no answer. */
  | { readonly kind: "empty" | "checking" | "unchecked" | "available" | "taken" | "reserved" | "invalid" | "hyphens" | "emoji" | "used" | "short" | "paused" }
  | { readonly kind: "priced"; readonly price: string };

export function ChooseHandleOnTld(props: {
  open: boolean;
  label: string;
  tld: string;
  /** Keep a single remaining choice explicit when the previous one disappears. */
  retiredTld?: string;
  tlds: readonly string[];
  answer: (tld: string) => NameAnswer;
  /** What every year after the first costs on a TLD. */
  renewal: (tld: string) => string;
  /** Stories only: force the phone sheet or the desktop dialog. */
  forceMobile?: boolean;
  onLabel: (label: string) => void;
  onTld: (tld: string) => void;
  onSubmit: () => void;
  /** Recheck the displayed TLDs that made Try again available. */
  onCheck?: (tlds: readonly string[]) => void;
  /** From the press on, one centred message. `slow` is waiting that takes long. */
  phase?: "waiting" | "slow" | "done" | "failed";
  /** Back to the choice after a failure. */
  onRetry?: () => void;
  onClose: () => void;
}) {
  const id = createUniqueId();
  const publication = createUniqueId();
  const group = createUniqueId();
  const needsChoice = () => !props.tld || !!props.retiredTld;
  const showChoices = () => props.tlds.length > 1 || needsChoice();
  const can = (tld: string) => ["available", "priced"].includes(props.answer(tld).kind);
  const canClaim = () => !needsChoice() && can(props.tld);
  const chosen = () => props.answer(props.tld);
  const anywhere = () => props.tlds.some(can);
  /** The name itself can't be used, or nobody can still get it. */
  const wrong = () => !["empty", "checking", "unchecked", "paused"].includes(chosen().kind) && !anywhere();
  const uncheckedTlds = () => (needsChoice() || !anywhere() ? props.tlds : [props.tld])
    .filter((tld) => props.answer(tld).kind === "unchecked");
  const unchecked = () => uncheckedTlds().length > 0;
  const message = () => {
    const line = `${props.label}.${props.tld}`;
    switch (props.phase) {
      case "waiting": return { kind: "waiting", title: nameText("claiming"), line } as const;
      case "slow": return { kind: "waiting", title: nameText("stillClaiming"), line } as const;
      case "done": return { kind: "done", title: line, line: nameText("ready") } as const;
      case "failed": return { kind: "failed", title: nameText("claimFailed"), line } as const;
      default: return undefined;
    }
  };
  const line = () => {
    const answer = chosen();
    if (!props.tld && !props.retiredTld) return nameText("where");
    if (props.retiredTld) {
      if (!props.tlds.includes(props.tld)) return nameText("retired", { tld: `.${props.retiredTld}` });
      if (answer.kind === "available" || answer.kind === "priced") return nameText("where");
    }
    switch (answer.kind) {
      case "available": return yearly("0", props.renewal(props.tld));
      case "priced": return yearly(answer.price, props.renewal(props.tld));
      case "taken": return nameText("taken");
      case "reserved": return nameText("reserved");
      case "invalid": return nameText("invalid");
      case "hyphens": return nameText("hyphens");
      case "short": return nameText("short");
      case "paused": return nameText("paused", { tld: `.${props.tld}` });
      case "checking": return nameText("checking");
      case "unchecked": return nameText("unchecked");
      case "emoji": return nameText("emoji");
      case "used": return nameText("used", { tld: `.${props.tld}` });
      default: return nameText("hint");
    }
  };
  const mark = (tld: string) => {
    const answer = props.answer(tld);
    switch (answer.kind) {
      case "available": return nameText("free");
      case "priced": return dollars(answer.price);
      case "taken": return nameText("markTaken");
      case "reserved": return nameText("markReserved");
      case "used": return nameText("markUsed");
      case "paused": return nameText("markPaused");
      default: return undefined;
    }
  };
  return (
    <Modal open={props.open} forceMobile={props.forceMobile} onOpenChange={(open) => { if (!open) props.onClose(); }}>
      <ModalContent
        {...language()}
        mobileSide="bottom"
        hideCloseButtonOnMobile
        class="flex max-h-[90dvh] min-h-[252px] w-full max-w-[440px] flex-col justify-center gap-0 overflow-y-auto outline-none px-5 py-[31px] max-md:max-w-none"
      >
        <Show when={message()} fallback={
        <form class="flex flex-col" onSubmit={(event) => {
          event.preventDefault();
          const retry = uncheckedTlds();
          if (retry.length) props.onCheck?.(retry);
          else if (canClaim()) props.onSubmit();
        }}>
          <ModalTitle class="mb-5 text-start text-xl font-semibold leading-7">{nameText("choose")}</ModalTitle>
          <NameField label={nameText("handle")} value={props.label} placeholder={showChoices() ? "nightowl" : undefined}
            tld={showChoices() ? undefined : props.tld} invalid={wrong()} describedBy={id} onInput={(label) => props.onLabel(label)} />
          <Show when={showChoices() && props.tlds.length > 0}>
            <div class="mt-3">
              <Rows framed label={nameText("where")}>
                <For each={props.tlds}>
                  {(tld) => (
                    <ChoiceRow
                      compact
                      group={group}
                      label={`${["emoji", "invalid", "hyphens"].includes(props.answer(tld).kind) ? "" : props.label}.${tld}`}
                      checked={tld === props.tld && canClaim()}
                      disabled={!can(tld)}
                      right={<span class={can(tld) ? "shrink-0" : "shrink-0 text-muted-foreground"}>{mark(tld)}</span>}
                      onChoose={() => props.onTld(tld)}
                    />
                  )}
                </For>
              </Rows>
            </div>
          </Show>
          <p id={id} role="status" class={`mt-2 text-start leading-6 ${wrong() || unchecked() ? "text-destructive-text" : "text-muted-foreground"}`}>
            {line()}
          </p>
          <p id={publication} class="mt-2 text-start text-sm text-muted-foreground">{nameText("claimPublic")}</p>
          <Button class="mt-4 w-full" size="lg" type="submit" aria-describedby={publication} disabled={!canClaim() && !unchecked()}>
            {nameText(unchecked() ? "tryAgain" : chosen().kind === "priced" ? "next" : "claim")}
          </Button>
        </form>
        }>
          {(now) => (
            <SheetMessage kind={now().kind} title={now().title} line={now().line} leave={props.phase === "slow"}
              onRetry={() => props.onRetry?.()} onClose={() => props.onClose()} />
          )}
        </Show>
      </ModalContent>
    </Modal>
  );
}

export type ClearNotice = "checkingClear" | "cleared" | "clearChanged" | "clearUnavailable" | "clearUnconfirmed";

/** A member's names on this community's TLDs. The marked one is on their posts. */
export function HandlesList(props: {
  names: readonly OwnedName[];
  shown: string;
  onShow: (name: string) => void;
  onClear?: () => void;
  onRefresh?: () => void;
  refreshing?: boolean;
  switching?: boolean;
  clearNotice?: ClearNotice;
  /** Missing where names can’t be renewed. */
  onRenew?: (name: string) => void;
  /** Missing once the member has a free name on every TLD. */
  onAdd?: () => void;
  /** Where names are sold and sent. The app has no page for that. */
  market: string;
  /** Before the names are there, or when they couldn't be read. */
  state?: "loading" | "failed";
  onReload?: () => void;
  /** The last choice was not kept; the mark is back on the one before. */
  notKept?: boolean;
}) {
  const group = createUniqueId();
  const publication = createUniqueId();
  return (
    <Show when={!props.state} fallback={
      <Show when={props.state === "failed"} fallback={
        <div {...language()} role="status" aria-label={nameText("loading")} class="grid min-h-[50dvh] place-items-center">
          <Spinner class="size-10 text-muted-foreground" decorative />
        </div>
      }>
        <ErrorState {...language()} page="whole" error headingLevel="h2" tone="failed" title={nameText("loadFailed")}
          primaryAction={{ label: nameText("tryAgain"), onClick: () => props.onReload?.() }} />
      </Show>
    }>
    <div {...language()} class="flex flex-col gap-6" role="group"
      aria-describedby={props.names.length ? publication : undefined}>
      <Show when={props.notKept}><p role="alert" class="text-destructive-text">{nameText("showFailed")}</p></Show>
      <Show when={props.names.length}>
        <p id={publication} class="text-sm text-muted-foreground">{nameText("choosePublic")}</p>
      </Show>
      <Show when={props.clearNotice}>
        {(notice) => {
          const failed = () => notice() !== "checkingClear" && notice() !== "cleared";
          return <p role={failed() ? "alert" : "status"} class={failed() ? "text-destructive-text" : undefined}>{nameText(notice())}</p>;
        }}
      </Show>
      <Rows label={nameText("handles")}>
        <For each={props.names}>
          {(owned) => (
            <ChoiceRow group={group} label={owned.name} detail={expiryLine(owned)}
              detailTone={owned.days <= REMIND_DAYS[0] ? "warning" : undefined}
              checked={owned.name === props.shown && owned.days >= 0} disabled={props.switching || owned.days < 0}
              onChoose={() => props.onShow(owned.name)}
              action={props.onRenew ? <Button variant="ghost" class="text-primary-text" aria-label={`${nameText("renew")} ${owned.name}`} onClick={() => props.onRenew?.(owned.name)}>{nameText("renew")}</Button> : undefined} />
          )}
        </For>
        <Show when={!props.names.length && !props.onAdd}><Row label={nameText("none")} /></Show>
        <Show when={props.onAdd}>
          {(add) => <Row label={nameText("add")} left={<IconPlus class="size-5 shrink-0" />} noArrow onOpen={() => add()()} />}
        </Show>
      </Rows>
      <Show when={props.onRefresh}>
        <Button variant="ghost" type="button" class="self-start text-primary-text"
          disabled={props.switching || props.refreshing} onClick={() => props.onRefresh?.()}>{nameText("refreshHandles")}</Button>
      </Show>
      <Show when={props.onClear && props.shown}>
        <Button variant="ghost" type="button" class="self-start text-primary-text" aria-describedby={publication}
          disabled={props.switching || props.refreshing} onClick={() => props.onClear?.()}>{nameText("clearPublic")}</Button>
      </Show>
      <Show when={props.names.length}>
      <a href={props.market} target="_blank" rel="noopener noreferrer"
        class="flex min-h-11 items-center gap-1.5 self-start rounded font-medium text-primary-text underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        {nameText("sell")}
        <IconArrowSquareOut aria-hidden="true" class="size-4 shrink-0" />
      </a>
      </Show>
    </div>
    </Show>
  );
}

export interface RenewChoice {
  readonly years: number;
  /** For all these years together. 0 is free. */
  readonly price: string;
  /** When the name expires then. */
  readonly expires: string;
  readonly enough: boolean;
}

export function RenewName(props: {
  open: boolean;
  name: string;
  choices: readonly RenewChoice[];
  /** From the press on, one centred message, as when claiming. The wallet may ask twice. */
  phase?: "waiting" | "done" | "failed";
  /** Back to the choice after a failure. */
  onRetry?: () => void;
  /** Stories only. */
  forceMobile?: boolean;
  onRenew: (years: number) => void;
  onClose: () => void;
}) {
  const group = createUniqueId();
  const [years, setYears] = createSignal(untrack(() => props.choices.find((choice) => choice.enough)?.years));
  const chosen = () => props.choices.find((choice) => choice.years === years());
  const free = () => props.choices.every((choice) => isFree(choice.price));
  const lines = (): readonly (readonly [string, string])[] => [
    ...(chosen() ? [[nameText("expires"), chosen()!.expires] as const] : []),
    ...(free() ? [] : [[nameText("paidIn"), "$USDm"] as const]),
  ];
  const message = () => {
    switch (props.phase) {
      case "waiting": return { kind: "waiting", title: nameText("renewing"), line: props.name } as const;
      case "done": return { kind: "done", title: props.name, line: `${nameText("expiresOn", { date: chosen()?.expires ?? "" })}.` } as const;
      case "failed": return { kind: "failed", title: nameText("renewFailed"), line: props.name } as const;
      default: return undefined;
    }
  };
  return (
    <Modal open={props.open} forceMobile={props.forceMobile} onOpenChange={(open) => { if (!open) props.onClose(); }}>
      <ModalContent {...language()} mobileSide="bottom" hideCloseButtonOnMobile onOpenAutoFocus={focusSheet}
        class="flex min-h-[252px] w-full max-w-[440px] flex-col justify-center gap-5 px-5 py-8 outline-none max-md:max-w-none">
        <Show when={message()} fallback={<>
        <ModalTitle class="break-words text-start text-xl font-semibold leading-7">{nameText("renew")} <bdi>{props.name}</bdi></ModalTitle>
        <Rows framed label={nameText("howLong")}>
          <For each={props.choices}>
            {(choice) => (
              <ChoiceRow compact group={group} label={yearsText(choice.years)}
                detail={choice.enough ? undefined : nameText("notEnough")}
                checked={choice.years === years()} disabled={!choice.enough}
                right={<span class="shrink-0 tabular-nums">{dollars(choice.price)}</span>}
                onChoose={() => setYears(choice.years)} />
            )}
          </For>
        </Rows>
        <Lines lines={lines()} />
        <Button size="lg" class="w-full" disabled={!chosen()} onClick={() => { const choice = chosen(); if (choice) props.onRenew(choice.years); }}>{nameText("renew")}</Button>
        </>}>
          {(now) => (
            <SheetMessage kind={now().kind} title={now().title} line={now().line} onRetry={() => props.onRetry?.()} onClose={() => props.onClose()} />
          )}
        </Show>
      </ModalContent>
    </Modal>
  );
}
