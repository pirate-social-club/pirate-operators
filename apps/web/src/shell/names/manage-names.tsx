// Planned. Usernames in Manage, after Paper Names/Manage (a2QCW): one line for
// each TLD, and behind it its prices, premium names, reserved names and records.
import type { JSX } from "@solidjs/web";
import { For, Match, Show, Switch as Choose, createEffect, createSignal, untrack } from "solid-js";
import {
  Button,
  IconButton,
  IconCheckCircle,
  IconCopy,
  IconPlus,
  IconWarningCircle,
  IconX,
  Modal,
  ModalContent,
  ModalTitle,
  Spinner,
  Switch,
} from "../../design-system.ts";
import { ErrorState } from "../../ui/error-state.tsx";
import { PageActions } from "../management/page-actions.tsx";
import {
  LENGTHS,
  complete,
  dollars,
  isPercent,
  samePrice,
  priceProblem,
  shortRecord,
  thenPrice,
  yearly,
  type LengthPrices,
  type NamePrice,
  type PremiumName,
  type TldState,
  type UsernameTld,
} from "./names-model.ts";
import { AmountInput, GiftTo, Group, NameField, Row, Rows, SheetMessage, focusSheet, isRecipient, type FindRecipient } from "./names-parts.tsx";

function TldMark(props: { state: TldState; claims: boolean }) {
  return (
    <span class="grid size-6 shrink-0 place-items-center">
      <Show when={props.state === "working" && props.claims}><IconCheckCircle class="size-5 text-success" /></Show>
      <Show when={props.state === "confirming"}><Spinner class="size-5" /></Show>
      <Show when={props.state === "not-working"}><IconWarningCircle class="size-5 text-warning" /></Show>
      <Show when={props.state === "unknown"}><IconWarningCircle class="size-5 text-muted-foreground" /></Show>
      <Show when={props.state === "working" && !props.claims}><span class="size-4 rounded-full border-2 border-muted-foreground" /></Show>
    </span>
  );
}

const STATE_WORDS: Partial<Record<TldState, string>> = { "not-working": "Not working", unknown: "Couldn’t check" };

/** The number of names. "Off" is said here only when the end of the line says something else. */
function tldDetail(tld: UsernameTld): string | undefined {
  if (tld.state === "confirming") return "Confirming";
  const count = tld.claimed === undefined ? undefined : `${tld.claimed} claimed`;
  if (tld.claims || !STATE_WORDS[tld.state]) return count;
  return count ? `Off, ${count}` : "Off";
}

export function TldList(props: {
  tlds: readonly UsernameTld[];
  onOpen: (name: string) => void;
  onAdd: () => void;
}) {
  return (
    <Rows label="TLDs">
      <For each={props.tlds}>
        {(tld) => (
          <Row
            label={`.${tld.name}`}
            detail={tldDetail(tld)}
            left={<TldMark state={tld.state} claims={tld.claims} />}
            value={STATE_WORDS[tld.state] ?? (tld.claims ? undefined : "Off")}
            valueTone={tld.state === "not-working" ? "warning" : undefined}
            onOpen={() => props.onOpen(tld.name)}
          />
        )}
      </For>
      <Row label="Add TLD" left={<IconPlus class="mx-0.5 size-5 shrink-0" />} noArrow onOpen={() => props.onAdd()} />
    </Rows>
  );
}

/** Before the community has a Handshake TLD. */
export function NoTld(props: { onAdd: () => void }) {
  return (
    <>
      <ErrorState page tone="recoverable" title="Add a Handshake TLD first"
        description="Usernames end in it, like nightowl.harbor." />
      <PageActions>
        <Button size="lg" class="w-full md:w-auto md:px-7" onClick={() => props.onAdd()}>Add TLD</Button>
      </PageActions>
    </>
  );
}

const counted = (count: number | undefined, checking?: boolean) =>
  count !== undefined ? String(count) : checking ? "Checking…" : "Couldn’t check";

