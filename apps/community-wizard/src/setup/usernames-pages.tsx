// Planned. Step 4 of setup, after Paper Names/Setup (a2QOO): the TLDs added
// under Domains are on the list already, so most owners only press Continue.
import type { JSX } from "@solidjs/web";
import { For, Show, createSignal, untrack } from "solid-js";
import {
  Button,
  IconButton,
  IconCaretRight,
  IconCheckCircle,
  IconCopy,
  IconPlus,
  IconWarningCircle,
  IconX,
  Spinner,
  cn,
} from "../design-system.ts";
import { formatHandshakeCopyAll, formatHandshakeDisplayValue, type HandshakeConnectRecord } from "./handshake-model.ts";
import { SetupField, SetupHeading, SetupNav, SetupShell, createClipboardCopy, type RailStep } from "./setup-shell.tsx";

const STEPS: readonly RailStep[] = ["name", "storage", "addresses", "usernames", "speech", "telegram", "approve"];

function Page(props: { children: JSX.Element }) {
  return <SetupNav value={{ steps: STEPS }}><SetupShell step="usernames">{props.children}</SetupShell></SetupNav>;
}

/** On a phone the main button is last and as wide as the page. */
function Actions(props: { children: JSX.Element }) {
  return <div class="flex flex-col gap-3 pt-2 sm:flex-row sm:justify-end">{props.children}</div>;
}
const action = "w-full sm:w-auto sm:px-7";

function List(props: { label?: string; children: JSX.Element }) {
  return (
    <ul aria-label={props.label} class="flex flex-col divide-y divide-border-soft overflow-hidden rounded-2xl border border-border">
      {props.children}
    </ul>
  );
}
const line = "flex min-h-16 w-full items-center gap-3 px-4 py-3 text-start";
const lineButton = cn(line, "cursor-pointer hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring");

/** The kit's switch, drawn here: setup's styles leave the kit's own one out. */
function OnOff(props: { label: string; checked: boolean; onChange: (on: boolean) => void }) {
  return (
    <span class="relative inline-flex h-7 w-12 shrink-0">
      <input
        aria-label={props.label}
        checked={props.checked}
        class="peer absolute inset-0 z-10 size-full cursor-pointer opacity-0"
        onChange={(event) => props.onChange(event.currentTarget.checked)}
        role="switch"
        type="checkbox"
      />
      <span aria-hidden="true" class={cn(
        "flex size-full items-center rounded-full px-1 transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-ring",
        props.checked ? "justify-end bg-primary" : "justify-start bg-muted-foreground/40",
      )}>
        <span class="size-5 rounded-full bg-foreground" />
      </span>
    </span>
  );
}

export interface SetupTld {
  /** Without the dot. */
  name: string;
  state: "working" | "confirming" | "not-working" | "unknown";
}
const STATE_WORDS: Record<SetupTld["state"], string> = {
  working: "Free from 8 characters",
  confirming: "Confirming",
  "not-working": "Not working",
  unknown: "Couldn’t check",
};

export function UsernamesPage(props: {
  tlds: readonly SetupTld[];
  onBack?: () => void;
  onOpen?: (name: string) => void;
  onAdd?: () => void;
  onContinue?: () => void;
  onSkip?: () => void;
}) {
  return (
    <Page>
      <Show when={props.tlds[0]} fallback={
        <>
          <SetupHeading line="Usernames need a Handshake TLD." onBack={props.onBack} title="Usernames" />
          <Actions>
            <Button class={action} onClick={props.onSkip} size="lg" variant="outline">Skip</Button>
            <Button class={action} onClick={props.onAdd} size="lg">Add TLD</Button>
          </Actions>
        </>
      }>
        {(first) => (
          <>
            <SetupHeading line={{ before: "Members can claim names like ", ltrName: `nightowl.${first().name}`, after: "." }}
              onBack={props.onBack} title="Usernames" />
            <List label="TLDs">
              <For each={props.tlds}>
                {(tld) => (
                  <li>
                    <button class={lineButton} onClick={() => props.onOpen?.(tld.name)} type="button">
                      <span class="grid size-6 shrink-0 place-items-center">
                        <Show when={tld.state === "working"}><IconCheckCircle class="size-5 text-success" /></Show>
                        <Show when={tld.state === "confirming"}><Spinner class="size-5" /></Show>
                        <Show when={tld.state === "not-working"}><IconWarningCircle class="size-5 text-warning" /></Show>
                        <Show when={tld.state === "unknown"}><IconWarningCircle class="size-5 text-muted-foreground" /></Show>
                      </span>
                      <span class="flex min-w-0 flex-1 flex-col">
                        <bdi class="font-medium">.{tld.name}</bdi>
                        <span class={cn("text-sm", tld.state === "not-working" ? "text-warning" : "text-muted-foreground")}>
                          {STATE_WORDS[tld.state]}
                        </span>
                      </span>
                      <IconCaretRight class="size-5 shrink-0 text-muted-foreground" />
                    </button>
                  </li>
                )}
              </For>
              <li>
                <button class={lineButton} onClick={props.onAdd} type="button">
                  <IconPlus class="mx-0.5 size-5 shrink-0" />
                  <span class="font-medium">Add TLD</span>
                </button>
              </li>
            </List>
            <Actions><Button class={action} onClick={props.onContinue} size="lg">Continue</Button></Actions>
          </>
        )}
      </Show>
    </Page>
  );
}

