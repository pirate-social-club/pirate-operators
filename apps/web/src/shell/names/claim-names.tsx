// Planned. Claiming a handle with more than one TLD, after Paper Names/Claim
// (a2R3C). The choosing step of ChooseHandle with a line for each TLD; waiting,
// done and failed stay as they are there.
import { For, Show, createSignal, createUniqueId, untrack } from "solid-js";
import { Button, IconArrowSquareOut, IconPlus, Modal, ModalContent, ModalTitle } from "../../design-system.ts";
import { liveStatusLocale, liveStatusLocaleAttrs } from "../../live-status-locale.ts";
import { nameText, yearsText } from "./names-locale.ts";
import { REMIND_DAYS, dollars, expiryLine, isFree, yearly, type OwnedName } from "./names-model.ts";
import { ChoiceRow, Lines, NameField, Row, Rows, SheetMessage, focusSheet } from "./names-parts.tsx";

const language = () => liveStatusLocaleAttrs(liveStatusLocale());

export type NameAnswer =
  /** `invalid`: it has a character no name can have. `used`: the member has their one free name on this TLD already. */
  | { readonly kind: "empty" | "available" | "taken" | "reserved" | "invalid" | "emoji" | "used" }
  | { readonly kind: "priced"; readonly price: string };

export function ChooseHandleOnTld(props: {
  open: boolean;
  label: string;
  tld: string;
  /** With one, the sheet is the approved one. With more, each TLD has its own line. */
  tlds: readonly string[];
  answer: (tld: string) => NameAnswer;
  /** What every year after the first costs on a TLD. */
  renewal: (tld: string) => string;
  /** Stories only: force the phone sheet or the desktop dialog. */
  forceMobile?: boolean;
  onLabel: (label: string) => void;
  onTld: (tld: string) => void;
  onSubmit: () => void;
  onClose: () => void;
}) {
  const id = createUniqueId();
  const group = createUniqueId();
  const several = () => props.tlds.length > 1;
  const can = (tld: string) => ["available", "priced"].includes(props.answer(tld).kind);
  const chosen = () => props.answer(props.tld);
  const anywhere = () => props.tlds.some(can);
  /** The name itself can't be used, or nobody can still get it. */
  const wrong = () => chosen().kind !== "empty" && !anywhere();
  const line = () => {
    const answer = chosen();
    switch (answer.kind) {
      case "available": return yearly("0", props.renewal(props.tld));
      case "priced": return yearly(answer.price, props.renewal(props.tld));
      case "taken": return nameText("taken");
      case "reserved": return nameText("reserved");
      case "invalid": return nameText("invalid");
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
        <form class="flex flex-col" onSubmit={(event) => { event.preventDefault(); if (can(props.tld)) props.onSubmit(); }}>
          <ModalTitle class="mb-5 text-start text-xl font-semibold leading-7">{nameText("choose")}</ModalTitle>
          <NameField label={nameText("handle")} value={props.label} placeholder={several() ? "nightowl" : undefined}
            tld={several() ? undefined : props.tld} invalid={wrong()} describedBy={id} onInput={(label) => props.onLabel(label)} />
          <Show when={several()}>
            <div class="mt-3">
              <Rows framed label={nameText("where")}>
                <For each={props.tlds}>
                  {(tld) => (
                    <ChoiceRow
                      compact
                      group={group}
                      label={`${["emoji", "invalid"].includes(props.answer(tld).kind) ? "" : props.label}.${tld}`}
                      checked={tld === props.tld && can(tld)}
                      disabled={!can(tld)}
                      right={<span class={can(tld) ? "shrink-0" : "shrink-0 text-muted-foreground"}>{mark(tld)}</span>}
                      onChoose={() => props.onTld(tld)}
                    />
                  )}
                </For>
              </Rows>
            </div>
          </Show>
          <p id={id} role="status" class={`mt-2 text-start leading-6 ${wrong() ? "text-destructive-text" : "text-muted-foreground"}`}>
            {line()}
          </p>
          <Button class="mt-4 w-full" size="lg" type="submit" disabled={!can(props.tld)}>
            {nameText(chosen().kind === "priced" ? "next" : "claim")}
          </Button>
        </form>
      </ModalContent>
    </Modal>
  );
}

/** A member's names on this community's TLDs. The marked one is on their posts. */
export function HandlesList(props: {
  names: readonly OwnedName[];
  shown: string;
  onShow: (name: string) => void;
  onRenew: (name: string) => void;
  /** Missing once the member has a free name on every TLD. */
  onAdd?: () => void;
  /** Where names are sold and sent. The app has no page for that. */
  market: string;
}) {
  const group = createUniqueId();
  return (
    <div {...language()} class="flex flex-col gap-6">
      <Rows label={nameText("handles")}>
        <For each={props.names}>
          {(owned) => (
            <ChoiceRow group={group} label={owned.name} detail={expiryLine(owned)}
              detailTone={owned.days <= REMIND_DAYS[0] ? "warning" : undefined}
              checked={owned.name === props.shown && owned.days >= 0} disabled={owned.days < 0}
              onChoose={() => props.onShow(owned.name)}
              action={<Button variant="ghost" class="text-primary-text" aria-label={`${nameText("renew")} ${owned.name}`} onClick={() => props.onRenew(owned.name)}>{nameText("renew")}</Button>} />
          )}
        </For>
        <Show when={props.onAdd}>
          {(add) => <Row label={nameText("add")} left={<IconPlus class="size-5 shrink-0" />} noArrow onOpen={() => add()()} />}
        </Show>
      </Rows>
      <a href={props.market} target="_blank" rel="noopener noreferrer"
        class="flex min-h-11 items-center gap-1.5 self-start rounded font-medium text-primary-text underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        {nameText("sell")}
        <IconArrowSquareOut aria-hidden="true" class="size-4 shrink-0" />
      </a>
    </div>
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
