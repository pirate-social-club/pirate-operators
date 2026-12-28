// Planned. Step 4 of setup, after Paper Names/Setup (a2QOO): the TLDs added
// under Domains are on the list already, so most owners only press Continue.
import type { JSX } from "@solidjs/web";
import { For, Show, createSignal } from "solid-js";
import {
  Button,
  IconButton,
  IconCaretRight,
  IconCheckCircle,
  IconCopy,
  IconPlus,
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
  state: "working" | "confirming";
}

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
                        <Show when={tld.state === "working"} fallback={<Spinner class="size-5" />}>
                          <IconCheckCircle class="size-5 text-success" />
                        </Show>
                      </span>
                      <span class="flex min-w-0 flex-1 flex-col">
                        <bdi class="font-medium">.{tld.name}</bdi>
                        <span class="text-sm text-muted-foreground">
                          {tld.state === "working" ? "Free from 8 characters" : "Confirming"}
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
const value = (price: string) => (/^free$/iu.test(price.trim()) ? 0 : Number(price.replaceAll(",", "")));

/** Same rule as in Manage: a shorter name can't cost less, and empty is Off. */
function tooLow(prices: readonly string[]) {
  let most = 0;
  let shown = "";
  for (const [index, price] of prices.entries()) {
    if (!price.trim()) continue;
    const now = value(price);
    if (Number.isNaN(now) || (now <= 0 && index > 0)) return { index, line: "Enter a price, or leave it empty." };
    if (now < most) return { index, line: `At least $${shown}. Shorter names can’t cost less.` };
    most = now;
    shown = price.trim();
  }
  return null;
}

export function UsernamePricePage(props: {
  prices: readonly string[];
  yearly: string;
  onPrice?: (index: number, price: string) => void;
  onYearly?: (price: string) => void;
  onBack?: () => void;
  onSave?: () => void;
}) {
  const problem = () => tooLow(props.prices);
  const field = (label: string, price: () => string, wrong: () => boolean, change: (price: string) => void) => (
    <span
      class={cn(
        "flex h-11 w-28 shrink-0 items-center rounded-[var(--radius-lg)] border bg-background px-4 focus-within:ring-2 focus-within:ring-ring",
        wrong() ? "border-destructive" : "border-input",
      )}
      dir="ltr"
    >
      <Show when={/^\s*[\d.]/u.test(price())}><span aria-hidden="true">$</span></Show>
      <input
        aria-invalid={wrong() ? "true" : undefined}
        aria-label={`${label}, USDm`}
        autocomplete="off"
        class="h-full w-full min-w-0 bg-transparent text-base outline-none placeholder:text-muted-foreground"
        inputmode="decimal"
        onInput={(event) => change(event.currentTarget.value)}
        placeholder="Off"
        value={price()}
      />
    </span>
  );
  return (
    <Page>
      <SetupHeading onBack={props.onBack} title="Price" />
      <section class="flex flex-col gap-2">
        <h2 class="text-sm font-medium text-muted-foreground">In USDm</h2>
        <List label="Prices in USDm">
          <For each={LENGTHS}>
            {(label, index) => (
              <li class="px-4 py-2 lg:py-1">
                <div class="flex items-center gap-3">
                  <span class="min-w-0 flex-1 font-medium">{label}</span>
                  {field(label, () => props.prices[index()] ?? "", () => problem()?.index === index(), (price) => props.onPrice?.(index(), price))}
                </div>
                <Show when={problem()?.index === index()}>
                  <p class="pt-1 text-sm text-destructive-text" role="alert">{problem()!.line}</p>
                </Show>
              </li>
            )}
          </For>
        </List>
      </section>
      <List>
        <li class="flex items-center gap-3 px-4 py-2 lg:py-1">
          <span class="min-w-0 flex-1 font-medium">Every year after the first</span>
          {field("Every year after the first", () => props.yearly, () => false, (price) => props.onYearly?.(price))}
        </li>
      </List>
      <Actions><Button class={action} disabled={problem() !== null} onClick={props.onSave} size="lg">Save</Button></Actions>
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

function Record(props: { record: HandshakeConnectRecord }) {
  const { status, copy } = createClipboardCopy(() => props.record.value);
  return (
    <li class="flex items-center gap-3 py-2 ps-4 pe-2">
      <span class="w-14 shrink-0 text-sm text-muted-foreground">{props.record.type}</span>
      <span class="min-w-0 flex-1 break-all font-mono text-sm" dir="ltr">{formatHandshakeDisplayValue(props.record.value)}</span>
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
