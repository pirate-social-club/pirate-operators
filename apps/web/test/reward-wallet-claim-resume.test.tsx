// @vitest-environment jsdom
import { render } from "@solidjs/web";
import { createRoot } from "solid-js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { toast, Toaster } from "../src/design-system.ts";
import { LiveRewardWallet } from "../src/live/rewards.tsx";
import { useRewardWalletController } from "../src/wallet/use-reward-wallet.ts";
import { CommunityRequestError } from "../src/live/api.ts";
import type {
  ClaimOutcome,
  RewardCredit,
  RewardWalletView,
  VerificationIntent,
} from "../../../packages/rewards/contracts.ts";
import type { RewardsData } from "../src/live/rewards-data.ts";
import type { RewardReadLifetime } from "../src/wallet/private-reward-scope.ts";

const disposers: Array<() => void> = [];

function mount(view: () => any) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const dispose = render(view, host);
  disposers.push(() => {
    dispose();
    host.remove();
  });
  return host;
}

const accountId = "11111111-1111-4111-8111-111111111111";
const otherAccountId = "22222222-2222-4222-8222-222222222222";
const address = `0x${"55".repeat(20)}`;
const token = `0x${"11".repeat(20)}`;

function makeView(
  overrides: Partial<RewardWalletView> & { accountId?: string } = {},
): RewardWalletView {
  return {
    schema: "pirate.learner-wallet/1",
    accountId,
    address,
    chainId: 6343,
    token,
    decimals: 6,
    balanceAtomic: "0",
    operator: false,
    practiceOnly: true,
    drawings: [],
    ...overrides,
  } as RewardWalletView;
}

function makeCredit(accepted: boolean): RewardCredit {
  return {
    credit_id: "credit_0001",
    offer_id: "offer_0001",
    account_id: accountId,
    chain_id: 6343,
    token_address: token,
    token_decimals: 6,
    amount_atomic: "180000",
    paid_atomic: "0",
    payment_id: null,
    claim: {
      status: accepted ? "accepted" : "unclaimed",
      payout_status: "awaiting_payment",
    },
  };
}

function makeExpiredCredit(): RewardCredit {
  return {
    ...makeCredit(false),
    claim: {
      status: "expired",
      payout_status: "awaiting_payment",
    },
  };
}

/** The sheet names the wallet that is paid, and nothing is claimed before it. */
async function confirmClaim() {
  const claim = await vi.waitFor(() => {
    const sheet = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(sheet?.textContent).toContain("Pays to ");
    return Array.from(sheet!.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Claim",
    )!;
  });
  claim.click();
}

beforeEach(() => {
  window.history.replaceState(null, "", "/wallet");
  vi.spyOn(window, "open").mockReturnValue(null);
  // These cases follow the phone flow, with its tap on Open Very.
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1",
  );
  if (typeof window.matchMedia !== "function") {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
    });
  }
});