export function TldPage(props: {
  tld: UsernameTld;
  /** A price or number that is missing could not be read, which is not "Off" or 0. */
  price?: string;
  premium?: number;
  reserved?: number;
  /** The community's own address on this TLD, when anybody could take it. */
  openAddress?: string;
  /** A change is on its way, or waits for its next confirmation. */
  saving?: "saving" | "next";
  onSaving?: () => void;
  /** Still being read for the first time, so a missing value doesn't say it failed. */
  checking?: { readonly price?: boolean; readonly names?: boolean };
  /** Later, once names can be auctioned. */
  auctions?: number;
  onClaims: (on: boolean) => void;
  /** While a change is being saved. */
  claimsBusy?: boolean;
  /** A page that can't be opened yet has no arrow; one that can't be changed has no button. */
  onSales?: (on: boolean) => void;
  onPrice?: () => void;
  onPremium?: () => void;
  onReserved?: () => void;
  onGift?: () => void;
  onAuctions?: () => void;
  onRecords: () => void;
}) {
  const wrong = () => props.tld.state === "not-working";
  return (
    <>
      <Show when={props.saving}>
        <Rows>
          <Row label={props.saving === "next" ? NEXT_PART : "Saving…"} left={props.saving === "saving" ? <Spinner class="size-5" /> : undefined}
            onOpen={props.onSaving} />
        </Rows>
      </Show>
      <Rows>
        <Row
          label="Members can claim"
          right={
            <Switch aria-label="Members can claim" checked={props.tld.claims} disabled={props.claimsBusy}
              onChange={(on: boolean) => props.onClaims(on)} />
          }
        />
        {/* The switch does both. Either half can end up alone, on purpose or because the page closed in between. */}
        <Show when={props.tld.sales !== undefined && props.tld.sales !== props.tld.claims}>
          <Row label={props.tld.sales ? "Paid names are on" : "Paid names are off"}
            right={<Show when={props.onSales}>{(change) => <Button size="sm" variant="secondary" onClick={() => change()(!props.tld.sales)}>{props.tld.sales ? "Turn off" : "Turn on"}</Button>}</Show>} />
        </Show>
        <Row label="Claimed" value={counted(props.tld.claimed)} />
      </Rows>
      <Rows>
        <Row label="Price" value={props.price ?? (props.checking?.price ? "Checking…" : "Couldn’t check")} onOpen={props.onPrice} />
        <Row label="Premium names" value={counted(props.premium, props.checking?.names)} onOpen={props.onPremium} />
        <Row label="Reserved names" value={counted(props.reserved, props.checking?.names)} onOpen={props.onReserved}
          note={props.openAddress ? `${props.openAddress}.${props.tld.name} isn’t reserved.` : undefined} />
        <Show when={props.auctions !== undefined}>
          <Row label="Auctions" value={String(props.auctions)} onOpen={() => props.onAuctions?.()} />
        </Show>
      </Rows>
      <Show when={props.onGift}>
        {(gift) => <Rows><Row label="Gift a name" onOpen={() => gift()()} /></Rows>}
      </Show>
      <Rows>
        <Row
          label="Handshake records"
          value={props.tld.state !== "working" ? STATE_WORDS[props.tld.state] ?? "Confirming" : <IconCheckCircle aria-hidden="false" aria-label="Correct" role="img" class="size-5 text-success" />}
          valueTone={wrong() ? "warning" : undefined}
          onOpen={() => props.onRecords()}
        />
      </Rows>
    </>
  );
}

/** The lines that set one price. One price for every year is the usual case; the
 * switch adds a second field for the years after the first. */
