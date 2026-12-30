import { render, type JSX } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { PriceOfOneLength } from "../src/shell/names/manage-names.stories.tsx";
import { PricePage } from "../src/shell/names/manage-names.tsx";
import { BidSheet, NewAuction } from "../src/shell/names/name-store.tsx";
import { inArabic } from "./story-language.ts";

let dispose: () => void;
let restore: (() => void) | undefined;

function mount(view: () => JSX.Element, arabic = false) {
  if (arabic) restore = inArabic();
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(view, host);
  flush();
  return host;
}

afterEach(() => {
  dispose?.();
  restore?.();
  restore = undefined;
  document.body.replaceChildren();
});

const dialog = () => vi.waitFor(() => {
  const sheet = document.querySelector<HTMLElement>('[role="dialog"]');
  expect(sheet).toBeTruthy();
  return sheet!;
});

function edit(field: HTMLInputElement, data: string, inputType = "insertText") {
  field.setRangeText(data, field.selectionStart!, field.selectionEnd!, "end");
  field.dispatchEvent(new InputEvent("input", { bubbles: true, inputType, data }));
  flush();
}

function paste(field: HTMLInputElement, text: string) {
  field.select();
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { getData: () => text } });
  if (field.dispatchEvent(event)) edit(field, text, "insertFromPaste");
  flush();
}

test.each([false, true])("a bid stays exact while typing, replacing and deleting digits (Arabic %s)", async (arabic) => {
  const bid = vi.fn();
  mount(() => <BidSheet open name="echo.harbor" least={125} most={412.4} available="$412.40"
    onBid={bid} onClose={vi.fn()} />, arabic);
  const sheet = await dialog();
  const field = sheet.querySelector("input")!;
  const action = sheet.querySelector("form button") as HTMLButtonElement;
  expect(field.getAttribute("aria-label")).toBe(arabic ? "المبلغ بعملة \u2066USDm\u2069" : "Amount, USDm");
  expect(field.closest("[dir]")?.getAttribute("dir")).toBe("ltr");
  for (const digit of "١۳٫٠") {
    edit(field, digit);
    expect(action.disabled).toBe(true);
  }
  expect(field.value).toBe("١۳٫٠");
  field.setSelectionRange(1, 2);
  edit(field, "٢۵");
  expect(field.value).toBe("١٢۵٫٠");
  expect(field.selectionStart).toBe(3);
  expect(action.disabled).toBe(false);
  field.setSelectionRange(4, 5);
  edit(field, "", "deleteContentBackward");
  expect(field.value).toBe("١٢۵٫");
  expect(action.disabled).toBe(true);
  edit(field, "۰");
  action.click();
  expect(bid.mock.calls).toEqual([["125.0"]]);
});

test("a malformed paste cannot submit a stale bid, even by submitting the form directly", async () => {
  const bid = vi.fn();
  mount(() => <BidSheet open name="echo.harbor" least={125} most={412.4} available="$412.40"
    onBid={bid} onClose={vi.fn()} />);
  const sheet = await dialog();
  const field = sheet.querySelector("input")!;
  const form = sheet.querySelector("form")!;
  const action = form.querySelector("button")!;
  for (const text of ["", "13٫0", "١٣٫٠", "-125", "+125", "1e25", "1.25e2", "0x82", "$$125", "12$5", "١۲x٥", "1\n25", "12 5", "1x25",
    "125.", "125٫", "125..0", "125٫.0", "12٬5", "125,1,0", "125.0000000000000000000",
    "124.999999999999999999", "412.400000000000000001"]) {
    paste(field, "130");
    expect(action.disabled).toBe(false);
    paste(field, text);
    expect(action.disabled, text).toBe(true);
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  }
  expect(bid).not.toHaveBeenCalled();
  for (const text of ["١٢٥٫٠٠", "۱۲۵٫۲۵", "125.000000000000000001", "412.400000000000000000"]) {
    paste(field, text);
    action.click();
  }
  expect(bid.mock.calls).toEqual([["125.00"], ["125.25"], ["125.000000000000000001"], ["412.400000000000000000"]]);
});

