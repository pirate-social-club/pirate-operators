import { createSignal, For, Show } from "solid-js";
import { cn } from "../design-system.ts";
import { SetupAlert, SetupField } from "../setup/setup-shell.tsx";
import { Actions, Hint, Step, SummaryLine, TextAction } from "./preview-parts.tsx";

export interface Band {
  end: string;
  offer: "Unavailable" | "Fixed price" | "Free";
  price: string;
}

export const defaults: Band[] = [
  { end: "7", offer: "Unavailable", price: "" },
  { end: "63", offer: "Free", price: "" },
];
export const example: Band[] = [
  { end: "3", offer: "Unavailable", price: "" },
  { end: "7", offer: "Fixed price", price: "$25.00" },
  { end: "63", offer: "Free", price: "" },
];
const amount = (price: string) => Number(price.replace(/^\$/, ""));
const money = (price: string) =>
  /^\$?\d+(\.\d{1,2})?$/.test(price) && amount(price) > 0 && Number.isFinite(amount(price));
const display = (price: string) => "$" + amount(price).toFixed(2);
const start = (bands: Band[], i: number) => (i === 0 ? 1 : Number(bands[i - 1].end) + 1);

function invalidRange(bands: Band[]) {
  let previous = Infinity;
  for (const [i, band] of bands.entries()) {
    if (!/^\d+$/.test(band.end) || +band.end < start(bands, i) || +band.end > 63)
      return { i, message: "Each range must follow the previous one and end at 63 or fewer characters." };
    if (i === bands.length - 1 && start(bands, i) > 10)
      return { i: i - 1, message: "The last range must start at 10 characters or fewer." };
    if (band.offer === "Fixed price" && !money(band.price))
      return { i, message: "Enter a positive price with up to two decimal places." };
    const price = band.offer === "Free" ? 0 : band.offer === "Unavailable" ? Infinity : amount(band.price);
    if (price > previous) return { i, message: "Prices can only stay the same or fall as names get longer." };
    previous = price;
  }
}

const inputClass =
  "h-11 w-full min-w-0 rounded-lg border border-input bg-background px-2 text-base aria-invalid:border-destructive focus-visible:outline-primary";
export function EditPrices(props: { bands: Band[]; back: () => void; review: (bands: Band[]) => void }) {
  const [bands, setBands] = createSignal(props.bands);
  const error = () => invalidRange(bands());
  const update = (index: number, values: Partial<Band>) =>
    setBands((rows) => rows.map((row, i) => (i === index ? { ...row, ...values } : row)));
  const add = () => {
    const rows = bands();
    const i = rows.findIndex((band, i) => start(rows, i) < Math.min(+band.end, 10));
    if (i < 0) return;
    setBands([...rows.slice(0, i), { ...rows[i], end: String(start(rows, i)) }, ...rows.slice(i)]);
  };
  const grid = "grid grid-cols-[1fr_1.25fr_5rem] items-center gap-2 sm:grid-cols-[1fr_11rem_7rem]";
  return (
    <Step step="usernames" title="Edit first-year prices" back={props.back}>
      <div>
        <div class={cn(grid, "text-sm text-muted-foreground")}>
          <span>Characters</span>
          <span>Offer</span>
          <span>Price</span>
        </div>
        <For each={bands()} keyed={false}>
          {(band, i) => (
            <div class={cn(grid, "border-b border-border-soft py-3")}>
              <div class="flex items-center gap-2">
                <span>{start(bands(), i)}</span>
                <span class="text-sm text-muted-foreground">to</span>
                <input
                  class={cn(inputClass, "max-w-16")}
                  inputmode="numeric"
                  aria-label={`Range ${i + 1} end`}
                  aria-invalid={error()?.i === i ? "true" : undefined}
                  readonly={i === bands().length - 1}
                  value={band().end}
                  onInput={(e) => update(i, { end: e.currentTarget.value })}
                />
              </div>
              <select
                class={inputClass}
                aria-label={`Range ${i + 1} offer`}
                value={band().offer}
                onChange={(e) => update(i, { offer: e.currentTarget.value as Band["offer"] })}
              >
                <option>Unavailable</option>
                <option>Fixed price</option>
                <option>Free</option>
              </select>
              <Show when={band().offer === "Fixed price"}>
                <input
                  class={inputClass}
                  aria-label={`Range ${i + 1} price`}
                  inputmode="decimal"
                  value={band().price}
                  onInput={(e) => update(i, { price: e.currentTarget.value })}
                />
              </Show>
            </div>
          )}
        </For>
        <div class="mt-5">
          <Show when={bands().length < 10}>
            <TextAction onClick={add}>+ Add range</TextAction>
          </Show>
        </div>
      </div>
      <Show when={error()} fallback={<Hint>Prices can only stay the same or fall as names get longer.</Hint>}>
        {(problem) => <SetupAlert>{problem().message}</SetupAlert>}
      </Show>
      <Actions label="Review prices" disabled={!!error()} next={() => props.review(bands())}>
        <TextAction onClick={() => setBands(defaults)}>Reset to defaults</TextAction>
      </Actions>
    </Step>
  );
}

