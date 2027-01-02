// @vitest-environment jsdom
// One press claims every prize, one after another. The server below is a double
// that keeps the state of each prize; the page, its controller and its rows are real.
//
// How claiming several can go wrong with money:
// 1. a prize is asked for twice by one press, or after its answer was lost;
// 2. one that lapsed or was refused stops the others, or is said to be claimed;
// 3. an answer that never came is called a failure although the claim arrived;
// 4. nobody can say how one ended, and the page goes on asking for the next;
// 5. a palm that is used elsewhere leaves some prizes to claim;
// 6. after the scan only the prize that asked for it is claimed;
// 7. the time left stands still on an open page, and a prize lapses unnoticed;
// 8. a prize whose time is over can still be pressed, or is taken away although
//    the server still holds it open, because this device's clock is ahead;
// 9. a claim without an answer holds the page forever, or is sent again blindly;
// 10. "Try again" stays although a refresh showed the prize as claimed;
// 11. a refresh pressed during a claim takes over its read, and what was claimed
//     is shown as still to claim;
// 12. an account whose wallet changed is told to try again, once for every prize;
// 13. the sheet names an amount that can no longer be claimed;
// 14. a read hangs, and Claim and Refresh stay off; or a slow first load is called failed;
// 15. a prize that lapsed on the page can be claimed again, because the read after
//     the claim of another one failed.
import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { RewardCredit, RewardWalletView } from "../../../packages/rewards/contracts.ts";
import { toast } from "../src/design-system.ts";
import { CommunityRequestError } from "../src/live/api.ts";
import { rewardsData, type RewardsData } from "../src/live/rewards-data.ts";
import { LiveRewardWallet } from "../src/live/rewards.tsx";

const accountId = "11111111-1111-4111-8111-111111111111";
const token = `0x${"33".repeat(20)}`;
const songs = ["Harbor Lights", "Night Ferry", "Midnight Waves"];
type Answer = "accepted" | "lapsed" | "other-wallet" | "refused" | "lost" | "lost-but-arrived" | "hangs" | "hangs-but-arrived" | "scan";

let dispose: (() => void) | undefined;
beforeEach(() => history.replaceState(null, "", "/wallet"));
afterEach(() => {
  dispose?.();
  dispose = undefined;
  toast.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
  history.replaceState(null, "", "/wallet");
});

function community(answers: Answer[], claimBy: number | null = null) {
  const status = answers.map((): RewardCredit["claim"]["status"] => "unclaimed");
  const asked: number[] = [];
  let offline = false, hanging = false, scanned = false, reads = 0;
  const credit = (index: number): RewardCredit => ({
    credit_id: `credit_000${index}`,
    offer_id: `offer_000${index}`,
    song_title: songs[index]!,
    account_id: accountId,
    chain_id: 6343,
    token_address: token,
    token_decimals: 6,
    amount_atomic: `${index + 1}000000`,
    paid_atomic: "0",
    payment_id: null,
    claim: { status: status[index]!, payout_status: "awaiting_payment", claim_by: index ? null : claimBy },
  });
  const read = <T,>(value: T) => {
    if (offline) throw new TypeError("Failed to fetch");
    return value;
  };
  const data = {
    wallet: async () => read({
      schema: "pirate.learner-wallet/1", accountId, address: `0x${"11".repeat(20)}`, chainId: 6343, token,
      decimals: 6, balanceAtomic: "0", operator: false, practiceOnly: true, drawings: [],
    } as RewardWalletView),
    credits: async () => (reads++, hanging ? new Promise(() => {}) : read(answers.map((_, index) => credit(index)))),
    claim: async (id: string) => {
      const index = Number(id.at(-1));
      asked.push(index);
      const answer = answers[index]!;
      if (answer === "scan" && !scanned) return { outcome: "verification_missing", credit: credit(index) };
      if (answer === "other-wallet")
        throw new CommunityRequestError("That didn’t work. Try again.", 409, "reward_claim_wallet_changed");
      if (answer === "lapsed") {
        status[index] = "expired";
        throw new CommunityRequestError("That didn’t work. Try again.", 410, "reward_credit_expired");
      }
      if (answer === "refused") throw new CommunityRequestError("Not now.", 503, "service_unavailable");
      if (answer === "lost") offline = true;
      if (answer.startsWith("hangs")) {
        if (answer === "hangs-but-arrived") status[index] = "accepted";
        return new Promise(() => {});
      }
      if (answer !== "lost") status[index] = "accepted";
      if (answer.startsWith("lost")) throw new TypeError("Failed to fetch");
      return { outcome: "accepted", credit: credit(index) };
    },
  } as unknown as RewardsData;
  return { data, asked, scan: () => { scanned = true; }, reads: () => reads,
    hang: (value: boolean) => { hanging = value; },
    disconnect: () => { offline = true; },
    settle: (to: RewardCredit["claim"]["status"]) => { status.fill(to); } };
}