afterEach(() => {
  while (disposers.length) disposers.pop()!();
  window.history.replaceState(null, "", "/wallet");
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Wallet claim-resume verified poll / refreshWallet abort race", () => {
  test("superseded post-verify credits read abort never reschedules poll, restores ?claim=, or replays claim on reload", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let verified = false;
    let accepted = false;
    let pollCalls = 0;
    let claimCalls = 0;
    let creditsAfterVerify = 0;
    let abortedReads = 0;

    const data: RewardsData = {
      wallet: async () => makeView(),
      credits: async (_expectedOwner, lifetime?: RewardReadLifetime) => {
        if (verified) {
          creditsAfterVerify += 1;
          if (creditsAfterVerify === 1) {
            return await new Promise<RewardCredit[]>((_resolve, reject) => {
              const abort = () => {
                abortedReads += 1;
                reject(new DOMException("The operation was aborted.", "AbortError"));
              };
              if (lifetime?.signal.aborted) abort();
              else lifetime?.signal.addEventListener("abort", abort, { once: true });
            });
          }
        }
        return [makeCredit(accepted)];
      },
      claim: async (): Promise<{ outcome: ClaimOutcome; credit: RewardCredit }> => {
        claimCalls += 1;
        if (verified) accepted = true;
        return {
          outcome: verified ? "accepted" : "verification_missing",
          credit: makeCredit(accepted),
        };
      },
      intent: async (): Promise<VerificationIntent> => ({
        intent_id: "intent_0001",
        state: "pending",
        expires_at: Date.now() + 300_000,
        launch_url: "https://verify.example/palm?intent=intent_0001",
      }),
      poll: async (): Promise<VerificationIntent> => {
        pollCalls += 1;
        return {
          intent_id: "intent_0001",
          state: verified ? "verified" : "pending",
          expires_at: Date.now() + 300_000,
          launch_url: verified ? null : "https://verify.example/palm?intent=intent_0001",
        };
      },
      operator: async () => {
        throw Error("unused");
      },
      operation: async () => {
        throw Error("unused");
      },
    };

    const host = mount(() => (
      <LiveRewardWallet csrf="csrf-race" onExit={() => {}} data={data} />
    ));
    await vi.advanceTimersByTimeAsync(0);
    expect(host.querySelector("[data-wallet-hub]")).not.toBeNull();

    const claimBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Claim",
    )!;
    claimBtn.click();
    await confirmClaim();
    await vi.advanceTimersByTimeAsync(0);
    expect(claimCalls).toBe(1);

    const scanBtn = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ).find((b) => b.textContent?.trim() === "Open Very.org app")!;
    scanBtn.click();
    await vi.waitFor(() => {
      expect(pollCalls).toBe(1);
    });

    // Flip verifier to verified and advance to the scheduled 3s poll.
    verified = true;
    await vi.advanceTimersByTimeAsync(3000);
    await vi.waitFor(() => {
      expect(claimCalls).toBe(2);
      expect(abortedReads).toBe(1);
    });

    // Claim resumed once, superseded the delayed post-verify credits read, and settled cleanly.
    expect(claimCalls).toBe(2);
    expect(abortedReads).toBe(1);
    expect(pollCalls).toBe(2);
    expect(location.pathname + location.search).toBe("/wallet");
    expect(host.textContent).toContain("Not paid yet");
    expect(host.textContent).not.toContain("Couldn’t check");

    // Advancing well past multiple poll intervals must NOT schedule another poll or restore ?claim=.
    await vi.advanceTimersByTimeAsync(12_000);
    expect(pollCalls).toBe(2);
    expect(claimCalls).toBe(2);
    expect(location.pathname + location.search).toBe("/wallet");
    expect(host.textContent).not.toContain("Couldn’t check");

    // Full reload at the current URL must keep claim count at 2 (zero extra claim POST).
    while (disposers.length) disposers.pop()!();
    const reloaded = mount(() => (
      <LiveRewardWallet csrf="csrf-race-reload" onExit={() => {}} data={data} />
    ));
    await vi.advanceTimersByTimeAsync(0);
    expect(reloaded.textContent).toContain("Not paid yet");
    expect(claimCalls).toBe(2);
    expect(pollCalls).toBe(2);
    expect(location.pathname + location.search).toBe("/wallet");
  });

  test("post-verify 401 and account change still fail closed while genuine poll errors keep retry budget", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let mode: "poll-503" | "verify-401" | "verify-account-change" = "poll-503";
    let pollCalls = 0;
    let accountChanged = 0;
    let verified = false;

    const makeData = (): RewardsData => ({
      wallet: async () => {
        if (verified && mode === "verify-401") {
          throw Object.assign(Error("Unauthorized"), { status: 401 });
        }
        if (verified && mode === "verify-account-change") {
          return makeView({ accountId: otherAccountId });
        }
        return makeView();
      },
      credits: async () => [makeCredit(false)],
      claim: async () => ({
        outcome: "verification_missing",
        credit: makeCredit(false),
      }),
      intent: async () => ({
        intent_id: "intent_0002",
        state: "pending",
        expires_at: Date.now() + 300_000,
        launch_url: "https://verify.example/palm?intent=intent_0002",
      }),
      poll: async () => {
        pollCalls += 1;
        if (mode === "poll-503" && pollCalls >= 2) {
          throw Error("Verifier timeout");
        }
        return {
          intent_id: "intent_0002",
          state: verified ? "verified" : "pending",
          expires_at: Date.now() + 300_000,
          launch_url: verified ? null : "https://verify.example/palm?intent=intent_0002",
        };
      },
      operator: async () => {
        throw Error("unused");
      },
      operation: async () => {
        throw Error("unused");
      },
    });

    // 1. Genuine data.poll() failure says nothing until the fifth, then offers Try again.
    const host1 = mount(() => (
      <LiveRewardWallet csrf="csrf-1" onExit={() => {}} data={makeData()} />
    ));
    await vi.advanceTimersByTimeAsync(0);
    Array.from(host1.querySelectorAll("button"))
      .find((b) => b.textContent?.trim() === "Claim")!
      .click();
    await confirmClaim();
    await vi.advanceTimersByTimeAsync(0);
    Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'))
      .find((b) => b.textContent?.trim() === "Open Very.org app")!
      .click();
    await vi.waitFor(() => {
      expect(pollCalls).toBe(1);
    });
    const checkSheet = () => document.body.querySelector('[role="dialog"]')!.textContent;
    const quiet = checkSheet();
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(3000);
      expect(checkSheet()).toBe(quiet);
    }
    await vi.advanceTimersByTimeAsync(3000);
    expect(pollCalls).toBe(6);
    expect(checkSheet()).toBe("Couldn’t checkTry againCancel");

    // 2. Post-verify 401 on refreshWallet masks wallet via loseAuthority().
    while (disposers.length) disposers.pop()!();
    window.history.replaceState(null, "", "/wallet");
    mode = "verify-401";
    pollCalls = 0;
    verified = false;
    const host2 = mount(() => (
      <LiveRewardWallet csrf="csrf-2" onExit={() => {}} data={makeData()} />
    ));
    await vi.advanceTimersByTimeAsync(0);
    Array.from(host2.querySelectorAll("button"))
      .find((b) => b.textContent?.trim() === "Claim")!
      .click();
    await confirmClaim();
    await vi.advanceTimersByTimeAsync(0);
    Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'))
      .find((b) => b.textContent?.trim() === "Open Very.org app")!
      .click();
    await vi.waitFor(() => {
      expect(pollCalls).toBe(1);
    });
    verified = true;
    await vi.advanceTimersByTimeAsync(3000);
    await vi.waitFor(() => {
      expect(host2.querySelector("[data-wallet-hub]")).toBeNull();
    });
    expect(host2.textContent).toContain("Sign in again");
    expect(location.pathname + location.search).toBe("/wallet");

    // 3. Post-verify account change triggers onAccountChanged and masks wallet.
    while (disposers.length) disposers.pop()!();
    window.history.replaceState(null, "", "/wallet");
    mode = "verify-account-change";
    pollCalls = 0;
    verified = false;
    const host3 = mount(() => (
      <LiveRewardWallet
        csrf="csrf-3"
        onExit={() => {}}
        onAccountChanged={() => {
          accountChanged += 1;
        }}
        data={makeData()}
      />
    ));
    await vi.advanceTimersByTimeAsync(0);
    Array.from(host3.querySelectorAll("button"))
      .find((b) => b.textContent?.trim() === "Claim")!
      .click();
    await confirmClaim();
    await vi.advanceTimersByTimeAsync(0);
    Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'))
      .find((b) => b.textContent?.trim() === "Open Very.org app")!
      .click();
    await vi.waitFor(() => {
      expect(pollCalls).toBe(1);
    });
    verified = true;
    await vi.advanceTimersByTimeAsync(3000);
    await vi.waitFor(() => {
      expect(accountChanged).toBe(1);
    });
    expect(host3.querySelector("[data-wallet-hub]")).toBeNull();
    expect(location.pathname + location.search).toBe("/wallet");
  });
});

