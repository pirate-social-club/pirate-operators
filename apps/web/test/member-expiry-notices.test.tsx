import { render } from "@solidjs/web";
import userEvent from "@testing-library/user-event";
import { createSignal, flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { MemberExpiryNotices } from "../src/shell/names/member-expiry-notices.tsx";
import { inArabic } from "./story-language.ts";

const now = 1_800_000_000;
const day = 86_400;
const owner = "0x" + "1".repeat(40);
const other = "0x" + "2".repeat(40);
const fleet = { tld: "fleet", enrollmentEpoch: 4, retired: false };
const reef = { ...fleet, tld: "reef" };
const scope = { memberKey: "session", linkedWallets: [other, owner], enrollments: [fleet, reef] };
const block = { number: "301", hash: "0x" + "b".repeat(64) };
const tokenId = "900719925474099312345678901234567890";
const wave = {
  tld: "fleet", label: "xn--qg8h", name: "xn--qg8h.fleet", shownName: "🌊️.fleet", owner,
  tokenId, annualRenewalPrice: "9007199254740993000001", availableYears: 5,
};
function row(seconds = day * 7, bucket = "7d") {
  return { ...wave, secondsRemaining: String(seconds), bucket,
    currentExpiry: String(now + seconds), graceEndsAt: String(now + seconds + 30 * day) };
}
const data = { schema: "pirate.v5-member-expiry-reminders/1", paymentTokenDecimals: 6,
  checkedBlock: block, checkedAt: String(now), reminders: [row()] };
const reply = (body: unknown = data) => Response.json(body);
const select = vi.fn();
let dispose: () => void;
let restore: (() => void) | undefined;
const text = () => document.body.textContent!;
const wait = (line: string) => vi.waitFor(() => { flush(); expect(text()).toContain(line); });
const button = (label: string) => [...document.querySelectorAll("button")].find(b => b.textContent?.includes(label));
const unavailable = "Couldn’t check reminders";
function mount(answer: () => Response | Promise<Response>, initial = scope) {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(now * 1000);
  vi.stubGlobal("fetch", vi.fn(answer));
  const [identity, change] = createSignal(initial);
  dispose = render(() => <MemberExpiryNotices {...identity()} onReview={select} />,
    document.body.appendChild(document.createElement("div")));
  flush();
  return (next: typeof initial) => { change(next); flush(); };
}

afterEach(() => {
  dispose?.();
  restore?.();
  restore = undefined;
  document.body.replaceChildren();
  select.mockClear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test("keyboard review hands off only the exact holding for a fresh read", async () => {
  mount(() => reply());
  await wait(wave.shownName);
  expect(fetch).toHaveBeenCalledWith("/api/pirate-names/member/reminders", {
    method: "GET", mode: "same-origin", credentials: "same-origin", redirect: "error",
    cache: "no-store", signal: expect.any(AbortSignal),
  });
  expect(text()).toContain("$9007199254740993.000001 per year");
  expect(text()).toContain("Within 7 days");
  expect(text()).toContain(owner);
  const user = userEvent.setup({ delay: null });
  await user.tab();
  expect(document.activeElement).toBe(button("Review renewal"));
  await user.keyboard("{Enter}");
  expect(select.mock.calls).toEqual([[{ tld: "fleet", enrollmentEpoch: 4, label: wave.label,
    owner, tokenId, currentExpiry: row().currentExpiry }]]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("30 days is included, and a free name at expiry is in grace in Arabic", async () => {
  restore = inArabic();
  mount(() => reply({ ...data, reminders: [{ ...row(0, "grace"), annualRenewalPrice: "0" },
    { ...row(day * 30, "30d"), tokenId: "2", label: "port", shownName: "port.fleet", name: "port.fleet" }] }));
  await wait("فترة السماح");
  expect(document.querySelector('[lang="ar"][dir="rtl"]')?.textContent).toContain("خلال 30 يومًا");
  expect(text()).toContain("$0");
  expect(text()).toContain("مراجعة التجديد");
  expect(text()).not.toContain("Review");
});

test.each([
  { ...row(day * 30 + 1, "30d") }, row(day * 7, "30d"), row(day * 7 + 1), row(0), row(1, "grace"),
  row(-30 * day, "grace"), { secondsRemaining: "01" }, { graceEndsAt: String(now + 38 * day) },
  { currentExpiry: null }, { availableYears: 6 }, { availableYears: 4 }, { availableYears: 0 },
  { owner: "0x" + "3".repeat(40) }, { tld: "gone", name: "xn--qg8h.gone", shownName: "🌊️.gone" },
  { shownName: "port.fleet" }, { shownName: "🌊️.fleet." }, { name: "port.fleet" },
  { label: "ab--cd", name: "ab--cd.fleet", shownName: "ab--cd.fleet" },
  { tokenId: 42 }, { tokenId: "01" }, { tokenId: String(2n ** 256n) }, { annualRenewalPrice: 1.5 },
])("rejects inconsistent holding %#", async patch => {
  mount(() => reply({ ...data, reminders: [{ ...row(), ...patch }] }));
  await wait(unavailable);
  expect(button("Review")).toBeUndefined();
});

test.each([
  { schema: "unknown" }, { paymentTokenDecimals: 19 }, { paymentTokenDecimals: "6" },
  { checkedAt: String(now + 1) }, { checkedAt: String(now - 300), reminders: [] },
  { checkedBlock: { ...block, hash: "bad" } }, { checkedBlock: { ...block, number: 301 } },
  { reminders: [row(), { ...row(), tokenId: "2" }] }, { reminders: [row(), null] },
  { status: "incomplete" }, { reminders: null },
])("a partial or invalid snapshot never implies empty or actionable %#", async patch => {
  mount(() => reply({ ...data, ...patch }));
  await wait(unavailable);
  expect(text()).not.toContain(wave.shownName);
  expect(text()).not.toContain("No reminders");
});

test.each([row(7 * day + 2, "30d"), row(2), row(-30 * day + 2, "grace"), row()])
("stops offering a stale bucket without polling %#", async item => {
  mount(() => reply({ ...data, reminders: [item] }));
  await wait(wave.shownName);
  vi.advanceTimersByTime(item.secondsRemaining === String(day * 7) ? 300_000 : 2000);
  flush();
  expect(button("Review")).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("checks the deadline on activation even if the timer has not fired", async () => {
  mount(() => reply({ ...data, reminders: [row(1)] }));
  await wait(wave.shownName);
  vi.setSystemTime((now + 1) * 1000);
  button("Review")!.click();
  flush();
  expect(select).not.toHaveBeenCalled();
  expect(button("Review")).toBeUndefined();
});

test.each([
  { memberKey: "next" }, { linkedWallets: [other] }, { enrollments: [reef, fleet] },
  { enrollments: [{ ...fleet, enrollmentEpoch: 5 }] },
])("switching identity clears visible rows and ignores late results %#", async patch => {
  let resolve!: (response: Response) => void;
  let calls = 0;
  const change = mount(() => {
    if (++calls === 1) return reply();
    if (calls === 2) return new Promise(done => { resolve = done; });
    return reply({ ...data, reminders: [] });
  });
  await wait(wave.shownName);
  button("Refresh")!.click();
  flush();
  expect(button("Review")).toBeUndefined();
  change({ ...scope, ...patch });
  await wait("No reminders");
  resolve(reply());
  await vi.advanceTimersByTimeAsync(1);
  flush();
  expect(text()).not.toContain(wave.shownName);
  expect(fetch).toHaveBeenCalledTimes(3);
});

test("retirement, removal, wallet loss and sign-out drop a displayed holding", async () => {
  const change = mount(() => reply());
  await wait(wave.shownName);
  for (const patch of [{ enrollments: [{ ...fleet, retired: true }, reef] }, { enrollments: [reef] },
    { linkedWallets: [other] }, { memberKey: "" }]) {
    change({ ...scope, ...patch });
    await wait(unavailable);
    expect(button("Review")).toBeUndefined();
  }
  expect(fetch).toHaveBeenCalledTimes(4);
});

test("offline clears results and a rollback cannot restore them on retry", async () => {
  let calls = 0;
  mount(() => ++calls === 1 ? reply() : reply({ ...data, checkedBlock: { ...block, number: "300" } }));
  await wait(wave.shownName);
  window.dispatchEvent(new Event("offline"));
  flush();
  expect(button("Review")).toBeUndefined();
  window.dispatchEvent(new Event("online"));
  flush();
  expect(fetch).toHaveBeenCalledTimes(1);
  button("Refresh")!.click();
  await wait(unavailable);
  expect(button("Review")).toBeUndefined();
});

test("a lost response times out, and an unauthorized retry never claims an empty list", async () => {
  let calls = 0;
  mount(() => ++calls === 1 ? new Promise<Response>(() => {}) : new Response(null, { status: 401 }));
  vi.advanceTimersByTime(15_000);
  flush();
  expect(text()).toContain(unavailable);
  expect(vi.mocked(fetch).mock.calls[0]![1]!.signal?.aborted).toBe(true);
  button("Refresh")!.click();
  await wait(unavailable);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(text()).not.toContain("No reminders");
});