async function open(data: RewardsData) {
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <LiveRewardWallet csrf="csrf-several" onExit={() => {}} data={data} />, host);
  await vi.waitFor(() => expect(host.textContent).toContain("You won"));
  return host;
}
const button = (root: ParentNode, name: string) =>
  [...root.querySelectorAll("button")].find((one) => one.getAttribute("aria-label") === name || one.textContent?.trim() === name);
async function claimAll(host: HTMLElement) {
  button(host, "Claim")!.click();
  const sheet = await vi.waitFor(() => {
    const found = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(found?.textContent).toContain("Pays to ");
    return found!;
  });
  button(sheet, "Claim")!.click();
}
/** What the card says, nothing without one, and each row of Activity. */
const page = (host: HTMLElement) => ({
  card: host.textContent!.match(/You won (\$\d+\.\d\d)/)?.[1] ?? null,
  rows: [...host.querySelectorAll('[aria-label="Pool winnings"] li')].map((row) => row.textContent),
  says: host.querySelector('[role="alert"]')?.textContent ?? null,
});
const paid = (index: number) => `${songs[index]}Not paid yet$${index + 1}.00`;
const unsure = "Couldn’t confirm the claim. Try again.";
const gone = "This reward can no longer be claimed.";

test.each<[string, Answer[], number[], ReturnType<typeof page>]>([
  ["one prize", ["accepted"], [0], { card: null, rows: [paid(0)], says: null }],
  ["one that is refused", ["refused"], [0], { card: "$1.00", rows: [], says: unsure }],
  ["one whose answer is lost although it arrived", ["lost-but-arrived"], [0], { card: null, rows: [paid(0)], says: null }],
  ["two prizes", ["accepted", "accepted"], [0, 1], { card: null, rows: [paid(0), paid(1)], says: null }],
  ["two, the first refused", ["refused", "accepted"], [0, 1], { card: "$1.00", rows: [paid(1)], says: unsure }],
  ["two, the first lapsed", ["lapsed", "accepted"], [0, 1], { card: null, rows: ["Harbor LightsExpired$1.00", paid(1)], says: gone }],
  ["three, the middle one lapsed", ["accepted", "lapsed", "accepted"], [0, 1, 2],
    { card: null, rows: [paid(0), "Night FerryExpired$2.00", paid(2)], says: gone }],
  ["three, the middle one refused", ["accepted", "refused", "accepted"], [0, 1, 2], { card: "$2.00", rows: [paid(0), paid(2)], says: unsure }],
  ["three, the middle answer lost although it arrived", ["accepted", "lost-but-arrived", "accepted"], [0, 1, 2],
    { card: null, rows: [paid(0), paid(1), paid(2)], says: null }],
  // Nobody knows how the second ended, so the third is not asked for.
  ["three, and the connection goes in the middle", ["accepted", "lost", "accepted"], [0, 1], { card: "$5.00", rows: [paid(0)], says: unsure }],
  // The account scanned with its first wallet: nothing here can be claimed.
  ["two, and the account's wallet has changed", ["other-wallet", "other-wallet"], [0],
    { card: "$3.00", rows: [], says: "This account’s prizes belong to its first wallet." }],
])("%s: each is asked for once, and the page says what is known", async (_label, answers, asked, shown) => {
  const server = community(answers);
  const host = await open(server.data);
  await claimAll(host);
  await vi.waitFor(() => expect(page(host)).toEqual(shown));
  await vi.waitFor(() => expect(button(host, "Claim")?.getAttribute("aria-busy") ?? null).toBeNull());
  expect(server.asked).toEqual(asked);
});

type QueuedPrize = "accepted" | "open" | "expired" | "missing" | "unknown" | "changed" | "foreign" | "denied" | "late";