test("a falling auction compares the start and floor through the final USDm digit", () => {
  const start = vi.fn();
  const host = mount(() => <NewAuction tld="harbor" label="echo" kind="drops" onStart={start} />);
  const price = host.querySelector<HTMLInputElement>('[aria-label="Starts at, USDm"]')!;
  const floor = host.querySelector<HTMLInputElement>('[aria-label="Lowest price, USDm"]')!;
  const action = host.querySelector("button")!;
  paste(price, "١٢٥٫٠٠٠٠٠٠٠٠٠٠٠٠٠٠٠٠٠١");
  for (const text of ["125.000000000000000002", "125.0000000000000000001", "-20", "0", "١٢٥٫"]) {
    paste(floor, text);
    expect(action.disabled, text).toBe(true);
  }
  paste(floor, "125.000000000000000001");
  const days = host.querySelector<HTMLInputElement>('[aria-label="Days"]')!;
  for (const text of ["+7", "1e2", "7.5"]) {
    paste(days, text);
    expect(action.disabled).toBe(true);
  }
  paste(days, "٧");
  action.click();
  paste(price, "125.000000000000000000");
  expect(action.disabled).toBe(true);
  paste(price, "2e2");
  expect(action.disabled).toBe(true);
  expect(start.mock.calls).toEqual([[{ kind: "drops", label: "echo", start: "125.000000000000000001",
    lowest: "125.000000000000000001", days: "7" }]]);
});

test.each([false, true])("typing and paste agree, including ambiguous commas (Arabic %s)", async (arabic) => {
  const bid = vi.fn();
  mount(() => <BidSheet open name="echo.harbor" least={0} most={2000000} available="$2,000,000"
    onBid={bid} onClose={vi.fn()} />, arabic);
  const sheet = await dialog();
  const field = sheet.querySelector("input")!;
  const action = sheet.querySelector("form button") as HTMLButtonElement;
  const type = (text: string) => {
    field.select();
    for (const digit of text) edit(field, digit);
  };
  for (const enter of [type, (text: string) => paste(field, text)]) {
    for (const [text, amount] of [
      ["25,5", "25.5"], ["0,234", "0.234"], ["1000,500", "1000.500"], ["1,234.50", "1234.50"],
      ["1,234٫50", "1234.50"], ["1٬234", "1234"], ["1,234,567", "1234567"], [" $۱۲۵ ", "125"],
    ]) {
      enter(text);
      expect(field.value).toBe(text);
      action.click();
      expect(bid.mock.calls).toEqual([[amount]]);
      bid.mockClear();
    }
    for (const text of ["1,", "1,234.", "12,34,567", "1.234,50", "١٢٬٣٤,٥", "1 234", "25 USDm", "12,345", "1,000", "1,234"]) {
      enter(text);
      expect(field.value).toBe(text);
      expect(action.disabled, text).toBe(true);
    }
    expect(field.getAttribute("aria-invalid")).toBe("true");
    const hint = document.getElementById(field.getAttribute("aria-describedby")!);
    expect(hint?.textContent).toBe(arabic ? "\u20661234\u2069 أم \u20661.234\u2069؟" : "1234 or 1.234?");
    field.setSelectionRange(1, 2);
    edit(field, ".");
    action.click();
    expect(bid.mock.calls).toEqual([["1.234"]]);
    bid.mockClear();
  }
  field.select();
  for (const [digit, disabled] of [["1", false], [",", true], ["2", false], ["3", false], ["4", true], [".", true], ["5", false]] as const) {
    edit(field, digit);
    expect(action.disabled).toBe(disabled);
  }
  action.click();
  expect(bid.mock.calls).toEqual([["1234.5"]]);
});

test("Settings restores an ambiguous edit and its question when prices are reopened or copied", async () => {
  const save = vi.fn();
  const host = mount(() => <PricePage prices={[{ first: "0" }, { first: "25" }]} editing={1}
    percents={{ discount: "0", royalty: "0" }} onSave={save} />);
  const sheet = await dialog();
  const first = () => sheet.querySelector<HTMLInputElement>('[aria-label="First year, USDm"]');
  const done = sheet.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const toggle = (label: string) => {
    sheet.querySelector<HTMLInputElement>('input[aria-label="' + label + '"]')!.click();
    flush();
  };
  paste(first()!, "1,234");
  toggle("Available");
  expect(first()).toBeNull();
  toggle("Available");
  toggle("Same price every year");
  const later = sheet.querySelector<HTMLInputElement>('[aria-label="Every year after, USDm"]')!;
  for (const field of [first()!, later]) {
    expect(field.value).toBe("1,234");
    expect(document.getElementById(field.getAttribute("aria-describedby")!)?.textContent).toBe("1234 or 1.234?");
    expect(done.disabled).toBe(true);
    field.setSelectionRange(5, 5);
    edit(field, ".50");
    expect(field.getAttribute("aria-describedby")).toBeNull();
  }
  expect(done.disabled).toBe(false);
  done.click();
  flush();
  [...host.querySelectorAll("button")].find((button) => button.textContent === "Save")!.click();
  expect(save.mock.calls[0]?.[0][1]).toMatchObject({ first: "1234.50", after: "1234.50" });
});

