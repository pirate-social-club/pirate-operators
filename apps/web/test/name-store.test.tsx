import { render, type JSX } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { BidSheet, BuyName, BuyingSheet, NameAuction, NamesForSale, NewAuction } from "../src/shell/names/name-store.tsx";
import { inArabic } from "./story-language.ts";

let dispose: () => void;
let restore: (() => void) | undefined;

function mount(view: () => JSX.Element, arabic = true) {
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

test.each([false, true])("the empty Store identifies the wallet and its full pending refund total (Arabic %s)", (arabic) => {
  const collect = vi.fn();
  const refund = { wallet: "0x1234…ABCD", total: "$130.00" };
  const host = mount(() => <NamesForSale names={[]} onOpen={vi.fn()} refund={refund} onRefund={collect} />, arabic);
  expect(host.querySelector("input")?.getAttribute("aria-label")).toBe(arabic ? "البحث عن اسم" : "Search names");
  const list = arabic ? "أسماء للبيع" : "Names for sale";
  expect(host.querySelector('[aria-label="' + list + '"]')?.childElementCount).toBe(0);
  expect(host.textContent).toContain(arabic ? "المحفظة \u20660x1234…ABCD\u2069" : "Wallet 0x1234…ABCD");
  expect(host.textContent).toContain(arabic ? "إجمالي المبالغ المتاحة للاسترداد · \u2066$130.00\u2069" : "Total pending refunds · $130.00");
  const button = host.querySelector("button")!;
  expect(button.textContent).toBe(arabic ? "استلام" : "Collect");
  expect(button.getAttribute("aria-label")).toBe(arabic
    ? "استلام إجمالي المبالغ المتاحة للاسترداد للمحفظة \u20660x1234…ABCD\u2069، وقدره \u2066$130.00\u2069"
    : "Collect all pending refunds for wallet 0x1234…ABCD, totaling $130.00");
  button.click();
  expect(collect).toHaveBeenCalledOnce();
});

test.each([false, true])("auction collection follows the wallet total, separate from a repaid bid (Arabic %s)", (arabic) => {
  const collect = vi.fn();
  const [refund, setRefund] = createSignal<{ wallet: string; total: string } | undefined>({ wallet: "0x1111…2222", total: "$260" });
  const [disabled, setDisabled] = createSignal(true);
  const returned = arabic ? "عاد مبلغ $130 إلى محفظتك" : "$130 is back in your wallet";
  const host = mount(() => <NameAuction amount="$140" caption={arabic ? "أعلى عرض" : "Highest bid"} facts={[]}
    outbid={returned} refund={refund()} refundDisabled={disabled()} onRefund={collect} />, arabic);
  const action = () => host.querySelector("button")!;
  expect(host.textContent).toContain(arabic ? "المحفظة \u20660x1111…2222\u2069" : "Wallet 0x1111…2222");
  expect(host.textContent).toContain(arabic ? "إجمالي المبالغ المتاحة للاسترداد · \u2066$260\u2069" : "Total pending refunds · $260");
  expect(action().disabled).toBe(true);
  action().click();
  expect(collect).not.toHaveBeenCalled();

  setRefund({ wallet: "0x3333…4444", total: "$85.25" });
  setDisabled(false);
  flush();
  expect(host.textContent).not.toMatch(/0x1111|\$260/u);
  expect(action().getAttribute("aria-label")).toBe(arabic
    ? "استلام إجمالي المبالغ المتاحة للاسترداد للمحفظة \u20660x3333…4444\u2069، وقدره \u2066$85.25\u2069"
    : "Collect all pending refunds for wallet 0x3333…4444, totaling $85.25");
  action().click();
  expect(collect).toHaveBeenCalledOnce();
  setRefund(undefined);
  flush();
  expect(host.querySelector("button")).toBeNull();
  expect(host.querySelector('[role="status"]')?.textContent).toContain(returned);
});

test("an insufficient token cannot be bought or selected", () => {
  const buy = vi.fn();
  const host = mount(() => <BuyName facts={[]} tokens={[
    { symbol: "$USDm", amount: "500", worth: "$500.00", enough: false, icon: null },
  ]} chosen="$USDm" onChoose={vi.fn()} onBuy={buy} />);
  expect(host.textContent).toContain("الرصيد غير كافٍ");
  expect(host.querySelector("input")?.disabled).toBe(true);
  const button = host.querySelector("button")!;
  expect(button.textContent).toBe("شراء");
  expect(button.disabled).toBe(true);
  button.click();
  expect(buy).not.toHaveBeenCalled();
});

test.each([
  ["Bid", "مزايدة"], ["Buy", "شراء"], ["Get name", "استلام الاسم"],
  ["Get refund", "استرداد المبلغ"], ["Handles", "أسماء المستخدم"], ["Cancel auction", "إلغاء المزاد"],
] as const)("the Arabic %s action still runs its callback", (action, label) => {
  const press = vi.fn();
  const host = mount(() => <NameAuction amount="$140" caption="أعلى عرض" facts={[]} action={action} onAction={press} />);
  const button = host.querySelector("button")!;
  expect(button.textContent).toBe(label);
  button.click();
  expect(press).toHaveBeenCalledOnce();
});

test("the Arabic bid form keeps the name and prices intact and submits only an in-range amount", async () => {
  const bid = vi.fn();
  mount(() => <BidSheet open name="echo.harbor" least={125} most={412.4} available="$412.40" onBid={bid} onClose={vi.fn()} />);
  const sheet = await dialog();
  expect(sheet.textContent).toContain("المزايدة على \u2066echo.harbor\u2069");
  expect(sheet.textContent).toContain("المتاح \u2066$412.40\u2069");
  expect(sheet.textContent).toContain("الحد الأدنى \u2066$125\u2069.");
  const field = sheet.querySelector("input")!;
  expect(field.getAttribute("aria-label")).toBe("المبلغ بعملة \u2066USDm\u2069");
  const submit = sheet.querySelector("form button") as HTMLButtonElement;
  for (const amount of ["124", "413", "130.50"]) {
    field.value = amount;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    expect(submit.disabled).toBe(amount !== "130.50");
    submit.click();
  }
  expect(bid.mock.calls).toEqual([["130.50"]]);
});

test("Arabic auction fields submit the original auction kind and price units", () => {
  const start = vi.fn();
  const host = mount(() => <NewAuction tld="harbor" label="echo" kind="drops" onStart={start} />);
  expect(host.textContent).toContain("بعملة \u2066$USDm\u2069");
  expect([...host.querySelectorAll("input[aria-label]")].map(input => input.getAttribute("aria-label"))).toEqual([
    "اسم المستخدم", "السعر الابتدائي بعملة \u2066USDm\u2069", "أدنى سعر بعملة \u2066USDm\u2069", "عدد الأيام",
  ]);
  host.querySelector("button")!.click();
  expect(start).toHaveBeenCalledWith({ kind: "drops", label: "echo", start: "400", lowest: "20", days: "7" });
});

test.each([
  [false, "Buying…", "Couldn’t buy", "Try again", "Too late", "Purchase complete."],
  [true, "جارٍ الشراء…", "تعذّر الشراء", "حاول مرة أخرى", "فات الأوان", "اكتمل الشراء."],
] as const)("a receipt follows the purchase without inferring charges or ownership (Arabic %s)", async (arabic, waiting, failed, retry, late, done) => {
  const [phase, setPhase] = createSignal<"waiting" | "failed" | "late" | "done">("waiting");
  const again = vi.fn();
  mount(() => <BuyingSheet open name="echo.harbor" phase={phase()} onRetry={again} onClose={vi.fn()} />, arabic);
  const sheet = await dialog();
  expect(sheet.querySelector('[role="status"][aria-busy="true"]')?.textContent).toContain(waiting);
  setPhase("failed");
  flush();
  expect(sheet.querySelector('[role="alert"]')?.textContent).toBe(failed + "echo.harbor");
  [...sheet.querySelectorAll("button")].find(button => button.textContent === retry)!.click();
  expect(again).toHaveBeenCalledOnce();
  setPhase("late");
  flush();
  expect(sheet.querySelector('[role="alert"]')?.textContent).toContain(late);
  expect(sheet.textContent).not.toMatch(/paid nothing|لم تدفع/);
  setPhase("done");
  flush();
  expect(sheet.querySelector('[role="status"]')?.textContent).toBe("echo.harbor" + done);
});