async function pagedBatch(order: "same" | "forward" | "resume", queued: QueuedPrize) {
  const reverse = order === "resume";
  const server = community(reverse ? ["accepted", "lost-but-arrived"] : ["lost-but-arrived", "accepted"]);
  const first = (await server.data.credits())[0]!;
  // Put 99 expired prizes after the pair or between them in credit ID order.
  const prefix = order === "same" ? "credit_past" : first.credit_id;
  const past = Array.from({ length: 99 }, (_, i) => ({
    ...first,
    credit_id: `${prefix}_${String(i).padStart(2, "0")}`,
    offer_id: `offer_past_${i}`,
    song_title: "Past prize",
    claim: { ...first.claim, status: "expired" },
  }));
  const reads: number[] = [];
  let late: AbortSignal | undefined;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input), location.origin);
    if (init?.method === "POST") {
      // Another tab may have claimed the second prize while the first reply was lost.
      if (queued === "accepted" && !server.asked.length) server.settle("accepted");
      return Response.json(await server.data.claim(url.pathname.split("/").at(-2)!));
    }
    if (url.pathname === "/api/rewards/wallet") return Response.json(await server.data.wallet());
    expect(url.pathname).toBe("/api/rewards/credits");
    const [a, b] = await server.data.credits();
    const rows = order === "same" ? [a!, b!, ...past] : [a!, ...past, b!];
    const start = url.searchParams.has("cursor") ? 100 : 0;
    if (server.asked.length === 1) {
      const headers = new Headers(init?.headers);
      expect(headers.get("x-csrf-token")).toBe("csrf-several");
      expect(headers.get("x-pirate-reward-owner")).toBe(accountId);
      reads.push(start);
      if (start === 100 && !reverse) {
        if (queued === "denied") return new Response(null, { status: 403 });
        if (queued === "missing") rows.pop();
        if (queued === "expired" || queued === "unknown") rows[100]!.claim.status = queued;
        if (queued === "changed") rows[100]!.offer_id = "offer_other";
        if (queued === "foreign") rows[100]!.account_id = "22222222-2222-4222-8222-222222222222";
        if (queued === "late") {
          late = init!.signal!;
          await new Promise((resolve) => setTimeout(resolve, 25_000));
        }
      }
    }
    return Response.json({
      object: "reward_credit_list", accountId, items: rows.slice(start, start + 100),
      next_cursor: start ? null : rows[99]!.credit_id,
    });
  });
  const data = rewardsData("csrf-several");
  let host: HTMLElement;
  if (reverse) {
    history.replaceState(null, "", "/wallet?claim=credit_0001");
    host = document.body.appendChild(document.createElement("div"));
    dispose = render(() => <LiveRewardWallet csrf="csrf-several" onExit={() => {}} data={data} />, host);
  } else {
    host = await open(data);
    expect(page(host).card).toBe("$3.00");
    await claimAll(host);
  }
  return { host, asked: server.asked, reads, late: () => late };
}

for (const order of ["same", "forward", "resume"] as const) {
  test.each(["accepted", "open"] as const)(`a ${order} batch skips the next prize only when seen accepted (%s)`, async (queued) => {
    const { host, asked, reads } = await pagedBatch(order, queued);
    const [first, second]: [number, number] = order === "resume" ? [1, 0] : [0, 1];
    await vi.waitFor(() => expect(page(host).rows).toContain(paid(second)));
    expect(asked).toEqual(queued === "accepted" ? [first] : [first, second]);
    expect(reads).toEqual(order === "same" ? [0] : order === "resume" ? [100, 0] : [0, 100]);
    expect(page(host).card).toBeNull();
    if (order === "same") expect(page(host).rows.slice(0, 2)).toEqual([paid(0), paid(1)]);
    else expect(page(host).rows).toContain(paid(first));
  });
}

test.each(["expired", "missing", "unknown", "changed", "foreign", "denied"] as const)(
  "the batch cannot post a queued prize when its fresh evidence is %s", async (queued) => {
    const { host, asked } = await pagedBatch("forward", queued);
    const lostAccess = queued === "foreign" || queued === "denied";
    await vi.waitFor(() => expect(page(host).says).toContain(
      lostAccess ? "Couldn’t load your wallet" : queued === "expired" ? gone : unsure,
    ));
    expect(asked).toEqual([0]);
  },
);

test("the first answer is shown while a queued read waits, and its late reply cannot cause a POST", async () => {
  vi.useFakeTimers();
  const run = await pagedBatch("forward", "late");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(page(run.host).rows).toContain(paid(0));
  expect(page(run.host).card).toBe("$2.00");
  expect(run.asked).toEqual([0]);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(run.late()?.aborted).toBe(true);
  expect(page(run.host).says).toBe(unsure);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(run.asked).toEqual([0]);
});

