// Actual operator route, payment panel and signing path; only the data port and hosted wallet are doubles.
import { render } from "@solidjs/web";
import { afterEach, expect, test, vi } from "vitest";
import { LiveRewardOperator } from "../src/live/reward-operator.tsx";
import {
  signRewardPayment,
  type RewardMoss,
} from "../src/live/reward-wallet.ts";
import { createRewardOperatorStoryData } from "../src/wallet/reward-operator-story-fixtures.ts";
import type { RewardPayment } from "../../../packages/rewards/contracts.ts";

const sender = `0x${"44".repeat(20)}`,
  other = `0x${"66".repeat(20)}`;
const disposers: (() => void)[] = [];
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  document.body.replaceChildren();
});

async function operator(account: { address?: string; network: string }) {
  const story = createRewardOperatorStoryData("ready"),
    base = await story.operator();
  const payment: RewardPayment = {
    ...base.payments[0],
    sender,
    guardNonce: ((0x5053n << 240n) | 17n).toString(),
  };
  const operations: string[] = [];
  const reads = vi.fn(async () => ({
    ...base,
    offers: [],
    payments: [payment],
  }));
  const connect = vi.fn(async () => ({ ...account }));
  const callContract = vi.fn(async () => ({ status: "cancelled" }));
  const moss: RewardMoss = {
    initialise: async () => {},
    connect,
    status: async () => ({ ...account, status: "connected" }),
    open: async () => {},
    callContract,
  };
  const data = {
    ...story,
    operator: reads,
    async operation<T>(path: string, body: unknown): Promise<T> {
      operations.push(path.split("/").at(-1)!);
      const { action, attemptId } = body as {
        action: "pay";
        attemptId: string;
      };
      return {
        ...payment,
        state: "awaiting_signature",
        everDispatched: true,
        latestAttemptId: attemptId,
        attempts: [
          {
            attemptId,
            action,
            outcome: "opening",
            transactionHash: null,
            createdAt: 1,
          },
        ],
      } as T;
    },
  };
  const host = document.createElement("div");
  document.body.append(host);
  disposers.push(
    render(
      () => (
        <LiveRewardOperator
          csrf="fixture"
          onExit={() => {}}
          data={data}
          sign={(value, action, attemptId, before) =>
            signRewardPayment(
              value,
              action,
              attemptId,
              before,
              async () => moss,
            )
          }
        />
      ),
      host,
    ),
  );
  const button = (name: string) =>
    [...host.querySelectorAll("button")].find(
      (element) => element.textContent?.trim() === name,
    );
  const status = () =>
    [...host.querySelectorAll('[role="status"]')]
      .map((element) => element.textContent)
      .join(" ");
  await vi.waitFor(() =>
    expect(button("Review payment")?.disabled).toBe(false),
  );
  button("Review payment")!.click();
  await vi.waitFor(() => expect(button("Approve in wallet")).toBeDefined());
  expect(host.textContent).not.toContain("account batch");
  return { account, button, callContract, connect, operations, reads, status };
}

test("a wrong account names the From account and keeps the undispatched review open for the right one", async () => {
  const view = await operator({ address: other, network: "testnet" });
  view.button("Approve in wallet")!.click();
  await vi.waitFor(() =>
    expect(view.status()).toContain(`Open account ${sender}`),
  );
  expect(view.status()).not.toContain(other);
  await vi.waitFor(() =>
    expect(view.button("Approve in wallet")?.disabled).toBe(false),
  );
  expect(view.connect.mock.calls).toEqual([[{ address: sender }]]);
  expect(view.callContract).not.toHaveBeenCalled();
  expect(view.operations).toEqual([]);
  expect(view.reads).toHaveBeenCalledTimes(1);

  // The same review pays once the From account connects, then closes as before.
  view.account.address = sender;
  view.button("Approve in wallet")!.click();
  await vi.waitFor(() =>
    expect(view.operations).toEqual(["dispatch", "outcome"]),
  );
  await vi.waitFor(() =>
    expect(view.button("Approve in wallet")).toBeUndefined(),
  );
  expect(view.callContract).toHaveBeenCalledTimes(1);
  expect(view.status()).not.toContain("Open account ");
});

test("a wrong network is not reported as a wrong account and still closes the review", async () => {
  const view = await operator({ address: sender, network: "mainnet" });
  view.button("Approve in wallet")!.click();
  await vi.waitFor(() => expect(view.status()).toContain("network"));
  expect(view.status()).not.toContain("account");
  await vi.waitFor(() =>
    expect(view.button("Approve in wallet")).toBeUndefined(),
  );
  expect(view.connect).toHaveBeenCalledTimes(1);
  expect(view.callContract).not.toHaveBeenCalled();
  expect(view.operations).toEqual([]);
  expect(view.reads).toHaveBeenCalledTimes(1);
});
