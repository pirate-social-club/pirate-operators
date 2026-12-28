// Planned. Claiming a handle with more than one TLD, after Paper Names/Claim
// (a2R3C). The choosing step of ChooseHandle with the TLD as a choice; waiting,
// done and failed stay as they are there.
import { For, Show, createUniqueId } from "solid-js";
import { Button, IconPlus, Modal, ModalContent, ModalTitle } from "../../design-system.ts";
import { ChoiceRow, NameField, Row, Rows } from "./names-parts.tsx";

export type NameAnswer =
  | { readonly kind: "empty" | "available" | "reserved" | "emoji" }
  /** `free` is a TLD where the same name can still be claimed. */
  | { readonly kind: "taken"; readonly free?: string }
  | { readonly kind: "priced"; readonly price: string };

export function ChooseHandleOnTld(props: {
  open: boolean;
  label: string;
  tld: string;
  /** With one, the sheet is the approved one without a choice. */
  tlds: readonly string[];
  answer: NameAnswer;
  /** Stories only: force the phone sheet or the desktop dialog. */
  forceMobile?: boolean;
  onLabel: (label: string) => void;
  onTld: (tld: string) => void;
  onSubmit: () => void;
  onClose: () => void;
}) {
  const id = createUniqueId();
  const wrong = () => ["taken", "reserved", "emoji"].includes(props.answer.kind);
  const line = () => {
    const answer = props.answer;
    switch (answer.kind) {
      case "available": return "Available.";
      case "priced": return `${answer.price} the first year.`;
      case "taken": return answer.free ? "Taken." : "That handle is taken. Try another.";
      case "reserved": return "That handle is reserved. Try another.";
      case "emoji": return "Can’t use this emoji.";
      default: return "Free from 8 characters.";
    }
  };
  const elsewhere = () => (props.answer.kind === "taken" ? props.answer.free : undefined);
  return (
    <Modal open={props.open} forceMobile={props.forceMobile} onOpenChange={(open) => { if (!open) props.onClose(); }}>
      <ModalContent
        mobileSide="bottom"
        hideCloseButtonOnMobile
        class="flex max-h-[90dvh] min-h-[252px] w-full max-w-[440px] flex-col justify-center gap-0 overflow-y-auto outline-none px-5 py-[31px] max-md:max-w-none"
      >
        <form class="flex flex-col" onSubmit={(event) => { event.preventDefault(); props.onSubmit(); }}>
          <ModalTitle class="mb-5 text-start text-xl font-semibold leading-7">Choose your handle</ModalTitle>
          <NameField label="Handle" value={props.label} tld={props.tld} tlds={props.tlds} invalid={wrong()}
            describedBy={id} onInput={(label) => props.onLabel(label)} onTld={(tld) => props.onTld(tld)} />
          <div class="mt-2 flex flex-wrap items-center gap-x-1.5 text-start leading-6">
            <p id={id} role="status" class={wrong() ? "text-destructive-text" : "text-muted-foreground"}>{line()}</p>
            <Show when={elsewhere()}>
              {(tld) => (
                <button type="button" onClick={() => props.onTld(tld())}
                  class="rounded font-medium text-primary-text underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  Use <bdi>{props.label}.{tld()}</bdi>
                </button>
              )}
            </Show>
          </div>
          <Button class="mt-4 w-full" size="lg" type="submit"
            disabled={props.answer.kind !== "available" && props.answer.kind !== "priced"}>
            {props.answer.kind === "priced" ? "Continue" : "Claim handle"}
          </Button>
        </form>
      </ModalContent>
    </Modal>
  );
}

/** A member's names, one free on each TLD, and which one their posts show. */
export function HandlesList(props: {
  names: readonly string[];
  shown: string;
  /** TLDs where this member has no name yet. */
  open: readonly string[];
  onShow: (name: string) => void;
  onClaim: (tld: string) => void;
}) {
  const group = createUniqueId();
  return (
    <Rows label="Handles">
      <For each={props.names}>
        {(name) => (
          <ChoiceRow group={group} label={name} checked={name === props.shown}
            detail={name === props.shown ? "Shown on your posts" : undefined} onChoose={() => props.onShow(name)} />
        )}
      </For>
      <For each={props.open}>
        {(tld) => (
          <Row label={`Claim on .${tld}`} left={<IconPlus class="size-5 shrink-0" />} noArrow onOpen={() => props.onClaim(tld)} />
        )}
      </For>
    </Rows>
  );
}