describe("Wallet claim expiry and opening-state recovery", () => {
  test("HTTP 410 reward_credit_expired on claim() moves the expired prize to Activity, cleans /wallet, and shows a non-deadline notice", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let expired = false;
    let claimCalls = 0;

    const data: RewardsData = {
      wallet: async () => makeView(),
      credits: async () => [expired ? makeExpiredCredit() : makeCredit(false)],
      claim: async () => {
        claimCalls += 1;
        expired = true;
        throw new CommunityRequestError(
          "That didn’t work. Try again.",
          410,
          "reward_credit_expired",
        );
      },
      intent: async () => {
        throw Error("unused");
      },
      poll: async () => {
        throw Error("unused");
      },
      operator: async () => {
        throw Error("unused");
      },
      operation: async () => {
        throw Error("unused");
      },
    };

    const host = mount(() => (
      <LiveRewardWallet csrf="csrf-expire-claim" onExit={() => {}} data={data} />
    ));
    await vi.advanceTimersByTimeAsync(0);
    expect(host.textContent).toContain("You won $0.18");

    const claimBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Claim",
    )!;
    claimBtn.click();
    await confirmClaim();
    await vi.waitFor(() => {
      expect(host.textContent).toContain(
        "This reward can no longer be claimed.",
      );
    });

    expect(claimCalls).toBe(1);
    expect(host.textContent).not.toContain("You won");
    expect(host.textContent).toContain("Expired$0.18");
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(location.pathname + location.search).toBe("/wallet");
    expect(host.textContent).not.toMatch(/deadline|days? left|countdown|expires? in/i);
  });

  test("HTTP 410 reward_credit_expired on intent() closes the claim modal, moves the expired prize to Activity, and cleans /wallet", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let expired = false;
    let intentCalls = 0;
    let pollCalls = 0;

    const data: RewardsData = {
      wallet: async () => makeView(),
      credits: async () => [expired ? makeExpiredCredit() : makeCredit(false)],
      claim: async () => ({
        outcome: "verification_missing",
        credit: makeCredit(false),
      }),
      intent: async () => {
        intentCalls += 1;
        expired = true;
        throw new CommunityRequestError(
          "That didn’t work. Try again.",
          410,
          "reward_credit_expired",
        );
      },
      poll: async () => {
        pollCalls += 1;
        throw Error("unused");
      },
      operator: async () => {
        throw Error("unused");
      },
      operation: async () => {
        throw Error("unused");
      },
    };

    const host = mount(() => (
      <LiveRewardWallet csrf="csrf-expire-intent" onExit={() => {}} data={data} />
    ));
    await vi.advanceTimersByTimeAsync(0);
    expect(host.textContent).toContain("You won $0.18");

    Array.from(host.querySelectorAll("button"))
      .find((b) => b.textContent?.trim() === "Claim")!
      .click();
    await confirmClaim();
    await vi.advanceTimersByTimeAsync(0);

    Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    )
      .find((b) => b.textContent?.trim() === "Open Very.org app")!
      .click();

    await vi.waitFor(() => {
      expect(host.textContent).toContain(
        "This reward can no longer be claimed.",
      );
    });

    expect(intentCalls).toBe(1);
    expect(pollCalls).toBe(0);
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(host.textContent).not.toContain("You won");
    expect(host.textContent).toContain("Expired$0.18");
    expect(location.pathname + location.search).toBe("/wallet");
  });

  test("a scan link left by another wallet is dropped once, and the next Claim gets its own code", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    window.history.replaceState(
      null,
      "",
      "/verify/very?purpose=reward_claim&return_to=%2Fwallet%3Fclaim%3Dcredit_other&intent=intent_other_wallet",
    );
    const polled: string[] = [];
    let intentCalls = 0;
    const own: VerificationIntent = {
      intent_id: "intent_own_wallet",
      state: "pending",
      expires_at: Date.now() + 300_000,
      launch_url: "https://verify.example/palm?intent=intent_own_wallet",
    };
    const data: RewardsData = {
      wallet: async () => makeView(),
      credits: async () => [makeCredit(false)],
      claim: async () => ({
        outcome: "verification_missing",
        credit: makeCredit(false),
      }),
      intent: async () => {
        intentCalls += 1;
        return own;
      },
      poll: async (id) => {
        polled.push(id);
        if (id !== own.intent_id)
          throw new CommunityRequestError(
            "That didn’t work. Try again.",
            404,
            "reward_intent_not_found",
          );
        return own;
      },
      operator: async () => {
        throw Error("unused");
      },
      operation: async () => {
        throw Error("unused");
      },
    };

    const host = mount(() => (
      <LiveRewardWallet csrf="csrf-other-link" onExit={() => {}} data={data} />
    ));
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => {
      expect(host.textContent).toContain("Press Claim to start again.");
    });
    expect(location.pathname + location.search).toBe("/wallet");
    expect(polled).toEqual(["intent_other_wallet"]);
    expect(intentCalls).toBe(0);

    Array.from(host.querySelectorAll("button"))
      .find((b) => b.textContent?.trim() === "Claim")!
      .click();
    await confirmClaim();
    await vi.advanceTimersByTimeAsync(0);
    Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    )
      .find((b) => b.textContent?.trim() === "Open Very.org app")!
      .click();
    await vi.waitFor(() => {
      expect(polled).toEqual(["intent_other_wallet", "intent_own_wallet"]);
    });
    expect(intentCalls).toBe(1);
    expect(new URL(location.href).searchParams.get("intent")).toBe(
      "intent_own_wallet",
    );
  });

  // A check that hangs is not counted as missed and plans no other one, so the
  // sheet would wait until the browser gives up, long after the code is over.
  test.each([
    ["back from Very", 1],
    ["while the sheet waits", 2],
  ])("a check without an answer is given up and the scan is checked again, %s", async (_label, hanging) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    window.history.replaceState(
      null,
      "",
      "/verify/very?purpose=reward_claim&return_to=%2Fwallet%3Fclaim%3Dcredit_0001&intent=intent_0001",
    );
    let polls = 0, intents = 0, claims = 0;
    const data: RewardsData = {
      wallet: async () => makeView(),
      credits: async () => [makeCredit(claims > 0)],
      claim: async () => {
        claims += 1;
        return { outcome: "accepted", credit: makeCredit(true) };
      },
      intent: async () => {
        intents += 1;
        throw Error("a second scan");
      },
      poll: async (): Promise<VerificationIntent> => {
        polls += 1;
        if (polls === hanging) return new Promise(() => {});
        return {
          intent_id: "intent_0001",
          state: polls > hanging ? "verified" : "pending",
          expires_at: Date.now() + 300_000,
          launch_url: null,
        };
      },
      operator: async () => {
        throw Error("unused");
      },
      operation: async () => {
        throw Error("unused");
      },
    };
    const host = mount(() => (
      <LiveRewardWallet csrf="csrf-hanging-check" onExit={() => {}} data={data} />
    ));
    await vi.waitFor(() => expect(polls).toBe(hanging));
    await vi.advanceTimersByTimeAsync(24_000);
    await vi.waitFor(() => expect(host.textContent).toContain("Not paid yet"));
    expect([polls, intents, claims]).toEqual([hanging + 1, 0, 1]);
  });

  test("HTTP 410 reward_credit_expired on poll() stops polling immediately without retries, moves the expired prize to Activity, and restores /wallet", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let expired = false;
    let pollCalls = 0;

    const data: RewardsData = {
      wallet: async () => makeView(),
      credits: async () => [expired ? makeExpiredCredit() : makeCredit(false)],
      claim: async () => ({
        outcome: "verification_missing",
        credit: makeCredit(false),
      }),
      intent: async (): Promise<VerificationIntent> => ({
        intent_id: "intent_expire_poll",
        state: "pending",
        expires_at: Date.now() + 300_000,
        launch_url: "https://verify.example/palm?intent=intent_expire_poll",
      }),
      poll: async (): Promise<VerificationIntent> => {
        pollCalls += 1;
        if (pollCalls >= 2) {
          expired = true;
          throw new CommunityRequestError(
            "That didn’t work. Try again.",
            410,
            "reward_credit_expired",
          );
        }
        return {
          intent_id: "intent_expire_poll",
          state: "pending",
          expires_at: Date.now() + 300_000,
          launch_url: "https://verify.example/palm?intent=intent_expire_poll",
        };
      },
      operator: async () => {
        throw Error("unused");
      },
      operation: async () => {
        throw Error("unused");
      },
    };

    const host = mount(() => (
      <LiveRewardWallet csrf="csrf-expire-poll" onExit={() => {}} data={data} />
    ));
    await vi.advanceTimersByTimeAsync(0);

    Array.from(host.querySelectorAll("button"))
      .find((b) => b.textContent?.trim() === "Claim")!
      .click();
    await confirmClaim();
    await vi.advanceTimersByTimeAsync(0);

    Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    )
      .find((b) => b.textContent?.trim() === "Open Very.org app")!
      .click();
    await vi.waitFor(() => {
      expect(pollCalls).toBe(1);
    });
    expect(location.pathname).toBe("/verify/very");

    await vi.advanceTimersByTimeAsync(3000);
    await vi.waitFor(() => {
      expect(host.textContent).toContain(
        "This reward can no longer be claimed.",
      );
    });

    expect(pollCalls).toBe(2);
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(location.pathname + location.search).toBe("/wallet");
    expect(host.textContent).not.toContain("You won");
    expect(host.textContent).toContain("Expired$0.18");
    expect(host.textContent).not.toContain("Couldn’t check");

    // Advance past multiple poll intervals: zero retry requests may be scheduled.
    await vi.advanceTimersByTimeAsync(18_000);
    expect(pollCalls).toBe(2);
    expect(location.pathname + location.search).toBe("/wallet");
  });

  // The scan ended after its five minutes: the server refuses the code, and the
  // prize is still held. It must not be called gone, and a new scan must follow.
  test("a scan that ends after its code expired keeps the prize and offers a new scan on a phone", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let intents = 0, polls = 0;
    const data: RewardsData = {
      wallet: async () => makeView(),
      credits: async () => [makeCredit(false)],
      claim: async () => ({ outcome: "verification_missing", credit: makeCredit(false) }),
      intent: async (): Promise<VerificationIntent> => ({
        intent_id: `intent_000${++intents}`,
        state: "pending",
        expires_at: Date.now() + 300_000,
        launch_url: "https://verify.example/palm",
      }),
      poll: async (id): Promise<VerificationIntent> => {
        polls += 1;
        if (id === "intent_0001")
          throw new CommunityRequestError("That didn’t work. Try again.", 409, "reward_verification_expired");
        return { intent_id: id, state: "pending", expires_at: Date.now() + 300_000, launch_url: "https://verify.example/palm" };
      },
      operator: async () => { throw Error("unused"); },
      operation: async () => { throw Error("unused"); },
    };
    const host = mount(() => <LiveRewardWallet csrf="csrf-late-scan" onExit={() => {}} data={data} />);
    await vi.advanceTimersByTimeAsync(0);
    const press = (root: ParentNode, name: string) =>
      Array.from(root.querySelectorAll("button")).find((b) => b.textContent?.trim() === name)!.click();
    press(host, "Claim");
    await confirmClaim();
    await vi.advanceTimersByTimeAsync(0);
    const dialog = () => document.body.querySelector('[role="dialog"]');
    press(dialog()!, "Open Very.org app");
    await vi.waitFor(() => expect(dialog()?.textContent).toContain("Scan timed out"));
    expect(document.body.textContent).not.toContain("can no longer be claimed");
    press(dialog()!, "Try again");
    await vi.waitFor(() => expect([intents, polls]).toEqual([2, 2]));
    expect(dialog()?.textContent).not.toContain("timed out");
  });

  // How a refusal can pass for a missed check, or for time running out:
  // 1. the server calls a refused scan expired, long before its time;
  // 2. the check itself is answered with a refusal, which asking again repeats.
  test.each<[string, () => Promise<VerificationIntent>]>([
    ["a scan that ended before its time", async () => ({
      intent_id: "intent_0001", state: "expired", expires_at: Date.now() + 200_000, launch_url: null,
    })],
    ["a check that is refused", async () => { throw new CommunityRequestError("Not this one.", 422, "refused"); }],
  ])("%s is said at once, and nothing more is asked", async (_label, refuse) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let polls = 0;
    const pending: VerificationIntent = {
      intent_id: "intent_0001", state: "pending", expires_at: Date.now() + 300_000, launch_url: "https://verify.example/palm",
    };
    const host = mount(() => <LiveRewardWallet csrf="csrf-refused" onExit={() => {}} data={{
      wallet: async () => makeView(),
      credits: async () => [makeCredit(false)],
      claim: async () => ({ outcome: "verification_missing", credit: makeCredit(false) }),
      intent: async () => pending,
      poll: async () => (++polls === 1 ? pending : refuse()),
    } as unknown as RewardsData} />);
    await vi.advanceTimersByTimeAsync(0);
    const press = (root: ParentNode, name: string) =>
      Array.from(root.querySelectorAll("button")).find((b) => b.textContent?.trim() === name)!.click();
    press(host, "Claim");
    await confirmClaim();
    await vi.advanceTimersByTimeAsync(0);
    const dialog = () => document.body.querySelector('[role="dialog"]');
    press(dialog()!, "Open Very.org app");
    await vi.waitFor(() => expect(polls).toBe(1));
    await vi.advanceTimersByTimeAsync(3_000);
    await vi.waitFor(() => expect(dialog()?.textContent).toBe("Couldn’t checkTry againCancel"));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(polls).toBe(2);
    expect(host.textContent).toContain("You won $0.18");
  });

  // Closing Send asks for the balance again. A read that began before the send
  // arrived is no answer to that.
  test("a balance asked for during a refresh is read again after it", async () => {
    const answers: ((balance: string) => void)[] = [];
    const wallet = createRoot((dispose) => {
      disposers.push(dispose);
      return useRewardWalletController({
        csrf: "csrf-again",
        onExit: () => {},
        data: {
          wallet: () => new Promise((resolve) => answers.push((balanceAtomic) => resolve(makeView({ balanceAtomic })))),
          credits: async () => [],
        } as unknown as RewardsData,
      });
    });
    void wallet.run(wallet.refresh);
    await vi.waitFor(() => expect(wallet.busy()).toBe(true));
    wallet.refreshAfterSend();
    wallet.refreshAfterSend();
    expect(answers.length).toBe(1);
    answers[0]!("100");
    await vi.waitFor(() => expect(answers.length).toBe(2));
    answers[1]!("40");
    await vi.waitFor(() => expect([wallet.busy(), wallet.view()?.balanceAtomic]).toEqual([false, "40"]));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(answers.length).toBe(2);
  });

  test("a balance read after a send leaves the message of a claim on screen", async () => {
    let reads = 0;
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => { answer = resolve; });
    const wallet = createRoot((dispose) => {
      disposers.push(dispose);
      return useRewardWalletController({
        csrf: "csrf-message",
        onExit: () => {},
        data: {
          wallet: async () => { reads++; return makeView(); },
          credits: async () => [makeCredit(false)],
          claim: async () => {
            await answered;
            return { outcome: "subject_conflict", credit: makeCredit(false) };
          },
        } as unknown as RewardsData,
      });
    });
    await vi.waitFor(() => expect([wallet.busy(), reads]).toEqual([false, 1]));
    const claiming = wallet.run(() => wallet.claim("credit_0001"));
    await vi.waitFor(() => expect(wallet.busy()).toBe(true));
    wallet.refreshAfterSend();
    answer();
    await claiming;
    const message = wallet.notice();
    expect(message).not.toBe("");
    // The claim reads once itself; the one after the send follows.
    await vi.waitFor(() => expect([wallet.busy(), reads]).toEqual([false, 3]));
    expect(wallet.notice()).toBe(message);
  });

  test("a scan that comes too soon after others says when to try again, and asks for nothing by itself", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let intentCalls = 0;
    const unused = async () => {
      throw Error("unused");
    };
    const data: RewardsData = {
      wallet: async () => makeView(),
      credits: async () => [makeCredit(false)],
      claim: async () => ({ outcome: "verification_missing", credit: makeCredit(false) }),
      intent: async () => {
        intentCalls += 1;
        throw Object.assign(Error("That didn’t work. Try again."), {
          status: 429,
          code: "reward_scan_too_soon",
        });
      },
      poll: unused,
      operator: unused,
      operation: unused,
    };
    const host = mount(() => (
      <LiveRewardWallet csrf="csrf-too-soon" onExit={() => {}} data={data} />
    ));
    await vi.advanceTimersByTimeAsync(0);
    Array.from(host.querySelectorAll("button"))
      .find((b) => b.textContent?.trim() === "Claim")!
      .click();
    await confirmClaim();
    await vi.advanceTimersByTimeAsync(0);
    Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    )
      .find((b) => b.textContent?.trim() === "Open Very.org app")!
      .click();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[role="dialog"]')?.textContent).toBe(
        "Couldn’t checkTry again in a minute.Try againCancel",
      );
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(intentCalls).toBe(1);
  });

  test.each([["goes on by itself", false], ["ends with Cancel", true]])("a wait before the next scan says how long, and %s", async (_label, cancels) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let intentCalls = 0;
    const unused = async () => {
      throw Error("unused");
    };
    const pending = (): VerificationIntent => ({
      intent_id: "intent_after_wait",
      state: "pending",
      expires_at: Date.now() + 300_000,
      launch_url: "https://verify.example/palm?intent=intent_after_wait",
    });
    const data: RewardsData = {
      wallet: async () => makeView(),
      credits: async () => [makeCredit(false)],
      claim: async () => ({ outcome: "verification_missing", credit: makeCredit(false) }),
      intent: async () => {
        intentCalls += 1;
        if (intentCalls > 1) return pending();
        throw Object.assign(Error("That didn’t work. Try again."), {
          status: 429,
          code: "reward_scan_too_soon",
          retryAfterSeconds: 14,
        });
      },
      poll: async () => pending(),
      operator: unused,
      operation: unused,
    };
    const host = mount(() => (
      <LiveRewardWallet csrf="csrf-wait" onExit={() => {}} data={data} />
    ));
    const sheet = () => document.body.querySelector('[role="dialog"]');
    const press = (name: string) =>
      Array.from(sheet()!.querySelectorAll("button"))
        .find((b) => b.textContent?.trim() === name)!
        .click();
    await vi.advanceTimersByTimeAsync(0);
    Array.from(host.querySelectorAll("button"))
      .find((b) => b.textContent?.trim() === "Claim")!
      .click();
    await confirmClaim();
    await vi.advanceTimersByTimeAsync(0);
    press("Open Very.org app");
    await vi.waitFor(() =>
      expect(sheet()?.textContent).toBe("Prove you’re humanNext scan in 14 seconds.Cancel"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sheet()?.textContent).toContain("Next scan in 10 seconds.");
    expect(intentCalls).toBe(1);
    if (cancels) press("Cancel");
    await vi.advanceTimersByTimeAsync(11_000);
    expect(intentCalls).toBe(cancels ? 1 : 2);
    if (cancels) expect(sheet()).toBeNull();
    else {
      expect(location.pathname).toBe("/verify/very");
      expect(sheet()?.querySelector("a")?.textContent).toBe("Open Very.org app");
    }
  });

  test("state === 'opening' with null launch_url from intent() or poll() says that no code came, stops polling and leaves a clean /wallet", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let intentCalls = 0;
    let pollCalls = 0;
    let mode: "opening-intent" | "opening-poll" = "opening-intent";

    const makeData = (): RewardsData => ({
      wallet: async () => makeView(),
      credits: async () => [makeCredit(false)],
      claim: async () => ({
        outcome: "verification_missing",
        credit: makeCredit(false),
      }),
      intent: async (): Promise<VerificationIntent> => {
        intentCalls += 1;
        if (mode === "opening-intent") {
          return {
            intent_id: "intent_opening_1",
            state: "opening",
            expires_at: Date.now() + 300_000,
            launch_url: null,
          };
        }
        return {
          intent_id: "intent_opening_2",
          state: "pending",
          expires_at: Date.now() + 300_000,
          launch_url: "https://verify.example/palm?intent=intent_opening_2",
        };
      },
      poll: async (): Promise<VerificationIntent> => {
        pollCalls += 1;
        if (mode === "opening-poll" && pollCalls >= 2) {
          return {
            intent_id: "intent_opening_2",
            state: "opening",
            expires_at: Date.now() + 300_000,
            launch_url: null,
          };
        }
        return {
          intent_id: "intent_opening_2",
          state: "pending",
          expires_at: Date.now() + 300_000,
          launch_url: "https://verify.example/palm?intent=intent_opening_2",
        };
      },
      operator: async () => {
        throw Error("unused");
      },
      operation: async () => {
        throw Error("unused");
      },
    });

    // 1. intent() returns { state: 'opening', launch_url: null }.
    const host1 = mount(() => (
      <LiveRewardWallet csrf="csrf-open-1" onExit={() => {}} data={makeData()} />
    ));
    await vi.advanceTimersByTimeAsync(0);
    Array.from(host1.querySelectorAll("button"))
      .find((b) => b.textContent?.trim() === "Claim")!
      .click();
    await confirmClaim();
    await vi.advanceTimersByTimeAsync(0);
    Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    )
      .find((b) => b.textContent?.trim() === "Open Very.org app")!
      .click();

    await vi.waitFor(() => {
      expect(document.body.querySelector('[role="dialog"]')?.textContent).toBe(
        "Couldn’t load the codeOpen Very.org appDownload app",
      );
    });
    expect(location.pathname + location.search).toBe("/wallet");
    expect(intentCalls).toBe(1);
    expect(pollCalls).toBe(0);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(intentCalls).toBe(1);
    expect(pollCalls).toBe(0);

    // 2. poll() returns { state: 'opening', launch_url: null }.
    while (disposers.length) disposers.pop()!();
    window.history.replaceState(null, "", "/wallet");
    mode = "opening-poll";
    intentCalls = 0;
    pollCalls = 0;
    const host2 = mount(() => (
      <LiveRewardWallet csrf="csrf-open-2" onExit={() => {}} data={makeData()} />
    ));
    await vi.advanceTimersByTimeAsync(0);
    Array.from(host2.querySelectorAll("button"))
      .find((b) => b.textContent?.trim() === "Claim")!
      .click();
    await confirmClaim();
    await vi.advanceTimersByTimeAsync(0);
    Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    )
      .find((b) => b.textContent?.trim() === "Open Very.org app")!
      .click();
    await vi.waitFor(() => {
      expect(pollCalls).toBe(1);
    });
    expect(location.pathname).toBe("/verify/very");

    await vi.advanceTimersByTimeAsync(3000);
    await vi.waitFor(() => {
      expect(document.body.querySelector('[role="dialog"]')?.textContent).toBe(
        "Couldn’t load the codeOpen Very.org appDownload app",
      );
    });
    expect(location.pathname + location.search).toBe("/wallet");
    expect(intentCalls).toBe(1);
    expect(pollCalls).toBe(2);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(intentCalls).toBe(1);
    expect(pollCalls).toBe(2);
  });
});