export function UsernameTldPage(props: {
  name: string;
  claims: boolean;
  price: string;
  reserved: number;
  onBack?: () => void;
  onClaims?: (on: boolean) => void;
  onPrice?: () => void;
  onReserved?: () => void;
  onDone?: () => void;
}) {
  return (
    <Page>
      <SetupHeading onBack={props.onBack} title={`.${props.name}`} />
      <List>
        <li class={line}>
          <span class="min-w-0 flex-1 font-medium">Members can claim</span>
          <OnOff checked={props.claims} label="Members can claim" onChange={(on) => props.onClaims?.(on)} />
        </li>
        <li>
          <button class={lineButton} onClick={props.onPrice} type="button">
            <span class="min-w-0 flex-1 font-medium">Price</span>
            <span class="text-muted-foreground">{props.price}</span>
            <IconCaretRight class="size-5 shrink-0 text-muted-foreground" />
          </button>
        </li>
        <li>
          <button class={lineButton} onClick={props.onReserved} type="button">
            <span class="min-w-0 flex-1 font-medium">Reserved names</span>
            <span class="text-muted-foreground">{props.reserved}</span>
            <IconCaretRight class="size-5 shrink-0 text-muted-foreground" />
          </button>
        </li>
      </List>
      <Actions><Button class={action} onClick={props.onDone} size="lg">Done</Button></Actions>
    </Page>
  );
}

const LENGTHS = ["8 or more characters", ...[7, 6, 5, 4, 3, 2].map((length) => `${length} characters`), "1 character"];

/** The same prices as in Manage. 0 is free; without `after` every year costs the same. */
export interface SetupNamePrice {
  first: string;
  after?: string;
  /** Nobody can get a name of this length. */
  off?: boolean;
}
const amount = (price: string) => {
  const text = price.trim().replaceAll(",", "");
  return /^\d+(\.\d+)?$/u.test(text) ? Number(text) : null;
};
const dollars = (price: string) => (amount(price) === 0 ? "Free" : `$${price.trim()}`);
const later = (price: SetupNamePrice) =>
  price.off || price.after === undefined || amount(price.after) === amount(price.first) ? undefined
    : `then ${amount(price.after) === 0 ? "free" : dollars(price.after)}`;

/** Such as "Free–$500". */
export function setupPriceRange(prices: readonly SetupNamePrice[]) {
  const known = prices.filter((price) => !price.off);
  if (!known.length) return "Off";
  const [first, last] = [dollars(known[0]!.first), dollars(known.at(-1)!.first)];
  return first === last ? first : `${first}–${last}`;
}

/** Same rule as in Manage: a shorter name can't cost less, and one that is off is skipped. */
function tooLow(prices: readonly SetupNamePrice[]) {
  let most = 0;
  let shown = "";
  for (const [index, price] of prices.entries()) {
    if (price.off) continue;
    const now = amount(price.first);
    if (now === null) return { index, line: "Enter a price." };
    if (now < most) return { index, line: `At least ${dollars(shown)}. Shorter names can’t cost less.` };
    most = now;
    shown = price.first;
  }
  return null;
}

export function UsernamePricePage(props: {
  prices: readonly SetupNamePrice[];
  onOpen?: (index: number) => void;
  onBack?: () => void;
  onSave?: () => void;
}) {
  const problem = () => tooLow(props.prices);
  return (
    <Page>
      <SetupHeading onBack={props.onBack} title="Price" />
      <section class="flex flex-col gap-2">
        <h2 class="text-sm font-medium text-muted-foreground">Per year, in $USDm</h2>
        <List label="Prices in USDm">
          <For each={LENGTHS}>
            {(label, index) => {
              const price = () => props.prices[index()] ?? { first: "", off: true };
              return (
                <li>
                  <button class={cn(lineButton, "lg:min-h-14 lg:py-1.5")} onClick={() => props.onOpen?.(index())} type="button">
                    <span class="min-w-0 flex-1 font-medium">{label}</span>
                    <span class={cn("flex flex-col text-end tabular-nums", price().off && "text-muted-foreground")}>
                      {price().off ? "Off" : dollars(price().first)}
                      <Show when={later(price())}><span class="text-sm leading-4 text-muted-foreground">{later(price())}</span></Show>
                    </span>
                    <IconCaretRight class="size-5 shrink-0 text-muted-foreground" />
                  </button>
                  <Show when={problem()?.index === index()}>
                    <p class="px-4 pb-3 text-sm text-destructive-text" role="alert">{problem()!.line}</p>
                  </Show>
                </li>
              );
            }}
          </For>
        </List>
      </section>
      <Actions><Button class={action} disabled={problem() !== null} onClick={props.onSave} size="lg">Save</Button></Actions>
    </Page>
  );
}