function PriceLines(props: {
  value: NamePrice;
  /** A short length can be off. For 8 or more characters the TLD's own switch does
   * that, and a premium name is removed instead. */
  canBeOff?: boolean;
  /** Names of 8 or more characters: the first year is always free, only later ones have a price. */
  firstFree?: boolean;
  onChange: (price: NamePrice) => void;
}) {
  const same = () => props.value.after === undefined;
  const line = () => {
    if (props.value.off) return undefined;
    if (!complete(props.value, true)) return props.firstFree ? "0 is free." : undefined;
    return complete(props.value, Boolean(props.firstFree)) ? undefined : "Only 8 or more characters can be free.";
  };
  return (
    <div class="flex flex-col gap-3">
      <Rows framed>
        <Show when={props.canBeOff}>
          <Row label="Available" right={<Switch aria-label="Available" checked={!props.value.off}
            onChange={(on: boolean) => props.onChange({ ...props.value, off: !on })} />} />
        </Show>
        <Show when={props.firstFree}>
          <Row label="First year" value="Free" />
          <Row label="Every year after" right={
            <AmountInput dollar label="Every year after, USDm" placeholder="0" value={props.value.after ?? "0"}
              onInput={(after) => props.onChange({ first: "0", after })} />} />
        </Show>
        <Show when={!props.firstFree && !props.value.off}>
          <Row label={same() ? "Price per year" : "First year"} right={
            <AmountInput dollar label="First year, USDm" placeholder="0" value={props.value.first}
              onInput={(first) => props.onChange({ ...props.value, first })} />} />
          <Row label="Same price every year" right={<Switch aria-label="Same price every year" checked={same()}
            onChange={(on: boolean) => props.onChange({ ...props.value, after: on ? undefined : props.value.first })} />} />
          <Show when={!same()}>
            <Row label="Every year after" right={
              <AmountInput dollar label="Every year after, USDm" placeholder="0" value={props.value.after ?? ""}
                onInput={(after) => props.onChange({ ...props.value, after })} />} />
          </Show>
        </Show>
      </Rows>
      <Show when={line()}><p role="status" class="text-muted-foreground">{line()}</p></Show>
    </div>
  );
}

function PriceSheet(props: {
  open: boolean;
  title: string;
  ready: boolean;
  button: string;
  forceMobile?: boolean;
  children: JSX.Element;
  onRemove?: () => void;
  onDone: () => void;
  onClose: () => void;
}) {
  return (
    <Modal open={props.open} forceMobile={props.forceMobile} onOpenChange={(open) => { if (!open) props.onClose(); }}>
      <ModalContent mobileSide="bottom" hideCloseButtonOnMobile onOpenAutoFocus={focusSheet} class="flex w-full outline-none max-w-[440px] flex-col gap-5 px-5 py-8 max-md:max-w-none">
        <ModalTitle class="text-start text-xl font-semibold leading-7">{props.title}</ModalTitle>
        <form class="flex flex-col gap-5" onSubmit={(event) => { event.preventDefault(); if (props.ready) props.onDone(); }}>
          {props.children}
          <div class="flex flex-col gap-2">
            <Button size="lg" type="submit" class="w-full" disabled={!props.ready}>{props.button}</Button>
            <Show when={props.onRemove}>
              {(remove) => <Button size="lg" type="button" variant="ghost" class="w-full text-destructive-text" onClick={() => remove()()}>Remove</Button>}
            </Show>
          </div>
        </form>
      </ModalContent>
    </Modal>
  );
}

/** Every length on one line. Pressing it opens its price. */
function LengthList(props: {
  prices: LengthPrices;
  forceMobile?: boolean;
  /** Stories only: open one length. */
  editing?: number;
  onEditingChange?: (editing: boolean) => void;
  /** Without it the prices are only shown. */
  onPrice?: (index: number, price: NamePrice) => void;
}) {
  const [at, setAt] = createSignal<number | null>(untrack(() => props.editing ?? null));
  const [draft, setDraft] = createSignal<NamePrice>(untrack(() => props.prices[props.editing ?? 0] ?? { first: "" }));
  const problem = () => priceProblem(props.prices);
  const free = () => at() === 0;
  createEffect(() => at() !== null, (editing) => { props.onEditingChange?.(editing); });
  return (
    <>
      <Rows label="Prices in USDm">
        <For each={LENGTHS}>
          {(length, index) => {
            const price = () => props.prices[index()] ?? { first: "", off: true };
            return (
              <Row
                label={length}
                value={price().varies ? "Varies" : price().off ? "Off" : dollars(price().first)}
                valueTone={price().varies || price().off ? undefined : "price"}
                valueDetail={price().varies ? undefined : thenPrice(price())}
                note={props.onPrice && problem()?.index === index() ? problem()!.line : undefined}
                onOpen={props.onPrice ? () => { setDraft(price()); setAt(index()); } : undefined}
              />
            );
          }}
        </For>
      </Rows>
      <PriceSheet open={at() !== null} title={LENGTHS[at() ?? 0]!} button="Done" forceMobile={props.forceMobile}
        ready={complete(draft(), free())} onClose={() => setAt(null)}
        onDone={() => { const index = at(); if (index !== null) props.onPrice?.(index, draft()); setAt(null); }}>
        <PriceLines canBeOff={!free()} firstFree={free()} value={draft()} onChange={setDraft} />
      </PriceSheet>
    </>
  );
}