describe("Wallet claimFromRow post-claim refresh failure vs actual claim failure", () => {
  test("accepted claim followed by dropped refresh says Not paid yet and that the numbers are old, and does not claim failure", async () => {
    let accepted = false;
    let walletCalls = 0;
    let claimCalls = 0;

    const data: RewardsData = {
      wallet: async () => {
        walletCalls += 1;
        if (walletCalls === 2) {
          throw new TypeError("Failed to fetch");
        }
        return makeView();
      },
      credits: async () => [makeCredit(accepted)],
      claim: async () => {
        claimCalls += 1;
        accepted = true;
        return { outcome: "accepted", credit: makeCredit(true) };
      },
      intent: async () => {
        throw Error("unused");
      },
      poll: async () => {
        throw Error("unused");
      },
      operator: async () => {
        throw Error("unused");
      },
      operation: async () => {
        throw Error("unused");
      },
    };

    const host = mount(() => (
      <>
        <LiveRewardWallet csrf="csrf-claim-refresh-drop" onExit={() => {}} data={data} />
        <Toaster />
      </>
    ));
    await vi.waitFor(() => {
      expect(host.querySelector("[data-wallet-hub]")).not.toBeNull();
    });

    const claimBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Claim",
    )!;
    claimBtn.click();
    await confirmClaim();

    await vi.waitFor(() => {
      expect(host.textContent).toContain("Not paid yet");
    });
    expect(claimCalls).toBe(1);
    expect(
      Array.from(host.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "Claim",
      ),
    ).toBeUndefined();
    expect(host.textContent).not.toContain("Couldn’t confirm the claim");
    expect(host.textContent).not.toContain("Failed to fetch");
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(
        "Couldn’t refresh",
      ),
    );

    host.querySelector<HTMLButtonElement>('button[aria-label="Refresh balances"]')!.click();

    await vi.waitFor(() =>
      expect(document.body.textContent).not.toContain("Couldn’t refresh"),
    );
    expect(claimCalls).toBe(1);
    expect(walletCalls).toBe(3);
    expect(host.textContent).toContain("Not paid yet");
  });

  test("a claim that actually fails still reports Claiming failed and keeps the Claim button", async () => {
    let claimCalls = 0;
    const data: RewardsData = {
      wallet: async () => makeView(),
      credits: async () => [makeCredit(false)],
      claim: async () => {
        claimCalls += 1;
        throw new TypeError("Failed to fetch");
      },
      intent: async () => {
        throw Error("unused");
      },
      poll: async () => {
        throw Error("unused");
      },
      operator: async () => {
        throw Error("unused");
      },
      operation: async () => {
        throw Error("unused");
      },
    };

    const host = mount(() => (
      <LiveRewardWallet csrf="csrf-claim-actual-fail" onExit={() => {}} data={data} />
    ));
    await vi.waitFor(() => {
      expect(host.querySelector("[data-wallet-hub]")).not.toBeNull();
    });

    const claimBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Claim",
    )!;
    claimBtn.click();
    await confirmClaim();

    await vi.waitFor(() => {
      expect(host.querySelector('[role="alert"]')?.textContent).toContain(
        "Couldn’t confirm the claim. Try again.",
      );
    });
    expect(claimCalls).toBe(1);
    expect(host.textContent).not.toContain("Not paid yet");
    expect(
      Array.from(host.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "Claim",
      )?.disabled,
    ).toBe(false);
  });
});