/** The price of one length. One price for every year is the usual case. */
export function UsernameLengthPage(props: {
  length: number;
  price: SetupNamePrice;
  onBack?: () => void;
  onDone?: (price: SetupNamePrice) => void;
}) {
  const [price, setPrice] = createSignal<SetupNamePrice>(untrack(() => props.price));
  const free = () => props.length === 0;
  const same = () => price().after === undefined;
  const filled = () => amount(price().first) !== null && (same() || amount(price().after!) !== null);
  const ready = () => Boolean(price().off) || (filled() && (free() || amount(price().first)! > 0));
  const line = () => {
    if (price().off) return undefined;
    if (!filled()) return free() ? "0 is free." : undefined;
    return ready() ? undefined : "Only 8 or more characters can be free.";
  };
  const row = "flex items-center gap-3 px-4 py-2";
  // The $ stands next to the field: only the number is typed.
  const field = (label: string, value: () => string, change: (value: string) => void) => (
    <label class="flex shrink-0 cursor-text items-center gap-2" dir="ltr">
      <span aria-hidden="true" class="text-muted-foreground">$</span>
      <span class="flex h-11 w-20 items-center rounded-[var(--radius-lg)] border border-input bg-background px-3 focus-within:ring-2 focus-within:ring-ring">
        <input
          aria-label={`${label}, USDm`}
          autocomplete="off"
          class="h-full w-full min-w-0 bg-transparent text-end text-base tabular-nums outline-none placeholder:text-muted-foreground"
          inputmode="decimal"
          onInput={(event) => {
            const typed = event.currentTarget.value;
            const number = typed.replace(/[^\d.,]/gu, "");
            if (number !== typed) event.currentTarget.value = number;
            change(number);
          }}
          placeholder="0"
          value={value()}
        />
      </span>
    </label>
  );
  return (
    <Page>
      <SetupHeading onBack={props.onBack} title={LENGTHS[props.length]!} />
      <section class="flex flex-col gap-3">
        <List>
          <Show when={!free()}>
            <li class={row}>
              <span class="flex min-h-11 min-w-0 flex-1 items-center font-medium">Available</span>
              <OnOff checked={!price().off} label="Available" onChange={(on) => setPrice((now) => ({ ...now, off: !on }))} />
            </li>
          </Show>
          <Show when={free()}>
            <li class={row}>
              <span class="flex min-h-11 min-w-0 flex-1 items-center font-medium">First year</span>
              <span class="text-muted-foreground">Free</span>
            </li>
            <li class={row}>
              <span class="min-w-0 flex-1 font-medium">Every year after</span>
              {field("Every year after", () => price().after ?? "0", (after) => setPrice({ first: "0", after }))}
            </li>
          </Show>
          <Show when={!free() && !price().off}>
            <li class={row}>
              <span class="min-w-0 flex-1 font-medium">{same() ? "Price per year" : "First year"}</span>
              {field("First year", () => price().first, (first) => setPrice((now) => ({ ...now, first })))}
            </li>
            <li class={row}>
              <span class="flex min-h-11 min-w-0 flex-1 items-center font-medium">Same price every year</span>
              <OnOff checked={same()} label="Same price every year"
                onChange={(on) => setPrice((now) => ({ ...now, after: on ? undefined : now.first }))} />
            </li>
            <Show when={!same()}>
              <li class={row}>
                <span class="min-w-0 flex-1 font-medium">Every year after</span>
                {field("Every year after", () => price().after ?? "", (after) => setPrice((now) => ({ ...now, after })))}
              </li>
            </Show>
          </Show>
        </List>
        <Show when={line()}><p class="text-muted-foreground" role="status">{line()}</p></Show>
      </section>
      <Actions><Button class={action} disabled={!ready()} onClick={() => props.onDone?.(price())} size="lg">Done</Button></Actions>
    </Page>
  );
}