export interface NamePercents {
  /** Off the price for whoever pays with the community's coin, at its exchange rate. */
  readonly discount: string;
  /** What the TLD gets when a member sells their name. */
  readonly royalty: string;
}

export function PricePage(props: {
  prices: LengthPrices;
  percents: NamePercents;
  /** The community's own coin, once it has one. */
  coin?: string;
  /** Stories only: open one length, and on a phone. */
  editing?: number;
  forceMobile?: boolean;
  onDirtyChange?: (dirty: boolean) => void;
  /** Without it the page only shows what is set, and follows it. */
  onSave?: (prices: LengthPrices, percents: NamePercents) => void;
}) {
  const start = untrack(() => ({ prices: props.prices, percents: props.percents }));
  const [prices, setPrices] = createSignal<LengthPrices>(start.prices);
  const [percents, setPercents] = createSignal(start.percents);
  const wrong = (value: string) => value.trim() !== "" && !isPercent(value);
  const same = () => prices().every((price, at) => samePrice(price, props.prices[at]!))
    && Number(percents().discount) === Number(props.percents.discount) && Number(percents().royalty) === Number(props.percents.royalty);
  const [editingPrice, setEditingPrice] = createSignal(false);
  createEffect(() => editingPrice() || !same(), (dirty) => { props.onDirtyChange?.(dirty); });
  const blocked = () => same() || priceProblem(prices()) !== null || wrong(percents().discount) || wrong(percents().royalty);
  return (
    <>
      <Group label="Per year, in $USDm">
        <LengthList prices={props.onSave ? prices() : props.prices} editing={props.editing} forceMobile={props.forceMobile}
          onEditingChange={setEditingPrice}
          onPrice={props.onSave ? (index, price) => setPrices((now) => now.map((one, at) => (at === index ? price : one))) : undefined} />
      </Group>
      <Rows>
        <Show when={props.coin}>
          {(coin) => (
            <Row label={`Discount with ${coin()}`} value={props.onSave ? undefined : `${props.percents.discount}%`} right={props.onSave &&
              <AmountInput percent label={`Discount with ${coin()}, percent`} placeholder="0" value={percents().discount}
                invalid={wrong(percents().discount)} onInput={(discount) => setPercents((now) => ({ ...now, discount }))} />} />
          )}
        </Show>
        <Row label="Royalty" detail="When a name is resold" value={props.onSave ? undefined : `${props.percents.royalty}%`} right={props.onSave &&
          <AmountInput percent label="Royalty, percent" placeholder="0" value={percents().royalty}
            invalid={wrong(percents().royalty)} onInput={(royalty) => setPercents((now) => ({ ...now, royalty }))} />} />
      </Rows>
      <Show when={props.onSave}>
        {(save) => (
          <PageActions>
            <Button size="lg" class="w-full md:w-auto md:px-7" disabled={blocked()} onClick={() => save()(prices(), percents())}>Save</Button>
          </PageActions>
        )}
      </Show>
    </>
  );
}