export function Pricing(props: {
  ending: string;
  bands: Band[];
  renewal: string;
  reserved: string;
  back: () => void;
  edit: () => void;
  renew: () => void;
  reserve: () => void;
  next: () => void;
}) {
  return (
    <Step step="usernames" title="Username pricing" back={props.back}>
      <div>
        <div class="flex justify-between">
          <h2 class="text-[17px] font-semibold">First year</h2>
          <TextAction label="Edit first-year prices" onClick={props.edit}>
            Edit
          </TextAction>
        </div>
        <For each={props.bands}>
          {(band, i) => {
            const min = start(props.bands, i());
            const sample = ["wave", "nightowl"].find((v) => min <= v.length && v.length <= +band.end);
            return (
              <SummaryLine value={`${min}–${band.end} characters`} hint={sample && sample + props.ending}>
                {band.offer === "Fixed price" ? display(band.price) : band.offer}
              </SummaryLine>
            );
          }}
        </For>
      </div>
      <Show when={props.bands.some((b) => b.offer === "Free")}>
        <Hint>Each member’s first username is free for a year after approval.</Hint>
      </Show>
      <SummaryLine label="Annual renewal" value={props.renewal + " per name"}>
        <TextAction label="Edit annual renewal" onClick={props.renew}>
          Edit
        </TextAction>
      </SummaryLine>
      <Show when={props.reserved}>
        <Hint>Reserved · {props.reserved}</Hint>
      </Show>
      <div>
        <TextAction onClick={props.reserve}>Reserve specific names</TextAction>
      </div>
      <Actions label="Continue" next={props.next} />
    </Step>
  );
}

export function Renewal(props: { price: string; back: () => void; save: (v: string) => void }) {
  const [price, setPrice] = createSignal(props.price);
  return (
    <Step step="usernames" title="Annual renewal" back={props.back}>
      <div class="grid gap-2">
        <SetupField
          label="Price per username"
          suffix="per year"
          value={price()}
          onInput={setPrice}
          inputmode="decimal"
        />
        <Hint>Members pay this rate from year two.</Hint>
      </div>
      <Hint>Existing usernames keep their original renewal price.</Hint>
      <Actions label="Save price" disabled={!money(price())} next={() => props.save(display(price()))} />
    </Step>
  );
}

export function ReviewPrices(props: {
  bands: Band[];
  ending: string;
  renewal: string;
  edit: () => void;
  save: () => void;
}) {
  const i = props.bands.findIndex((b) => b.offer === "Fixed price");
  if (i < 0) {
    return (
      <Step step="usernames" title="Review paid usernames" back={props.edit}>
        <Hint>There are no paid usernames in these ranges.</Hint>
        <Actions label="Edit prices" next={props.edit} />
      </Step>
    );
  }
  const min = start(props.bands, i);
  const sample = min <= 4 && Number(props.bands[i].end) >= 4 ? "wave" : "wave".padEnd(min, "s").slice(0, min);
  const [change, setChange] = createSignal(false);
  return (
    <Step step="usernames" title="Review paid usernames" back={props.edit}>
      <div>
        <h2 class="font-semibold">
          Example sale · {sample}
          {props.ending}
        </h2>
        <SummaryLine label="First year" value={display(props.bands[i].price)}>
          <TextAction onClick={props.edit}>Edit</TextAction>
        </SummaryLine>
        <SummaryLine label="Payouts" value="Your wallet">
          <TextAction onClick={() => setChange(true)}>Change</TextAction>
        </SummaryLine>
      </div>
      <Show when={change()}>
        <Hint>Wallet changes are unavailable in this preview.</Hint>
      </Show>
      <Hint>Members renew for {props.renewal} a year.</Hint>
      <Actions label="Save prices" next={props.save} />
    </Step>
  );
}
