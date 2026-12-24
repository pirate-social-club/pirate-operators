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
// 6. after the scan only the prize that asked for it is claimed.
import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { RewardCredit, RewardWalletView } from "../../../packages/rewards/contracts.ts";
import { toast } from "../src/design-system.ts";
import { CommunityRequestError } from "../src/live/api.ts";
import type { RewardsData } from "../src/live/rewards-data.ts";
import { LiveRewardWallet } from "../src/live/rewards.tsx";

const accountId = "11111111-1111-4111-8111-111111111111";
const token = `0x${"33".repeat(20)}`;
const songs = ["Harbor Lights", "Night Ferry", "Midnight Waves"];
type Answer = "accepted" | "lapsed" | "refused" | "lost" | "lost-but-arrived" | "scan" | "conflict";

let dispose: (() => void) | undefined;
beforeEach(() => history.replaceState(null, "", "/wallet"));
afterEach(() => {
  dispose?.();
  dispose = undefined;
  toast.clear();
  vi.restoreAllMocks();
  document.body.replaceChildren();
  history.replaceState(null, "", "/wallet");
});

function community(answers: Answer[]) {
  const status = answers.map((): RewardCredit["claim"]["status"] => "unclaimed");
  const asked: number[] = [];
  let offline = false, scanned = false;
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
    claim: { status: status[index]!, payout_status: "awaiting_payment" },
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
    credits: async () => read(answers.map((_, index) => credit(index))),
    claim: async (id: string) => {
      const index = Number(id.at(-1));
      asked.push(index);
      const answer = answers[index]!;
      if (answer === "scan" && !scanned) return { outcome: "verification_missing", credit: credit(index) };
      if (answer === "lapsed") {
        status[index] = "expired";
        throw new CommunityRequestError("That didn’t work. Try again.", 410, "reward_credit_expired");
      }
      if (answer === "refused") throw new CommunityRequestError("Not now.", 503, "service_unavailable");
      if (answer === "lost") offline = true;
      if (answer === "conflict") {
        status.fill("subject_conflict");
        return { outcome: "subject_conflict", credit: credit(index) };
      }
      if (answer !== "lost") status[index] = "accepted";
      if (answer.startsWith("lost")) throw new TypeError("Failed to fetch");
      return { outcome: "accepted", credit: credit(index) };
    },
  } as unknown as RewardsData;
  return { data, asked, scan: () => { scanned = true; } };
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
  ["two on a palm that is used elsewhere", ["conflict", "accepted"], [0],
    { card: null, rows: ["Harbor LightsCan’t claim$1.00", "Night FerryCan’t claim$2.00"], says: null }],
])("%s: each is asked for once, and the page says what is known", async (_label, answers, asked, shown) => {
  const server = community(answers);
  const host = await open(server.data);
  await claimAll(host);
  await vi.waitFor(() => expect(page(host)).toEqual(shown));
  await vi.waitFor(() => expect(button(host, "Claim")?.getAttribute("aria-busy") ?? null).toBeNull());
  expect(server.asked).toEqual(asked);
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