/** The community gives a name away: the first year is free, whatever it costs. */
export function GiftNamePage(props: {
  tld: string;
  /** What every year after the first costs for this name, or undefined while there is none. */
  after: (label: string) => string | undefined;
  find: FindRecipient;
  /** Stories only. */
  label?: string;
  to?: string;
  onGift: (label: string, to: string) => void;
}) {
  const [label, setLabel] = createSignal(untrack(() => props.label ?? ""));
  const [to, setTo] = createSignal(untrack(() => props.to ?? ""));
  const after = () => props.after(label().trim());
  const ready = () => after() !== undefined && isRecipient(props.find(to().trim()));
  return (
    <form class="contents" onSubmit={(event) => { event.preventDefault(); if (ready()) props.onGift(label().trim(), to().trim()); }}>
      <div class="flex flex-col gap-1.5">
        <span aria-hidden="true" class="font-medium">Username</span>
        <NameField label="Username" placeholder="name" value={label()} tld={props.tld} onInput={setLabel} />
      </div>
      <GiftTo value={to()} find={props.find} onInput={setTo} />
      <Show when={after()}>{(price) => <p role="status" class="text-muted-foreground">{yearly("0", price())}</p>}</Show>
      <PageActions><Button size="lg" type="submit" class="w-full md:w-auto md:px-7" disabled={!ready()}>Gift</Button></PageActions>
    </form>
  );
}

/** The server takes this many names in one save. */
const PER_SAVE = 16;
const SAVE_FIRST = "Save before adding more.";
const NEXT_PART = "Confirm the next part";

/** Names with their own price, whatever their length costs. */
export function PremiumNamesPage(props: {
  tld: string;
  names: readonly PremiumName[];
  /** Stories only: open the sheet, and on a phone. */
  adding?: PremiumName;
  forceMobile?: boolean;
  onDirtyChange?: (dirty: boolean) => void;
  /** Without it the page only shows the names, and follows them. */
  onSave?: (names: readonly PremiumName[]) => void;
}) {
  const start = untrack(() => ({ names: props.names, adding: props.adding }));
  const [names, setNames] = createSignal(start.names);
  const [draft, setDraft] = createSignal<PremiumName | null>(start.adding ?? null);
  // The name being changed; null while a new one is added.
  const [open, setOpen] = createSignal<string | null>(null);
  const label = () => draft()?.label.trim() ?? "";
  const changed = (one: string) => {
    const before = props.names.find((item) => item.label === one)?.price;
    const now = names().find((item) => item.label === one)?.price;
    return !before || !now ? before !== now : !samePrice(before, now);
  };
  const changes = () => [...new Set([...props.names, ...names()].map((one) => one.label))].filter(changed).length;
  createEffect(() => Boolean(draft()) || changes() > 0, (dirty) => { props.onDirtyChange?.(dirty); });
  const full = () => changes() >= PER_SAVE;
  // At the limit only what is already part of this save can still be changed.
  const canOpen = (item: PremiumName) => props.onSave && item.by === undefined && (!full() || changed(item.label));
  const ready = () => {
    const now = draft();
    return Boolean(now && label() && complete(now.price, false)
      && (open() !== null || !names().some((item) => item.label === label())));
  };
  const close = () => setDraft(null);
  const done = () => {
    const now = draft();
    if (!now || !ready()) return;
    const next = { label: label(), price: now.price };
    setNames((list) => open() === null ? [...list, next] : list.map((one) => (one.label === open() ? next : one)));
    close();
  };
  return (
    <>
      <Group label="Per year, in $USDm">
        <Rows label="Premium names">
          <For each={props.onSave ? names() : props.names} keyed={(item) => item.label}>
            {(item) => (
              <Row label={`${item().label}.${props.tld}`} detail={item().by} value={dollars(item().price.first)} valueTone="price"
                valueDetail={thenPrice(item().price)}
                onOpen={canOpen(item()) ? () => { setOpen(item().label); setDraft(item()); } : undefined} />
            )}
          </For>
          <Show when={props.onSave} fallback={<Show when={!props.names.length}><Row label="No premium names" /></Show>}>
            <Show when={!full()} fallback={<Row label={SAVE_FIRST} />}>
              <Row label="Add name" left={<IconPlus class="size-5 shrink-0" />} noArrow
                onOpen={() => { setOpen(null); setDraft({ label: "", price: { first: "" } }); }} />
            </Show>
          </Show>
        </Rows>
      </Group>
      <Show when={props.onSave}>
        {(save) => (
          <PageActions>
            <Button size="lg" class="w-full md:w-auto md:px-7" disabled={changes() === 0} onClick={() => save()(names())}>Save</Button>
          </PageActions>
        )}
      </Show>
      <PriceSheet open={draft() !== null} title={open() === null ? "Add name" : `${open()}.${props.tld}`}
        button={open() === null ? "Add" : "Done"} ready={ready()} forceMobile={props.forceMobile} onDone={done} onClose={close}
        onRemove={open() === null ? undefined : () => { setNames((list) => list.filter((one) => one.label !== open())); close(); }}>
        <Show when={open() === null}>
          <div class="flex flex-col gap-1.5">
            <span aria-hidden="true" class="font-medium">Username</span>
            <NameField label="Username" value={draft()?.label ?? ""} tld={props.tld}
              onInput={(next) => setDraft((now) => ({ label: next, price: now?.price ?? { first: "" } }))} />
          </div>
        </Show>
        <PriceLines value={draft()?.price ?? { first: "" }}
          onChange={(price) => setDraft((now) => ({ label: now?.label ?? "", price }))} />
      </PriceSheet>
    </>
  );
}

