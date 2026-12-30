import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { MemberStorePage } from "../src/shell/names/member-store-page.tsx";
import { inArabic } from "./story-language.ts";

const fleet = { tld: "fleet", enrollmentEpoch: 7 };
const reef = { tld: "reef", enrollmentEpoch: 2 };
const wallet = "0x" + "1".repeat(40);
const second = "0x" + "2".repeat(40);
const cursor = "a".repeat(48);
const now = 1_800_000_000;
const pin = { ...fleet, safeBlockNumber: "23", safeBlockHash: "0x" + "a".repeat(64), safeBlockTimestamp: String(now) };
const wave = { label: "xn--qg8h", shownName: "🌊️.fleet", firstYearPrice: "9007199254740993000000000000000001" };
const page = { ...pin, status: "ready", items: [], paymentTokenDecimals: 18, nextCursor: null };
const offer = {
  ...pin, ...wave, status: "for_sale", paymentTokenDecimals: 18, years: 1, annualRenewalPrice: "1",
  totalCost: wave.firstYearPrice, balance: "9007199254740993000000000000000000",
  proposedExpiry: String(now + 31536000), authorityValidUntil: String(now + 7200), deadline: String(now + 600),
};

const json = (body: unknown, status = 200) => Response.json(body, { status });

function pendingResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>(done => { resolve = done; });
  return { promise, resolve };
}

const requests: URL[] = [];
let dispose: () => void;
let restore: (() => void) | undefined;

function mount(answer: (url: URL) => Response | Promise<Response>, enrollments = [fleet], arabic = false) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now * 1000);
  if (arabic) restore = inArabic();
  vi.stubGlobal("fetch", vi.fn((path: string, options: RequestInit) => {
    const url = new URL(path, location.href);
    requests.push(url);
    return answer(url);
  }));
  const [scope, setScope] = createSignal({ memberKey: "member-1", signerWallet: wallet, enrollments });
  dispose = render(() => <MemberStorePage {...scope()} onBack={vi.fn()} />, document.body.appendChild(document.createElement("div")));
  flush();
  return setScope;
}

