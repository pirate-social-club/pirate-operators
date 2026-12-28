// Planned. Claiming a handle with more than one TLD, after Paper Names/Claim
// (a2R3C). The choosing step of ChooseHandle with a line for each TLD; waiting,
// done and failed stay as they are there.
import { For, Show, createSignal, createUniqueId, untrack } from "solid-js";
import { Button, IconGift, IconPlus, Modal, ModalContent, ModalTitle } from "../../design-system.ts";
import { dollars, yearly } from "./names-model.ts";
import { ChoiceRow, GiftTo, NameField, Row, Rows, focusSheet, type FindRecipient } from "./names-parts.tsx";

export type NameAnswer =
  | { readonly kind: "empty" | "available" | "taken" | "reserved" | "emoji" }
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
      case "emoji": return "Can’t use this emoji.";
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
                      label={`${props.answer(tld).kind === "emoji" ? "" : props.label}.${tld}`}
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

/** A member's names, one free on each TLD, and which one their posts show. */
export function HandlesList(props: {
  names: readonly string[];
  /** Names somebody gave them, with who it was. */
  gifts?: Readonly<Record<string, string>>;
  shown: string;
  /** TLDs where this member has no name yet. */
  open: readonly string[];
  onShow: (name: string) => void;
  onClaim: (tld: string) => void;
  onGift?: () => void;
}) {
  const group = createUniqueId();
  return (
    <Rows label="Handles">
      <For each={props.names}>
        {(name) => (
          <ChoiceRow group={group} label={name} checked={name === props.shown}
            detail={name === props.shown ? "Shown on your posts" : props.gifts?.[name] ? `From ${props.gifts[name]}` : undefined} onChoose={() => props.onShow(name)} />
        )}
      </For>
      <For each={props.open}>
        {(tld) => (
          <Row label={`Claim on .${tld}`} left={<IconPlus class="size-5 shrink-0" />} noArrow onOpen={() => props.onClaim(tld)} />
        )}
      </For>
      <Show when={props.onGift && props.names.length}>
        <Row label="Gift a name" left={<IconGift class="size-5 shrink-0" />} noArrow onOpen={() => props.onGift?.()} />
      </Show>
    </Rows>
  );
}

/** Gives one of the member's names to somebody else. */
export function GiftNameSheet(props: {
  open: boolean;
  names: readonly string[];
  find: FindRecipient;
  /** Stories only. */
  name?: string;
  to?: string;
  forceMobile?: boolean;
  onGift: (name: string, to: string) => void;
  onClose: () => void;
}) {
  const group = createUniqueId();
  const [picked, setPicked] = createSignal<string | null>(untrack(() => props.name ?? null));
  const [to, setTo] = createSignal(untrack(() => props.to ?? ""));
  const name = () => props.names.find((one) => one === picked()) ?? (props.names.length === 1 ? props.names[0]! : "");
  const ready = () => Boolean(name() && props.find(to().trim()));
  return (
    <Modal open={props.open} forceMobile={props.forceMobile} onOpenChange={(open) => { if (!open) props.onClose(); }}>
      <ModalContent mobileSide="bottom" hideCloseButtonOnMobile onOpenAutoFocus={focusSheet} class="flex w-full outline-none max-w-[440px] flex-col gap-5 px-5 py-8 max-md:max-w-none">
        <ModalTitle class="text-start text-xl font-semibold leading-7">Gift a name</ModalTitle>
        <form class="flex flex-col gap-5" onSubmit={(event) => { event.preventDefault(); if (ready()) props.onGift(name(), to().trim()); }}>
          <Rows framed label="Name">
            <For each={props.names}>
              {(one) => <ChoiceRow compact group={group} label={one} checked={one === name()} onChoose={() => setPicked(one)} />}
            </For>
          </Rows>
          <GiftTo value={to()} find={props.find} onInput={setTo} />
          <Button size="lg" type="submit" class="w-full" disabled={!ready()}>Gift</Button>
        </form>
      </ModalContent>
    </Modal>
  );
}