/** Names nobody can take. The community's own address belongs to them. */
export function ReservedNamesPage(props: {
  tld: string;
  /** The community's address on this TLD. Missing when it has none here. */
  own?: string;
  /** Anybody could take that address: it has to be reserved first. */
  ownOpen?: boolean;
  onReserveOwn?: () => void;
  names: readonly string[];
  /** Kept for one wallet or an auction. `by` says which, such as "For an auction". */
  held?: readonly { readonly label: string; readonly by: string }[];
  onDirtyChange?: (dirty: boolean) => void;
  /** Without it the names are only shown, and followed. */
  onSave?: (names: readonly string[]) => void;
}) {
  const [names, setNames] = createSignal(untrack(() => props.names));
  const [draft, setDraft] = createSignal("");
  const shown = () => (props.onSave ? names() : props.names);
  const changes = () => names().filter((one) => !props.names.includes(one)).length + props.names.filter((one) => !names().includes(one)).length;
  createEffect(() => Boolean(draft()) || changes() > 0, (dirty) => { props.onDirtyChange?.(dirty); });
  const full = () => changes() >= PER_SAVE;
  const add = () => {
    const name = draft().trim().toLowerCase();
    if (!name || full() || name === props.own || names().includes(name) || props.held?.some((one) => one.label === name)) return;
    setNames((list) => [...list, name]);
    setDraft("");
  };
  return (
    <>
      <Show when={props.onSave}>
        <form class="flex flex-col gap-1.5" onSubmit={(event) => { event.preventDefault(); add(); }}>
          <span aria-hidden="true" class="font-medium">Username</span>
          <div class="flex items-center gap-3">
            <div class="min-w-0 flex-1">
              <NameField label="Username" placeholder="name" value={draft()} tld={props.tld} onInput={setDraft} />
            </div>
            <IconButton aria-label="Add reserved name" type="submit" variant="outline" disabled={full()}><IconPlus class="size-5" /></IconButton>
          </div>
          <Show when={full()}><p role="status" class="text-muted-foreground">{SAVE_FIRST}</p></Show>
        </form>
      </Show>
      <Rows label="Reserved names">
        <Show when={props.own}>
          {(own) => (
            <Row label={`${own()}.${props.tld}`} value={props.ownOpen ? "Not reserved" : "Your address"} valueTone={props.ownOpen ? "warning" : undefined}
              right={<Show when={props.ownOpen && props.onReserveOwn}>{(reserve) => <Button size="sm" variant="secondary" onClick={() => reserve()()}>Reserve</Button>}</Show>} />
          )}
        </Show>
        <Show when={!props.onSave && !props.own && !props.names.length && !props.held?.length}><Row label="No reserved names" /></Show>
        <For each={shown()}>
          {(name) => (
            <Row label={`${name}.${props.tld}`} right={
              <Show when={props.onSave}>
                <IconButton aria-label={`Remove ${name}.${props.tld}`} class="-me-2" variant="ghost" disabled={full() && props.names.includes(name)}
                  onClick={() => setNames((list) => list.filter((one) => one !== name))}>
                  <IconX class="size-5 text-muted-foreground" />
                </IconButton>
              </Show>
            } />
          )}
        </For>
        <For each={props.held}>
          {(one) => <Row label={`${one.label}.${props.tld}`} value={one.by} />}
        </For>
      </Rows>
      <Show when={props.onSave}>
        {(save) => (
          <PageActions>
            <Button size="lg" class="w-full md:w-auto md:px-7" disabled={changes() === 0} onClick={() => save()(names())}>Save</Button>
          </PageActions>
        )}
      </Show>
    </>
  );
}