export function UsernameReservedPage(props: {
  tld: string;
  /** The community's own address, which nobody can take. */
  own: string;
  names: readonly string[];
  onChange?: (names: readonly string[]) => void;
  onBack?: () => void;
  onDone?: () => void;
}) {
  const [draft, setDraft] = createSignal("");
  const add = () => {
    const name = draft().trim().toLowerCase();
    if (!name || name === props.own || props.names.includes(name)) return;
    props.onChange?.([...props.names, name]);
    setDraft("");
  };
  return (
    <Page>
      <SetupHeading onBack={props.onBack} title="Reserved names" />
      <form class="flex items-end gap-3" onSubmit={(event) => { event.preventDefault(); add(); }}>
        <div class="min-w-0 flex-1">
          <SetupField label="Username" onInput={setDraft} optional placeholder="name" suffix={`.${props.tld}`} value={draft()} />
        </div>
        <IconButton aria-label="Add reserved name" class="mb-0.5" type="submit" variant="outline"><IconPlus class="size-5" /></IconButton>
      </form>
      <List label="Reserved names">
        <li class={line}>
          <bdi class="min-w-0 flex-1 truncate font-medium">{props.own}.{props.tld}</bdi>
          <span class="text-muted-foreground">Your address</span>
        </li>
        <For each={props.names}>
          {(name) => (
            <li class={line}>
              <bdi class="min-w-0 flex-1 truncate font-medium">{name}.{props.tld}</bdi>
              <IconButton aria-label={`Remove ${name}.${props.tld}`} class="-me-2" variant="ghost"
                onClick={() => props.onChange?.(props.names.filter((one) => one !== name))}>
                <IconX class="size-5 text-muted-foreground" />
              </IconButton>
            </li>
          )}
        </For>
      </List>
      <Actions><Button class={action} onClick={props.onDone} size="lg">Done</Button></Actions>
    </Page>
  );
}

export function AddUsernameTldPage(props: { value: string; onInput?: (value: string) => void; onBack?: () => void; onContinue?: () => void }) {
  return (
    <Page>
      <SetupHeading onBack={props.onBack} title="Add a Handshake TLD" />
      <div class="flex flex-col gap-2">
        <SetupField label="Handshake TLD" onInput={props.onInput} value={props.value} />
        <p class="text-sm text-muted-foreground">
          Members get names like <bdi>nightowl.{props.value.trim().replace(/^\./u, "") || "name"}</bdi>.
        </p>
      </div>
      <Actions><Button class={action} disabled={!props.value.trim()} onClick={props.onContinue} size="lg">Continue</Button></Actions>
    </Page>
  );
}

/** The record that ties the TLD to its names is about 240 characters long. Copy takes all of it. */
const shown = (value: string): string => value.startsWith("names-v5=") ? `${value.slice(0, 28)}…${value.slice(-8)}` : formatHandshakeDisplayValue(value);

function Record(props: { record: HandshakeConnectRecord }) {
  const { status, copy } = createClipboardCopy(() => props.record.value);
  return (
    <li class="flex items-center gap-3 py-2 ps-4 pe-2">
      <span class="w-14 shrink-0 text-sm text-muted-foreground">{props.record.type}</span>
      <span class="min-w-0 flex-1 break-all font-mono text-sm" dir="ltr">{shown(props.record.value)}</span>
      <IconButton aria-label={status() === "copied" ? `${props.record.type} copied` : `Copy ${props.record.type}`} onClick={copy} variant="ghost">
        <IconCopy class="size-[18px] text-muted-foreground" />
      </IconButton>
    </li>
  );
}

export function ConnectUsernameTldPage(props: { name: string; records: readonly HandshakeConnectRecord[]; onBack?: () => void; onCheck?: () => void }) {
  const { status, copy } = createClipboardCopy(() => formatHandshakeCopyAll(props.records));
  return (
    <Page>
      <SetupHeading line={{ before: "In your Handshake wallet, replace all records of ", ltrName: `.${props.name}`, after: " with these." }}
        onBack={props.onBack} title="Connect your Handshake TLD" />
      <List label="Handshake records"><For each={props.records}>{(record) => <Record record={record} />}</For></List>
      <Actions>
        <Button class={action} onClick={copy} size="lg" variant="outline">{status() === "copied" ? "Copied" : "Copy all"}</Button>
        <Button class={action} onClick={props.onCheck} size="lg">Check</Button>
      </Actions>
    </Page>
  );
}

/** Only when the TLD already has another name server. */
export function SwitchUsernameTldPage(props: { name: string; own: string; onBack?: () => void; onOther?: () => void; onContinue?: () => void }) {
  return (
    <Page>
      <SetupHeading line={`Other sites on .${props.name} will stop. ${props.own}.${props.name} keeps working.`}
        onBack={props.onBack} title={`Switch .${props.name}?`} />
      <Actions>
        <Button class={action} onClick={props.onOther} size="lg" variant="outline">Use another TLD</Button>
        <Button class={action} onClick={props.onContinue} size="lg">Continue</Button>
      </Actions>
    </Page>
  );
}
