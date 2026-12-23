// A guarded send whose answer is lost. Ways the sheet could mislead, written
// down before the fix:
// 1. while the wallet is asked, the sheet shows the record from before the
//    request and says "Nothing was sent";
// 2. the connection drops, so neither the outcome nor the next read arrives,
//    and the same words stay beside a send that may be on the network;
// 3. the sheet offers to retry or to cancel while a payment may be on its way,
//    also one approved from another account in the wallet;
// 4. nobody looks again unless asked, or a failed look forgets what was known;
// 5. after a look that does answer, the sheet still says it does not know.
// Another tab can have saved the same send. Then the sheet could also
// 6. open a send that the other tab has opened already;
// 7. sign the other tab's fee while Review shows its own;
// 8. call a send with a transaction "Not sent", because the wallet said cancelled.
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { WalletSponsoredSendSheet } from "../src/wallet/established/wallet-sponsored-send-sheet.tsx";
import type {
  WalletApproval,
  WalletSponsoredSendRecord,
} from "../src/wallet/sponsored-send-ports.ts";
import {
  createWalletSendStoryDependencies,
  walletSendStoryAddresses,
} from "../src/wallet/wallet-story-fixtures.ts";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.replaceChildren();
});
const text = () => document.body.textContent ?? "";
const button = (name: string) =>
  [...document.body.querySelectorAll("button")].find(
    (each) => each.textContent?.trim() === name,
  );

test("a send without an answer is never called unsent, and can be checked", async () => {
  const base = createWalletSendStoryDependencies("prepare-failure");
  let stored: WalletSponsoredSendRecord | null = null;
  let online = true;
  let settled = false;
  let approve!: () => void;
  const connection = () => {
    if (!online) throw new TypeError("Failed to fetch");
  };
  const dependencies: typeof base = {
    ...base,
    data: {
      ...base.data,
      async read() {
        connection();
        return stored;
      },
      async reserve(...request) {
        // The fixture stores the prepared send and then loses its own answer.
        await base.data.reserve(...request).catch(() => {});
        stored = await base.data.read(walletSendStoryAddresses.personaId);
        return stored!;
      },
      async submit() {
        connection();
        throw new Error("the outcome never arrives in this test");
      },
      async reconcile(id) {
        connection();
        return settled ? base.data.reconcile(id) : stored!;
      },
    },
    async openWallet() {
      return {
        restoreAuthorization: async () => true,
        approveRecorded: () =>
          new Promise<WalletApproval>((resolve) => {
            approve = () => resolve({} as WalletApproval);
          }),
        dispose() {},
      };
    },
  };
  const host = document.createElement("div");
  document.body.append(host);
  dispose = render(
    () => (
      <WalletSponsoredSendSheet
        accountId={walletSendStoryAddresses.accountId}
        personaId={walletSendStoryAddresses.personaId}
        walletAddress={walletSendStoryAddresses.sender}
        onClose={() => {}}
        dependencies={dependencies}
      />
    ),
    host,
  );
  await vi.waitFor(() => expect(text()).toContain("Balance 12.4"));
  const to = document.body.querySelector<HTMLInputElement>('input[placeholder="0x…"]')!;
  to.value = walletSendStoryAddresses.recipient;
  to.dispatchEvent(new InputEvent("input", { bubbles: true }));
  await vi.waitFor(() => expect(button("Next")?.disabled).toBe(false));
  button("Next")!.click();
  await vi.waitFor(() => expect(button("Send 12.4 test USDm")?.disabled).toBe(false));
  button("Send 12.4 test USDm")!.click();

  const heading = () =>
    [...document.body.querySelectorAll("h2")].map((each) => each.textContent).filter(Boolean).join();
  const offers = () =>
    ["Check again", "Retry this send", "Try again", "Cancel", "New send"].filter(button);
  // Showing the page again asks at once.
  const look = async () => {
    document.dispatchEvent(new Event("visibilitychange"));
    await new Promise((resolve) => setTimeout(resolve, 5));
    flush();
  };

  // The wallet has been asked and has not answered.
  await vi.waitFor(() => expect(approve).toBeTypeOf("function"));
  await vi.waitFor(() => expect(heading()).toContain("Sending"));
  await look();
  expect(heading()).toContain("Sending");
  expect(text()).not.toContain("Nothing was sent");
  expect(offers()).toEqual([]);

  // The answer and the read after it are both lost.
  online = false;
  approve();
  await vi.waitFor(() => expect(heading()).toContain("Checking this send"));
  expect(text()).not.toContain("Nothing was sent");
  expect(text()).not.toContain("Not sent");
  expect(offers()).toEqual([]);

  // Looks that keep failing end in a question, never in a second payment.
  for (let failed = 0; failed < 5; failed += 1) await look();
  await vi.waitFor(() => expect(heading()).toContain("Couldn’t confirm the send"));
  expect(text()).toContain("Don’t send again yet.");
  expect(text()).not.toContain("Nothing was sent");
  expect(offers()).toEqual(["Check again"]);
  button("Check again")!.click();
  flush();
  await vi.waitFor(() => expect(heading()).toContain("Checking this send"));
  expect(offers()).toEqual([]);

  // Let the question from the press end first.
  await look();
  // The answer comes without a press.
  online = settled = true;
  await look();
  await vi.waitFor(() => expect(heading()).toContain("Sent"));
  expect(text()).not.toContain("may have reached the network");
});