export type SavePhase = "preparing" | "wallet" | "saving" | "unsure" | "next" | "done" | "rejected" | "failed" | "part" | "changed" | "wrong-wallet" | "owner";

const SAVE_WORDS = {
  preparing: ["waiting", "One moment…", ""],
  wallet: ["waiting", "Confirm in your wallet", ""],
  saving: ["waiting", "Saving…", "This can take a few minutes. You can leave this page."],
  done: ["done", "Saved", ""],
  rejected: ["failed", "Not confirmed", "Nothing was changed."],
  failed: ["failed", "Couldn’t save", "Nothing was changed."],
  part: ["failed", "Couldn’t save everything", "Try again to save the rest."],
  changed: ["failed", "Something changed", "Check the page and save again."],
  "wrong-wallet": ["failed", "Wrong wallet", "Use the wallet that manages this TLD."],
  owner: ["failed", "The owner has to do this", "Your wallet can’t change it."],
} as const;

/** After Save: the wallet, then the wait until the chain has it. A save with several parts asks for each one. */
export function SaveSheet(props: {
  open: boolean;
  phase: SavePhase;
  /** How many parts this save has, and how many are saved. */
  steps?: number;
  saved?: number;
  /** The wallet that has to confirm, when it is another one. */
  wallet?: string;
  /** Stories only. */
  forceMobile?: boolean;
  waitingForDelivery?: boolean;
  /** Opens the wallet for the next part. */
  onNext: () => void;
  /** The wallet gave no answer: look once more whether the change arrived. */
  onCheck?: () => void;
  /** The moderator saw that the wallet sent nothing: start over with a new preview. Leave it out until a newer block has been read. */
  onAgain?: () => void;
  onRetry: () => void;
  onClose: () => void;
}) {
  const words = () => (props.phase === "next" || props.phase === "unsure" ? SAVE_WORDS.preparing : SAVE_WORDS[props.phase]);
  const again = () => ["rejected", "failed", "part", "wrong-wallet"].includes(props.phase);
  return (
    <Modal open={props.open} forceMobile={props.forceMobile} onOpenChange={(open) => { if (!open) props.onClose(); }}>
      <ModalContent mobileSide="bottom" hideCloseButtonOnMobile onOpenAutoFocus={focusSheet}
        class="flex min-h-[252px] w-full max-w-[440px] flex-col justify-center px-5 py-8 outline-none max-md:max-w-none">
        <Choose fallback={
          <SheetMessage kind={words()[0]} title={words()[1]} leave={props.phase === "saving"}
            line={props.phase === "wrong-wallet" && props.wallet ? `Use ${props.wallet}.` : words()[2]}
            onRetry={again() ? () => props.onRetry() : undefined} onClose={() => props.onClose()} />
        }>
          <Match when={props.phase === "next"}>
            <div class="flex flex-col items-center text-center">
              <ModalTitle class="text-center text-xl font-semibold leading-7">{NEXT_PART}</ModalTitle>
              <p role="status" class="mt-2 text-muted-foreground">{`${props.saved ?? 1} of ${props.steps ?? 2} saved`}</p>
              <Button size="lg" class="mt-6 w-full" onClick={() => props.onNext()}>Confirm</Button>
            </div>
          </Match>
          <Match when={props.phase === "unsure"}>
            <div class="flex flex-col items-center text-center">
              <ModalTitle class="text-center text-xl font-semibold leading-7">Not confirmed yet</ModalTitle>
              <p role="status" class="mt-2 text-muted-foreground">{props.waitingForDelivery
                ? "An earlier transaction is still pending. Check again before saving."
                : "Look in your wallet. If nothing was sent or is waiting there, save again."}</p>
              <Button size="lg" class="mt-6 w-full" onClick={() => props.onCheck?.()}>Check again</Button>
              <Button size="lg" variant="secondary" class="mt-3 w-full" disabled={!props.onAgain} onClick={() => props.onAgain?.()}>Save again</Button>
            </div>
          </Match>
        </Choose>
      </ModalContent>
    </Modal>
  );
}