test("committing an unavailable length retains both previous prices and discards rejected edits", async () => {
  const save = vi.fn();
  const host = mount(() => <PricePage prices={[{ first: "0" }, { first: "25", after: "50" }]} editing={1}
    percents={{ discount: "0", royalty: "0" }} onSave={save} />);
  const sheet = await dialog();
  paste(sheet.querySelector<HTMLInputElement>('[aria-label="First year, USDm"]')!, "1,234");
  paste(sheet.querySelector<HTMLInputElement>('[aria-label="Every year after, USDm"]')!, "60$");
  const done = sheet.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  expect(done.disabled).toBe(true);
  sheet.querySelector<HTMLInputElement>('input[aria-label="Available"]')!.click();
  flush();
  done.click();
  flush();
  [...host.querySelectorAll("button")].find((button) => button.textContent === "Save")!.click();
  expect(save.mock.calls[0]?.[0][1]).toEqual({ first: "25", after: "50", off: true });
});

test.each(["1,234", "60$"])("turning off a length after entering %s cannot quote a renewal or enable Gift", async (text) => {
  const host = mount(PriceOfOneLength.render as () => JSX.Element);
  const button = (name: string) => [...host.querySelectorAll("button")].find((item) => item.textContent === name)!;
  const sheet = await dialog();
  const done = sheet.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  paste(sheet.querySelector<HTMLInputElement>('[aria-label="First year, USDm"]')!, text);
  expect(done.disabled).toBe(true);
  sheet.querySelector<HTMLInputElement>('input[aria-label="Available"]')!.click();
  flush();
  expect(done.disabled).toBe(false);
  done.click();
  flush();
  button("Save").click();
  flush();
  button("Gift a name").click();
  flush();
  const username = host.querySelector<HTMLInputElement>('[aria-label="Username"]')!;
  paste(username, "waves");
  paste(host.querySelector<HTMLInputElement>('[aria-label="To, username or wallet address"]')!, "tidal.harbor");
  const form = username.closest("form")!;
  expect.soft(form.textContent).not.toContain("per year");
  expect.soft(button("Gift").disabled).toBe(true);
  paste(username, "waves1");
  expect(form.textContent).toContain("Free, then $5 per year.");
  expect(button("Gift").disabled).toBe(false);
});

test("Settings saves the displayed price and enforces royalty precision", async () => {
  const save = vi.fn();
  const host = mount(() => <PricePage prices={[{ first: "0" }, { first: "1.000" }]} editing={1}
    percents={{ discount: "0", royalty: "0" }} onSave={save} />);
  const sheet = await dialog();
  const field = sheet.querySelector<HTMLInputElement>('[aria-label="First year, USDm"]')!;
  const done = sheet.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const showsPrice = (price: string) => [...host.querySelectorAll("span")].some((item) => item.textContent === price);
  expect(showsPrice("$1.00")).toBe(true);
  field.select();
  for (const digit of "25,5") edit(field, digit);
  expect(field.value).toBe("25,5");
  edit(field, "00");
  expect(field.value).toBe("25,500");
  expect(done.disabled).toBe(true);
  field.setSelectionRange(2, 3);
  edit(field, ".");
  expect(field.value).toBe("25.500");
  expect(done.disabled).toBe(false);
  expect(field.selectionStart).toBe(3);
  for (const text of ["Free", "1,23.00", "1,23,456", "١٢٬٣٤٫٥", "1.234,50", "125.0000000000000000000"]) {
    paste(field, text);
    expect(done.disabled, text).toBe(true);
  }
  paste(field, "١٬٢٣٤٫٥٠");
  expect(field.value).toBe("١٬٢٣٤٫٥٠");
  done.click();
  flush();
  expect(showsPrice("$1,234.50")).toBe(true);
  const royalty = host.querySelector<HTMLInputElement>('[aria-label="Royalty, percent"]')!;
  const submit = [...host.querySelectorAll("button")].find((button) => button.textContent === "Save")!;
  for (const text of ["", "١٫٢٥٤", "1,000", "-5", "101", "١x٢"]) {
    paste(royalty, text);
    expect(submit.disabled, text).toBe(true);
  }
  paste(royalty, "۱٫۲۵");
  submit.click();
  expect(save.mock.calls).toEqual([[[{ first: "0" }, { first: "1234.50" }], { discount: "0", royalty: "1.25" }]]);
});