/** The sheet at Review, with a send that another tab saved for the same recipient and amount. */
async function reviewWith(change: (saved: WalletSponsoredSendRecord) => void) {
  const base = createWalletSendStoryDependencies("prepare-failure");
  let stored: WalletSponsoredSendRecord | null = null;
  const approved: WalletSponsoredSendRecord[] = [];
  const dependencies: typeof base = {
    ...base,
    data: {
      ...base.data,
      read: async () => stored,
      async reserve(...request) {
        if (stored) return stored;
        await base.data.reserve(...request).catch(() => {});
        stored = structuredClone(await base.data.read(walletSendStoryAddresses.personaId))!;
        change(stored);
        return stored;
      },
      reconcile: async () => stored!,
    },
    async openWallet() {
      return {
        restoreAuthorization: async () => true,
        approveRecorded(record) {
          approved.push(record);
          return new Promise<WalletApproval>(() => {});
        },
        dispose() {},
      };
    },
  };
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(
    () => (
      <WalletSponsoredSendSheet
        accountId={walletSendStoryAddresses.accountId}
        personaId={walletSendStoryAddresses.personaId}
        walletAddress={walletSendStoryAddresses.sender}
        onClose={() => {}}
        dependencies={dependencies}
      />
    ),
    host,
  );
  await vi.waitFor(() => expect(text()).toContain("Balance 12.4"));
  const to = document.body.querySelector<HTMLInputElement>('input[placeholder="0x…"]')!;
  to.value = walletSendStoryAddresses.recipient;
  to.dispatchEvent(new InputEvent("input", { bubbles: true }));
  await vi.waitFor(() => expect(button("Next")?.disabled).toBe(false));
  button("Next")!.click();
  const send = async () => {
    await vi.waitFor(() => expect(button("Send 12.4 test USDm")?.disabled).toBe(false));
    button("Send 12.4 test USDm")!.click();
  };
  await vi.waitFor(() => expect(text()).toContain("0.02 test USDm reserved"));
  return { send, approved };
}

test("another tab's quote is shown on Review before it is signed", async () => {
  const { send, approved } = await reviewWith((saved) => {
    saved.intent.quote.quoteId = "quote-other-tab";
    saved.intent.quote.fee.reserveAtomic = "70000000000000000";
    saved.intent.quote.maxGasAllowanceWei = "900000000000";
    saved.intent.quote.expiresAt -= 60_000;
  });
  await send();
  await vi.waitFor(() => expect(text()).toContain("0.07 test USDm reserved"));
  expect(text()).toContain("Another tab prepared this send. Check the fee.");
  expect(approved).toEqual([]);
  await send();
  await vi.waitFor(() => expect(approved).toHaveLength(1));
  expect(approved[0]!.intent.quote.maxGasAllowanceWei).toBe("900000000000");
});

test.each([
  ["opened by another tab", "opening", null],
  ["cancelled with a transaction", "cancelled", "0x" + "ab".repeat(32)],
] as const)("a send %s is being checked, and nothing offers to send it again", async (_, outcome, hash) => {
  const { send, approved } = await reviewWith((saved) => {
    saved.status = "review_required";
    saved.transaction_hash = saved.intent.payment.transactionHash = hash;
    saved.intent.payment.everDispatched = true;
    saved.intent.payment.attempts = [
      { attemptId: "attempt-other-tab", action: "pay", outcome, transactionHash: hash, createdAt: 1 },
    ];
  });
  await send();
  await vi.waitFor(() => expect(text()).toContain("Checking this send"));
  expect(text()).not.toContain("Not sent");
  expect(text()).not.toContain("You declined it");
  expect(["Try again", "Cancel", "New send"].filter(button)).toEqual([]);
  expect(approved).toEqual([]);
});