export interface TldRecord {
  readonly type: string;
  /** What it has to be. Copy takes this one, whatever was found. Missing for a record
   * that should not be there, and for a DS before the zone is signed. */
  readonly value?: string;
  /** What is there instead, when it is wrong. */
  readonly found?: string;
  readonly state: "ok" | "wrong" | "missing" | "unknown";
}

export function RecordsPage(props: { records: readonly TldRecord[]; onCheck: () => void }) {
  const wrong = () => props.records.filter((record) => record.state === "wrong" || record.state === "missing").length;
  const unknown = () => props.records.some((record) => record.state === "unknown");
  return (
    <>
      <Show when={wrong()}><p role="alert" class="text-destructive-text">{wrong() === 1 ? "The marked record is wrong." : "The marked records are wrong."}</p></Show>
      <Show when={!wrong() && unknown()}><p role="status" class="text-muted-foreground">Couldn’t check the records.</p></Show>
      <Rows label="Handshake records">
        <For each={props.records}>
          {(record) => (
            <li class="flex items-center gap-3 py-2.5 ps-4 pe-2">
              <span class="w-14 shrink-0 text-sm text-muted-foreground">{record.type}</span>
              <span class="flex min-w-0 flex-1 flex-col gap-0.5 text-sm">
                <Show when={record.value ?? record.found} fallback={<span class="text-muted-foreground">Not ready yet</span>}>
                  {(value) => <span dir="ltr" class="break-all font-mono">{shortRecord(value())}</span>}
                </Show>
                <Show when={record.state === "wrong" && !record.value && record.found}><span class="text-destructive-text">Remove this one</span></Show>
                <Show when={record.state === "missing"}><span class="text-destructive-text">Missing</span></Show>
                <Show when={record.state === "wrong" && record.value && record.found}>
                  {(found) => <span class="text-destructive-text">Now <span dir="ltr" class="break-all font-mono">{shortRecord(found())}</span></span>}
                </Show>
              </span>
              <Show when={record.state === "ok"}>
                <IconCheckCircle aria-hidden="false" aria-label="Correct" role="img" class="size-5 shrink-0 text-success" />
              </Show>
              <Show when={record.state === "wrong" || record.state === "missing"}>
                <IconWarningCircle aria-hidden="false" aria-label="Wrong" role="img" class="size-5 shrink-0 text-destructive-text" />
              </Show>
              <Show when={record.value} fallback={<span aria-hidden="true" class="size-11 shrink-0" />}>
                {(value) => (
                  <IconButton aria-label={`Copy ${record.type}`} variant="ghost"
                    onClick={() => void navigator.clipboard.writeText(value()).catch(() => {})}>
                    <IconCopy class="size-[18px] text-muted-foreground" />
                  </IconButton>
                )}
              </Show>
            </li>
          )}
        </For>
      </Rows>
      <PageActions>
        <Button size="lg" class="w-full md:w-auto md:px-7" onClick={() => props.onCheck()}>Check</Button>
      </PageActions>
    </>
  );
}