afterEach(() => {
  dispose?.();
  restore?.();
  restore = undefined;
  document.body.replaceChildren();
  requests.length = 0;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const text = () => document.body.textContent!;
const wait = (line: string) => vi.waitFor(() => { flush(); expect(text()).toContain(line); });
function click(label: string) {
  const button = [...document.querySelectorAll("button")].find(b => b.textContent?.includes(label));
  expect(button?.disabled, label).toBe(false);
  button!.click();
  flush();
}
function search(label: string) {
  const input = document.querySelector("input")!;
  input.value = label;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
  input.form!.requestSubmit();
  flush();
}

test("an empty page continues in sequence, keeps other suffixes and distinguishes partial results", async () => {
  const first = pendingResponse();
  mount(url => {
    if (requests.length === 1) return first.promise;
    if (url.searchParams.get("tld") === "reef") return json({ ...page, ...reef, paymentTokenDecimals: 6,
      items: [{ label: "x", shownName: "x.reef", firstYearPrice: "1000001" }] });
    return json({ ...page, status: "incomplete", items: [wave] });
  }, [fleet, reef]);
  expect(requests).toHaveLength(1);
  expect(text()).not.toContain("No names");
  first.resolve(json({ ...page, nextCursor: cursor }));
  await wait("🌊️.fleet");
  expect(text()).toContain("x.reef");
  expect(text()).toContain("1.000001");
  expect(text()).toContain("Listings may be incomplete");
  expect(requests.map(u => [u.searchParams.get("tld"), u.searchParams.get("cursor")]))
    .toEqual([["fleet", null], ["reef", null], ["fleet", cursor]]);
  expect(requests.every(u => u.searchParams.get("limit") === "10")).toBe(true);
});

test("a bounded scan resumes even without a match and only a finished ready scan says empty", async () => {
  mount(() => json({ ...page, nextCursor: requests.length <= 4 ? String(requests.length).repeat(48) : null }));
  await wait("Load more");
  expect(requests).toHaveLength(4);
  expect(text()).not.toContain("No names");
  click("Load more");
  await wait("No names are listed");
  expect(requests[4]!.searchParams.get("cursor")).toBe("4".repeat(48));
});

test("a stale cursor discards earlier rows, retries from the start once and stops on repeated loss", async () => {
  mount(url => url.searchParams.has("cursor") ? json({ error: "cursor_invalidated" }, 409)
    : json({ ...page, items: [wave], nextCursor: cursor }));
  await wait("Couldn’t load listings");
  expect(requests.map(u => u.searchParams.get("cursor"))).toEqual([null, cursor, null, cursor]);
  expect(text()).not.toContain("🌊");
  expect(text()).not.toContain("No names");
});

test.each(["invalidated", "incomplete", "disabled"])("a %s index never establishes empty and exact short search still works", async status => {
  mount(url => url.pathname.endsWith("listings") ? json({ ...pin, status, items: [], nextCursor: null,
    ...(status === "disabled" ? {} : { paymentTokenDecimals: 6 }) })
    : json({ ...pin, status: "reserved", label: "x", shownName: "x.fleet", paymentTokenDecimals: 6 }));
  await wait(status === "disabled" ? "Sales are disabled" : "Listings may be incomplete");
  expect(text()).not.toContain("No names");
  search("X");
  await wait("Reserved");
  expect(requests[1]!.searchParams.get("label")).toBe("x");
  expect(text()).not.toContain("Free");
});

test.each([false, true])("keyboard form opens read-only exact emoji terms with all digits (Arabic %s)", async arabic => {
  mount(url => url.pathname.endsWith("terms") ? json(offer) : json(page), [fleet], arabic);
  search("🌊");
  await wait("9007199254740993.000000000000000001");
  expect(text()).toContain("0.000000000000000001");
  expect(text()).toContain(arabic ? "رصيد" : "Not enough");
  expect(text()).toContain(wallet);
  expect(text()).toContain(arabic ? "للمراجعة فقط" : "Review only");
  expect(document.querySelector('[lang="' + (arabic ? "ar" : "en") + '"]')?.getAttribute("dir")).toBe(arabic ? "rtl" : "ltr");
  expect(text()).not.toMatch(/Buy|شراء/u);
  expect(requests.map(u => u.pathname)).toEqual(["/api/pirate-names/member/store/listings", "/api/pirate-names/member/store/terms"]);
  expect(Object.fromEntries(requests[1]!.searchParams)).toEqual({ tld: "fleet", label: wave.label, signerWallet: wallet, years: "1" });
  for (const [path, options] of vi.mocked(fetch).mock.calls) {
    expect(String(path)).toMatch(/^\/api\//);
    expect(options).toMatchObject({ method: "GET", mode: "same-origin", credentials: "same-origin", redirect: "error", cache: "no-store" });
    expect(options?.body).toBeUndefined();
  }
});

test("a changed list price needs a fresh review, and a failed refresh clears every prior amount", async () => {
  const retry = pendingResponse();
  mount(url => url.pathname.endsWith("listings") ? json({ ...page, items: [{ ...wave, firstYearPrice: "123" }] })
    : requests.length < 4 ? json(offer) : retry.promise);
  await wait("🌊️.fleet");
  click("🌊");
  await wait("Price changed");
  expect(text()).not.toContain("9007199");
  click("Refresh terms");
  await wait("9007199");
  click("Refresh terms");
  expect(text()).not.toContain("9007199");
  retry.resolve(json({ error: "source_unavailable" }, 503));
  await wait("Couldn’t check");
  expect(text()).not.toContain("9007199");
});

test.each([
  { tld: "reef" }, { enrollmentEpoch: 8 }, { label: "x" }, { shownName: "x.fleet" }, { shownName: "🌊️.reef" },
  { signerWallet: second }, { paymentTokenDecimals: 19 }, { totalCost: "1" }, { years: 2 },
  { firstYearPrice: 1 }, { balance: "-1" }, { proposedExpiry: String(now) }, { safeBlockTimestamp: String(now + 10) },
  { deadline: String(now) }, { deadline: String(now + 601) }, { authorityValidUntil: String(now + 300) },
])("rejects mismatched or expired terms %j", async change => {
  mount(url => json(url.pathname.endsWith("terms") ? { ...offer, ...change } : page));
  search("🌊");
  await wait("Couldn’t check");
  expect(text()).not.toContain("9007199");
});

test("a shorter authority deadline removes a visible balance even without another read", async () => {
  mount(url => json(url.pathname.endsWith("terms") ? { ...offer, authorityValidUntil: String(now + 4), deadline: String(now + 4) } : page));
  search("🌊");
  await wait("9007199");
  vi.setSystemTime((now + 4) * 1000);
  window.dispatchEvent(new Event("focus"));
  await wait("Terms expired");
  expect(text()).not.toContain("9007199");
});

test("member, enrollment and wallet changes dispose outstanding requests and clear current terms", async () => {
  const late = pendingResponse();
  const old = pendingResponse();
  const setScope = mount(url => {
    if (requests.length === 1) return late.promise;
    if (url.pathname.endsWith("listings")) return json(page);
    return url.searchParams.get("signerWallet") === wallet ? old.promise : json(offer);
  });
  setScope(s => ({ ...s, memberKey: "member-2" }));
  flush();
  late.resolve(json({ ...page, items: [wave] }));
  await wait("No names are listed");
  expect(text()).not.toContain("🌊");
  search("🌊");
  setScope(s => ({ ...s, signerWallet: second }));
  flush();
  old.resolve(json(offer));
  await wait("No names are listed");
  expect(text()).not.toContain("9007199");
  search("🌊");
  await wait("9007199");
  expect(text()).toContain(second);
  setScope(s => ({ ...s, enrollments: [{ ...fleet, enrollmentEpoch: 8 }] }));
  flush();
  await wait("Couldn’t load listings");
  expect(text()).not.toContain("9007199");
});

test("selecting a second suffix and changing years ignores a late one-year read", async () => {
  const old = pendingResponse();
  const quote = { ...offer, ...reef, label: "x", shownName: "x.reef", paymentTokenDecimals: 6,
    firstYearPrice: "3000000", annualRenewalPrice: "250000", balance: "5000000" };
  mount(url => {
    if (url.pathname.endsWith("listings")) return json({ ...page, ...(url.searchParams.get("tld") === "reef" ? reef : fleet) });
    if (url.searchParams.get("years") === "1") return old.promise;
    return json({ ...quote, years: 3, totalCost: "3500000", proposedExpiry: String(now + 3 * 31536000) });
  }, [fleet, reef]);
  await wait("No names are listed");
  function select(value: string) {
    const field = document.querySelector("select")!;
    field.value = value;
    field.dispatchEvent(new Event("change", { bubbles: true }));
    flush();
  }
  select("reef");
  search("x");
  expect(requests.at(-1)!.searchParams.get("tld")).toBe("reef");
  select("3");
  await wait("3.5");
  old.resolve(json({ ...quote, totalCost: "3000000", balance: "7777777" }));
  await new Promise(resolve => setTimeout(resolve, 0));
  flush();
  expect(text()).toContain("3.5");
  expect(text()).not.toContain("7.777777");
  expect(text()).not.toContain("Not enough");
});

test("a damaged listing does not hide a different suffix or send the member key", async () => {
  mount(url => json(url.searchParams.get("tld") === "fleet"
    ? { ...page, items: [{ ...wave, shownName: "free.fleet" }] }
    : { ...page, ...reef, items: [{ label: "x", shownName: "x.reef", firstYearPrice: "1" }] }), [fleet, reef]);
  await wait("x.reef");
  expect(text()).toContain("Couldn’t load listings");
  expect(text()).not.toContain("free.fleet");
  expect(requests.join(" ")).not.toContain("member-1");
});

const nextPin = { ...pin, safeBlockNumber: "24", safeBlockHash: "0x" + "b".repeat(64), safeBlockTimestamp: String(now + 10) };
const updated = { ...offer, ...nextPin, firstYearPrice: "2000000", totalCost: "2000000", paymentTokenDecimals: 6,
  balance: "3000000", annualRenewalPrice: "0", deadline: String(now + 610), proposedExpiry: String(now + 10 + 31536000) };

test("refresh after a price change rejects an older offer, then accepts the latest block", async () => {
  const item = { label: "x", shownName: "x.fleet", firstYearPrice: "1000000" };
  const original = { ...offer, ...item, totalCost: "1000000", paymentTokenDecimals: 6, annualRenewalPrice: "0", balance: "3000000" };
  mount(url => {
    if (url.pathname.endsWith("listings")) return json({ ...page, paymentTokenDecimals: 6, items: [item] });
    return json(requests.length === 3 ? original : { ...updated, label: "x", shownName: "x.fleet" });
  });
  await wait("x.fleet");
  vi.setSystemTime((now + 10) * 1000);
  click("x.fleet");
  await wait("Price changed");
  vi.setSystemTime((now + 11) * 1000);
  click("Refresh terms");
  await wait("Couldn’t check");
  expect(text()).not.toContain("$1");
  click("Refresh terms");
  await wait("$2");
});

test("changing duration rejects a conflicting block after an exact lookup", async () => {
  mount(url => {
    if (url.pathname.endsWith("listings")) return json(page);
    return json(url.searchParams.get("years") === "1" ? updated : {
      ...updated, safeBlockHash: pin.safeBlockHash, years: 2, proposedExpiry: String(now + 10 + 2 * 31536000),
    });
  });
  vi.setSystemTime((now + 10) * 1000);
  search("🌊");
  await wait("$2");
  const field = document.querySelector("select")!;
  field.value = "2";
  field.dispatchEvent(new Event("change", { bubbles: true }));
  flush();
  await wait("Couldn’t check");
  expect(text()).not.toContain("$2");
});

test("a newer non-sale answer also prevents older terms returning", async () => {
  mount(url => {
    if (url.pathname.endsWith("listings")) return json(page);
    return json(requests.length === 2 ? { ...nextPin, label: wave.label, shownName: wave.shownName,
      paymentTokenDecimals: 18, status: "taken" } : offer);
  });
  vi.setSystemTime((now + 10) * 1000);
  search("🌊");
  await wait("Taken");
  click("Refresh terms");
  await wait("Couldn’t check");
  expect(text()).not.toContain("9007199");
});

test("a non-sale answer cannot override a newer listing", async () => {
  mount(url => json(url.pathname.endsWith("listings") ? { ...page, ...nextPin, items: [wave] }
    : { ...pin, label: wave.label, shownName: wave.shownName, status: "disabled" }));
  vi.setSystemTime((now + 10) * 1000);
  await wait("🌊️.fleet");
  click("🌊");
  await wait("Couldn’t check");
  expect(text()).not.toContain("Sales are disabled");
});

test("an invalid symbol cannot silently check a different ASCII label", async () => {
  mount(url => json(url.pathname.endsWith("listings") ? page : { ...offer, label: "tm", shownName: "tm.fleet" }));
  search("™.fleet");
  expect(requests.some(url => url.searchParams.get("label") === "tm")).toBe(false);
  await wait("Use letters");
  expect(text()).not.toContain("tm.fleet");
});

test("a typed international suffix selects the enrolled DNS spelling independently of member label rules", async () => {
  const international = { tld: "xn--fiqs8s", enrollmentEpoch: 12 };
  mount(url => json(url.pathname.endsWith("listings") ? { ...page, ...international }
    : { ...offer, ...international, label: "x", shownName: "x.xn--fiqs8s" }), [international]);
  search("x.中国");
  expect(requests.at(-1)!.searchParams.get("label")).toBe("x");
  expect(requests.at(-1)!.searchParams.get("tld")).toBe("xn--fiqs8s");
  await wait("9007199254740993.000000000000000001");
});

test.each([
  ["x.ΟΣ", "xn--0xag", "Reserved"],
  ["x. ΟΣ.", "xn--0xag", "Reserved"],
  ["x.οσ", "xn--0xai", "Taken"],
])("the typed suffix in %s selects its exact enrollment before DNS conversion", async (input, tld, status) => {
  const ordinary = { tld: "xn--0xai", enrollmentEpoch: 13 };
  const final = { tld: "xn--0xag", enrollmentEpoch: 12 };
  mount(url => {
    const target = url.searchParams.get("tld") === ordinary.tld ? ordinary : final;
    if (url.pathname.endsWith("listings")) return json({ ...page, ...target });
    return json({ ...pin, ...target, label: "x", shownName: "x." + target.tld, paymentTokenDecimals: 18,
      status: target === ordinary ? "taken" : "reserved" });
  }, [ordinary, final]);
  await wait("No names are listed");
  search(input);
  const reads = requests.filter(url => url.pathname === "/api/pirate-names/member/store/terms");
  expect(reads.map(url => Object.fromEntries(url.searchParams))).toEqual([{ tld, label: "x", signerWallet: wallet, years: "1" }]);
  await wait(status);
  expect(text()).toContain("x." + tld);
});

test("a missing final-sigma enrollment cannot fall back to the ordinary-sigma suffix", async () => {
  const ordinary = { tld: "xn--0xai", enrollmentEpoch: 13 };
  mount(() => json({ ...page, ...ordinary }), [ordinary]);
  search("x.ΟΣ");
  expect(requests.some(url => url.pathname.endsWith("/terms"))).toBe(false);
  expect(text()).toContain("Use letters");
});
