// Planned. Claiming a handle with more than one TLD, after Paper Names/Claim
// (a2R3C). The choosing step of ChooseHandle with a line for each TLD; waiting,
// done and failed stay as they are there.
import { For, Show, createSignal, createUniqueId, untrack } from "solid-js";
import { Button, IconArrowSquareOut, IconPlus, Modal, ModalContent, ModalTitle } from "../../design-system.ts";
import { StatusGlyph } from "../../ui/error-state.tsx";
import { REMIND_DAYS, dollars, expiryLine, yearly, type OwnedName } from "./names-model.ts";
import { ChoiceRow, Lines, NameField, Row, Rows, focusSheet } from "./names-parts.tsx";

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
      case "available": return yearly("Free", props.renewal(props.tld));
      case "priced": return yearly(answer.price, props.renewal(props.tld));
      case "taken": return "That handle is taken. Try another.";
      case "reserved": return "That handle is reserved. Try another.";
      case "invalid": return "Use letters, numbers, hyphens and emoji.";
      case "emoji": return "Can’t use this emoji.";
      case "used": return `You already have a free handle on .${props.tld}.`;
      default: return "8 or more characters are free.";
    }
  };
  const mark = (tld: string) => {
    const answer = props.answer(tld);
    switch (answer.kind) {
      case "available": return "Free";
      case "priced": return dollars(answer.price);
      case "taken": return "Taken";
      case "reserved": return "Reserved";
      case "used": return "You have one";
      default: return undefined;
    }
  };
  return (
    <Modal open={props.open} forceMobile={props.forceMobile} onOpenChange={(open) => { if (!open) props.onClose(); }}>
      <ModalContent
        mobileSide="bottom"
        hideCloseButtonOnMobile
        class="flex max-h-[90dvh] min-h-[252px] w-full max-w-[440px] flex-col justify-center gap-0 overflow-y-auto outline-none px-5 py-[31px] max-md:max-w-none"
      >
        <form class="flex flex-col" onSubmit={(event) => { event.preventDefault(); if (can(props.tld)) props.onSubmit(); }}>
          <ModalTitle class="mb-5 text-start text-xl font-semibold leading-7">Choose your handle</ModalTitle>
          <NameField label="Handle" value={props.label} placeholder={several() ? "nightowl" : undefined}
            tld={several() ? undefined : props.tld} invalid={wrong()} describedBy={id} onInput={(label) => props.onLabel(label)} />
          <Show when={several()}>
            <div class="mt-3">
              <Rows framed label="Where to claim it">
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
            {chosen().kind === "priced" ? "Continue" : "Claim handle"}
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
    <>
      <Rows label="Handles">
        <For each={props.names}>
          {(owned) => (
            <ChoiceRow group={group} label={owned.name} detail={expiryLine(owned)}
              detailTone={owned.days <= REMIND_DAYS[0] ? "warning" : undefined}
              checked={owned.name === props.shown && owned.days >= 0} disabled={owned.days < 0}
              onChoose={() => props.onShow(owned.name)}
              action={<Button variant="ghost" class="text-primary-text" aria-label={`Renew ${owned.name}`} onClick={() => props.onRenew(owned.name)}>Renew</Button>} />
          )}
        </For>
        <Show when={props.onAdd}>
          {(add) => <Row label="Add handle" left={<IconPlus class="size-5 shrink-0" />} noArrow onOpen={() => add()()} />}
        </Show>
      </Rows>
      <a href={props.market} target="_blank" rel="noopener noreferrer"
        class="flex min-h-11 items-center gap-1.5 self-start rounded font-medium text-primary-text underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        Sell on OpenSea
        <IconArrowSquareOut aria-hidden="true" class="size-4 shrink-0" />
      </a>
    </>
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
  const free = () => props.choices.every((choice) => dollars(choice.price) === "Free");
  const lines = (): readonly (readonly [string, string])[] => [
    ...(chosen() ? [["Expires", chosen()!.expires] as const] : []),
    ...(free() ? [] : [["Paid in", "$USDm"] as const]),
  ];
  const message = () => {
    switch (props.phase) {
      case "waiting": return { kind: "waiting", title: "Renewing…", line: props.name } as const;
      case "done": return { kind: "done", title: props.name, line: `Expires ${chosen()?.expires ?? ""}.` } as const;
      case "failed": return { kind: "failed", title: "Couldn’t renew", line: props.name } as const;
      default: return undefined;
    }
  };
  return (
    <Modal open={props.open} forceMobile={props.forceMobile} onOpenChange={(open) => { if (!open) props.onClose(); }}>
      <ModalContent mobileSide="bottom" hideCloseButtonOnMobile onOpenAutoFocus={focusSheet}
        class="flex min-h-[252px] w-full max-w-[440px] flex-col justify-center gap-5 px-5 py-8 outline-none max-md:max-w-none">
        <Show when={message()} fallback={<>
        <ModalTitle class="break-words text-start text-xl font-semibold leading-7">Renew <bdi>{props.name}</bdi></ModalTitle>
        <Rows framed label="How long">
          <For each={props.choices}>
            {(choice) => (
              <ChoiceRow compact group={group} label={choice.years === 1 ? "1 year" : `${choice.years} years`}
                detail={choice.enough ? undefined : "Not enough"}
                checked={choice.years === years()} disabled={!choice.enough}
                right={<span class="shrink-0 tabular-nums">{dollars(choice.price)}</span>}
                onChoose={() => setYears(choice.years)} />
            )}
          </For>
        </Rows>
        <Lines lines={lines()} />
        <Button size="lg" class="w-full" disabled={!chosen()} onClick={() => { const choice = chosen(); if (choice) props.onRenew(choice.years); }}>Renew</Button>
        </>}>
          {(now) => (
            <div class="flex flex-col items-center text-center">
              <div class="flex max-w-full flex-col items-center" role={now().kind === "failed" ? "alert" : "status"}
                aria-busy={now().kind === "waiting" ? "true" : undefined}>
                <StatusGlyph kind={now().kind} class={now().kind === "waiting" ? "text-primary" : undefined} />
                <ModalTitle class="mt-4 max-w-full break-words text-center text-xl font-semibold leading-7"><bdi>{now().title}</bdi></ModalTitle>
                <p class="mt-2 max-w-full break-words text-muted-foreground"><bdi>{now().line}</bdi></p>
              </div>
              <Show when={now().kind !== "waiting"}>
                <Button class="mt-6 w-full" size="lg" onClick={() => (now().kind === "failed" ? props.onRetry?.() : props.onClose())}>
                  {now().kind === "failed" ? "Try again" : "Done"}
                </Button>
              </Show>
            </div>
          )}
        </Show>
      </ModalContent>
    </Modal>
  );
}