test("after one scan every prize is claimed, and a reload claims nothing again", async () => {
  const server = community(["scan", "lapsed", "scan"]);
  server.scan();
  // Back from the scan: the address names the prize that asked for it.
  history.replaceState(null, "", "/wallet?claim=credit_0002");
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <LiveRewardWallet csrf="csrf-several" onExit={() => {}} data={server.data} />, host);
  const shown = { card: null, rows: [paid(0), "Night FerryExpired$2.00", paid(2)] };
  await vi.waitFor(() => expect(page(host)).toEqual({ ...shown, says: gone }));
  expect(server.asked).toEqual([2, 0, 1]);
  dispose();
  host.replaceChildren();
  dispose = render(() => <LiveRewardWallet csrf="csrf-several" onExit={() => {}} data={server.data} />, host);
  await vi.waitFor(() => expect(page(host)).toEqual({ ...shown, says: null }));
  expect(server.asked).toEqual([2, 0, 1]);
});

test.each<[string, Answer[], number[], ReturnType<typeof page>]>([
  ["it arrived, so the next one is claimed", ["hangs-but-arrived", "accepted"], [0, 1], { card: null, rows: [paid(0), paid(1)], says: null }],
  ["it is still open, so the round stops", ["hangs", "accepted"], [0], { card: "$3.00", rows: [], says: unsure }],
])("a claim without an answer is read again after a while and not sent again: %s", async (_label, answers, asked, shown) => {
  vi.useFakeTimers();
  const server = community(answers);
  const host = await open(server.data);
  await claimAll(host);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(button(host, "Claim")?.getAttribute("aria-busy")).toBe("true");
  expect(server.asked).toEqual([0]);
  await vi.advanceTimersByTimeAsync(11_000);
  expect(page(host)).toEqual(shown);
  expect(button(host, "Claim")?.getAttribute("aria-busy") ?? null).toBeNull();
  expect(server.asked).toEqual(asked);
});

test("Try again goes once a refresh shows the prize as claimed", async () => {
  const server = community(["refused"]);
  const host = await open(server.data);
  await claimAll(host);
  await vi.waitFor(() => expect(page(host).says).toBe(unsure));
  server.settle("accepted");
  button(host, "Refresh balances")!.click();
  await vi.waitFor(() => expect(page(host)).toEqual({ card: null, rows: [paid(0)], says: null }));
  expect(server.asked).toEqual([0]);
});

test("no refresh comes between a claim and the read that settles it", async () => {
  vi.useFakeTimers();
  const server = community(["hangs-but-arrived"]);
  const host = await open(server.data);
  await claimAll(host);
  await vi.advanceTimersByTimeAsync(1_000);
  const before = server.reads();
  button(host, "Refresh balances")!.click();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(server.reads()).toBe(before);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(page(host)).toEqual({ card: null, rows: [paid(0)], says: null });
});

const hour = 3_600_000, start = Date.UTC(2026, 11, 1, 12);
/** The page as somebody finds it who comes back: the clock went on, no timer ran. */
async function comeBack(at: number) {
  vi.setSystemTime(at);
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0);
}

test("the time left runs on, also in a tab that was left, and a lapsed prize loses its Claim", async () => {
  vi.useFakeTimers({ now: start });
  const deadline = start + 8 * 24 * hour;
  const server = community(["accepted"], deadline);
  const host = await open(server.data);
  expect(host.textContent).not.toMatch(/ left/);
  await comeBack(deadline - 5.5 * hour);
  expect(host.textContent).toContain("5 hours left");
  await comeBack(deadline - 1.5 * hour);
  expect(host.textContent).toContain("1 hour left");
  // Without leaving the tab, too.
  await vi.advanceTimersByTimeAsync(hour);
  expect(host.textContent).toContain("Less than an hour left");
  const before = server.reads();
  server.settle("expired");
  await vi.advanceTimersByTimeAsync(0.5 * hour + 2_000);
  expect(page(host)).toEqual({ card: null, rows: ["Harbor LightsExpired$1.00"], says: null });
  expect(button(host, "Claim")).toBeUndefined();
  expect(server.reads()).toBe(before + 1);
  expect(server.asked).toEqual([]);
});

test("a clock that is ahead takes no prize away that the server holds open", async () => {
  vi.useFakeTimers({ now: start });
  const server = community(["accepted"], start + hour);
  const host = await open(server.data);
  await comeBack(start + 2 * hour);
  await vi.waitFor(() => expect(page(host).card).toBe("$1.00"));
  expect(host.textContent).toContain("Less than an hour left");
  // The server is asked again now and then, and has the last word.
  server.settle("expired");
  await vi.advanceTimersByTimeAsync(61_000);
  expect(page(host)).toEqual({ card: null, rows: ["Harbor LightsExpired$1.00"], says: null });
});

test("the sheet goes when the prize it names lapses", async () => {
  vi.useFakeTimers({ now: start });
  const server = community(["accepted"], start + hour);
  const host = await open(server.data);
  button(host, "Claim")!.click();
  await vi.waitFor(() => expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain("Claim $1.00"));
  server.settle("expired");
  await comeBack(start + 2 * hour);
  await vi.waitFor(() => expect(document.body.querySelector('[role="dialog"]')).toBeNull());
  expect(server.asked).toEqual([]);
});

test("a read that hangs after a lapse or a refusal gives Claim and Refresh back", async () => {
  vi.useFakeTimers({ now: start });
  const off = (name: string) => button(host, name)!.hasAttribute("disabled");
  const server = community(["lapsed", "lapsed"], start + hour);
  const host = await open(server.data);

  // The first prize lapses on the open page, and the read about it hangs.
  server.hang(true);
  await comeBack(start + 2 * hour);
  expect([off("Claim"), off("Refresh balances")]).toEqual([true, true]);
  expect(page(host)).toMatchObject({ card: "$2.00", rows: ["Harbor LightsExpired$1.00"] });
  await vi.advanceTimersByTimeAsync(21_000);
  expect([off("Claim"), off("Refresh balances")]).toEqual([false, false]);

  // The server refuses the second one, and the read after that hangs too.
  await claimAll(host);
  await vi.advanceTimersByTimeAsync(5_000);
  expect([off("Claim"), off("Refresh balances")]).toEqual([true, true]);
  await vi.advanceTimersByTimeAsync(16_000);
  expect([off("Claim"), off("Refresh balances")]).toEqual([false, false]);
  expect(page(host).says).toBe(gone);
  expect(server.asked).toEqual([1]);

  server.hang(false);
  server.settle("expired");
  button(host, "Refresh balances")!.click();
  await vi.waitFor(() => expect(page(host)).toMatchObject({
    card: null, rows: ["Harbor LightsExpired$1.00", "Night FerryExpired$2.00"],
  }));
});

test("a hanging read that somebody asked for gives Claim and Refresh back", async () => {
  vi.useFakeTimers();
  const server = community(["accepted"]);
  const host = await open(server.data);
  const off = () => ["Claim", "Refresh balances"].map((name) => button(host, name)!.hasAttribute("disabled"));
  await vi.waitFor(() => expect(off()).toEqual([false, false]));
  server.hang(true);
  button(host, "Refresh balances")!.click();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(off()).toEqual([true, true]);
  await vi.advanceTimersByTimeAsync(16_000);
  expect(off()).toEqual([false, false]);
  // The numbers from before stay, and the next refresh gets through.
  expect(page(host).card).toBe("$1.00");
  server.hang(false);
  server.settle("accepted");
  button(host, "Refresh balances")!.click();
  await vi.waitFor(() => expect(page(host)).toEqual({ card: null, rows: [paid(0)], says: null }));
});

test("the first load may be slow without being called failed", async () => {
  vi.useFakeTimers();
  const server = community(["accepted"]);
  let answer!: () => void;
  const slow = new Promise<void>((resolve) => (answer = resolve));
  const { wallet } = server.data;
  server.data.wallet = async (...args) => (await slow, wallet(...args));
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <LiveRewardWallet csrf="csrf-several" onExit={() => {}} data={server.data} />, host);
  await vi.advanceTimersByTimeAsync(40_000);
  expect(button(host, "Try again")).toBeUndefined();
  answer();
  await vi.waitFor(() => expect(page(host).card).toBe("$1.00"));
});

test("a prize that lapsed on the page stays lapsed when the read after another claim fails", async () => {
  vi.useFakeTimers({ now: start });
  // The second one is accepted, and then the connection is gone.
  const server = community(["lapsed", "accepted"], start + hour);
  const { claim } = server.data;
  server.data.claim = async (id) => {
    const answer = await claim(id);
    server.disconnect();
    return answer;
  };
  const host = await open(server.data);
  server.disconnect();
  await comeBack(start + 2 * hour);
  await vi.waitFor(() => expect(button(host, "Claim")!.hasAttribute("disabled")).toBe(false));
  await claimAll(host);
  await vi.waitFor(() => expect(page(host)).toEqual({ card: null, rows: ["Harbor LightsExpired$1.00", paid(1)], says: null }));
  expect(server.asked).toEqual([1]);
});
