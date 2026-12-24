import { test } from "node:test";
import assert from "node:assert/strict";
import {
  dollars,
  dollarInput,
  openRewardWallet,
  signRewardPayment,
  type RewardMoss,
} from "../src/live/reward-wallet.ts";
import type {
  RewardPayment,
  RewardWalletView,
} from "../../../packages/rewards/contracts.ts";

import { PAY_ONCE } from "../../../packages/rewards/pay-once.ts";

const sender = `0x${"11".repeat(20)}`,
  recipient = `0x${"22".repeat(20)}`,
  token = `0x${"33".repeat(20)}`;
test("operator dollar input keeps full precision and rejects ambiguous or rounded amounts", () => {
  assert.equal(dollarInput("1.11", 6), "1110000");
  assert.equal(dollarInput("0.000001", 6), "1");
  for (const value of ["1e3", "1,000.00", "-1", "0.0000001", "01.11", "1."])
    assert.throws(() => dollarInput(value, 6));
});
const payment: RewardPayment = {
  paymentId: "payment_001",
  accountId: "learner_01",
  sender,
  recipient,
  chainId: 6343,
  token,
  decimals: 6,
  amountAtomic: "180000",
  creditIds: ["credit_001"],
  state: "prepared",
  transactionHash: null,
  preparedAt: 1,
  guardNonce: ((0x5053n << 240n) | 17n).toString(),
  everDispatched: false,
  latestAttemptId: null,
  attempts: [],
};
function dispatched(): RewardPayment {
  return {
    ...payment,
    state: "awaiting_signature",
    everDispatched: true,
    latestAttemptId: "attempt_001",
    attempts: [
      {
        attemptId: "attempt_001",
        action: "pay",
        outcome: "opening",
        transactionHash: null,
        createdAt: 1,
      },
    ],
  };
}
test("manual payout dispatch is durable before an explicit MOSS call; only the reviewed recipient and amount are encoded", async () => {
  const events: string[] = [];
  let request: Parameters<RewardMoss["callContract"]>[0] | undefined;
  const moss: RewardMoss = {
    status: async () => {
      events.push("status");
      return { status: "connected", address: sender, network: "testnet" };
    },
    initialise: async (config) => {
      assert.equal(config.network, "testnet");
      events.push("initialise");
    },
    connect: async (...request) => {
      assert.deepEqual(request, [{ address: sender }]);
      events.push("connect");
      return { address: sender, network: "testnet" };
    },
    open: async () => {},
    callContract: async (value) => {
      events.push("call");
      request = value;
      return {
        status: "approved",
        receipt: { chainId: 6343, transactionHash: `0x${"aa".repeat(32)}` },
      };
    },
  };
  const hash = await signRewardPayment(
    payment,
    "pay",
    "attempt_001",
    async () => {
      events.push("persist dispatch");
      return dispatched();
    },
    async () => moss,
  );
  assert.deepEqual(events, [
    "initialise",
    "connect",
    "persist dispatch",
    "status",
    "call",
    "status",
  ]);
  assert.deepEqual(hash, { outcome: "approved", hash: `0x${"aa".repeat(32)}` });
  const word = (value: bigint | string) =>
    BigInt(value).toString(16).padStart(64, "0");
  const manual = {
    silent: false,
    silentUIApproveFallback: false,
    sponsor: false,
  };
  // The wallet refuses a call to the sender's own account. Neither call has that target.
  assert.deepEqual(request, [
    {
      address: token,
      data: `0x095ea7b3${word(PAY_ONCE.address)}${word(180000n)}`,
      ...manual,
    },
    {
      address: PAY_ONCE.address,
      data: `0x76bbf425${word(payment.guardNonce)}${word(token)}${word(recipient)}${word(180000n)}`,
      ...manual,
    },
  ]);
});
test("wrong accounts cannot dispatch; Send opens the same testnet wallet without spending permissions", async () => {
  let dispatchCount = 0,
    opened = 0;
  const connects: unknown[][] = [];
  const moss: RewardMoss = {
    status: async () => ({
      status: "connected",
      address: sender,
      network: "testnet",
    }),
    initialise: async () => {},
    connect: async (...request) => {
      connects.push(request);
      return { address: recipient, network: "testnet" };
    },
    open: async () => {
      opened++;
    },
    callContract: async () => {
      throw Error("unexpected transfer");
    },
  };
  await assert.rejects(
    signRewardPayment(
      payment,
      "pay",
      "attempt_001",
      async () => {
        dispatchCount++;
        return dispatched();
      },
      async () => moss,
    ),
    new RegExp(`Open account ${sender}`),
  );
  assert.equal(dispatchCount, 0);
  const view: RewardWalletView = {
    schema: "pirate.learner-wallet/1",
    address: recipient,
    chainId: 6343,
    token,
    decimals: 6,
    balanceAtomic: "180000",
    operator: false,
    practiceOnly: true,
    drawings: [],
  };
  await openRewardWallet(view, async () => moss);
  assert.equal(opened, 1);
  // Each names its own account, so the wallet can offer to switch to it.
  assert.deepEqual(connects, [[{ address: sender }], [{ address: recipient }]]);
});
test("dollar amounts preserve sub-cent entitlements and never pass atomic values through floating point", () => {
  assert.equal(dollars("180000", 6), "$0.18");
  assert.equal(dollars("1", 6), "$0.000001");
  assert.equal(dollars("9007199254740993", 6), "$9,007,199,254.740993");
  assert.throws(() => dollars("1e6", 6));
});

test("a refusal that names a transaction is unknown", async () => {
  const hash = `0x${"ab".repeat(32)}`;
  const moss: RewardMoss = {
    status: async () => ({ status: "connected", address: sender, network: "testnet" }),
    initialise: async () => {},
    connect: async () => ({ address: sender, network: "testnet" }),
    open: async () => {},
    callContract: async () => ({
      status: "cancelled",
      receipt: { chainId: 6343, transactionHash: hash },
    }),
  };
  assert.deepEqual(
    await signRewardPayment(payment, "pay", "attempt_001", async () => dispatched(), async () => moss),
    { outcome: "unknown", hash },
  );
});

test("wallet outcomes remain distinct and never imply terminal cancellation; cancellation signs only the payment ID", async () => {
  for (const status of ["cancelled", "error", "approved", "unknown", "throw"]) {
    const moss: RewardMoss = {
      status: async () => ({
        status: "connected",
        address: sender,
        network: "testnet",
      }),
      initialise: async () => {},
      connect: async () => ({ address: sender, network: "testnet" }),
      open: async () => {},
      callContract: async () => {
        if (status === "throw") throw Error("connection lost");
        return { status };
      },
    };
    assert.deepEqual(
      await signRewardPayment(
        payment,
        "pay",
        "attempt_001",
        async () => dispatched(),
        async () => moss,
      ),
      {
        outcome:
          status === "cancelled" || status === "error" ? status : "unknown",
      },
    );
  }
  let calls = 0;
  const moss: RewardMoss = {
    status: async () => ({
      status: "connected",
      address: sender,
      network: "testnet",
    }),
    initialise: async () => {},
    connect: async (...request) => {
      assert.deepEqual(request, [{ address: sender }]);
      return { address: sender, network: "testnet" };
    },
    open: async () => {},
    callContract: async (request) => {
      calls++;
      assert.deepEqual(request, {
        address: PAY_ONCE.address,
        data: `0xc4d252f5${BigInt(payment.guardNonce).toString(16).padStart(64, "0")}`,
        silent: false,
        silentUIApproveFallback: false,
        sponsor: false,
      });
      return { status: "cancelled" };
    },
  };
  await signRewardPayment(
    payment,
    "cancel",
    "attempt_001",
    async () => ({
      ...dispatched(),
      attempts: [{ ...dispatched().attempts[0], action: "cancel" }],
    }),
    async () => moss,
  );
  assert.equal(calls, 1);
  await assert.rejects(
    signRewardPayment(
      payment,
      "pay",
      "attempt_001",
      async () => ({
        ...dispatched(),
        guardNonce: (BigInt(payment.guardNonce) + 1n).toString(),
      }),
      async () => moss,
    ),
    /payment changed/,
  );
  assert.equal(calls, 1);
});

test("verified testnet MOSS receipts retain hash candidates when chainId is omitted or only an array is returned", async () => {
  const hash = `0x${"ab".repeat(32)}`;
  for (const result of [
    { status: "approved", receipt: { transactionHash: hash } },
    { status: "approved", receipts: [{ hash, chainId: "0x18c7" }] },
  ]) {
    const moss: RewardMoss = {
      status: async () => ({
        status: "connected",
        address: sender,
        network: "testnet",
      }),
      initialise: async () => {},
      connect: async () => ({ address: sender, network: "testnet" }),
      open: async () => {},
      callContract: async () => result,
    };
    assert.deepEqual(
      await signRewardPayment(
        payment,
        "pay",
        "attempt_001",
        async () => dispatched(),
        async () => moss,
      ),
      { outcome: "approved", hash },
    );
    assert.equal(payment.state, "prepared");
    assert.equal(payment.transactionHash, null);
  }
});
test("missing receipt chain metadata never bypasses the connected network check", async () => {
  let persisted = 0,
    calls = 0;
  const moss: RewardMoss = {
    status: async () => ({
      status: "connected",
      address: sender,
      network: "testnet",
    }),
    initialise: async () => {},
    connect: async () => ({ address: sender, network: "mainnet" }),
    open: async () => {},
    callContract: async () => {
      calls++;
      return { status: "approved", receipt: { hash: `0x${"ab".repeat(32)}` } };
    },
  };
  await assert.rejects(
    signRewardPayment(
      payment,
      "pay",
      "attempt_001",
      async () => {
        persisted++;
        return dispatched();
      },
      async () => moss,
    ),
    /Switch your wallet to the MegaETH test network/,
  );
  assert.equal(persisted, 0);
  assert.equal(calls, 0);
});

test("a provider-quoted native gas cap is forwarded exactly and invalid caps never dispatch", async () => {
  let calls = 0,
    persisted = 0;
  const moss: RewardMoss = {
    status: async () => ({
      status: "connected",
      address: sender,
      network: "testnet",
    }),
    initialise: async () => {},
    connect: async () => ({ address: sender, network: "testnet" }),
    open: async () => {},
    callContract: async (request) => {
      calls++;
      const requests = [request].flat();
      assert.equal(requests.length, 2);
      for (const one of requests) {
        assert.equal(one.maxGasAllowance, 500000000000n);
        assert.equal(one.silent, false);
        assert.equal(one.sponsor, false);
      }
      return { status: "cancelled" };
    },
  };
  const before = async () => {
    persisted++;
    return dispatched();
  };
  await signRewardPayment(
    payment,
    "pay",
    "attempt_001",
    before,
    async () => moss,
    { maxGasAllowanceWei: "500000000000" },
  );
  for (const maxGasAllowanceWei of ["0", "-1", "1e6", (2n ** 256n).toString()])
    await assert.rejects(
      signRewardPayment(
        payment,
        "pay",
        "attempt_001",
        before,
        async () => moss,
        { maxGasAllowanceWei },
      ),
      /fee allowance/,
    );
  assert.equal(calls, 1);
  assert.equal(persisted, 1);
});

test("a payment prepared for the old account call is refused before the wallet opens or an attempt is recorded", async () => {
  const old = {
    ...payment,
    guardNonce: (((0x5052n << 176n) | 17n) << 64n).toString(),
  };
  const untouched = async (): Promise<never> => {
    throw Error("must not be reached");
  };
  for (const action of ["pay", "cancel"] as const)
    await assert.rejects(
      signRewardPayment(old, action, "attempt_001", untouched, untouched),
      /prepared before the wallet changed/,
    );
});

test("an account that changed while the wallet was open is never reported as an approved payment, and its hash is kept", async () => {
  const hash = `0x${"aa".repeat(32)}`;
  for (const change of [{ address: recipient }, { network: "mainnet" }, null]) {
    let called = false;
    const connected = { status: "connected", network: "testnet", address: sender } as const;
    const moss: RewardMoss = {
      initialise: async () => {},
      connect: async () => connected,
      status: async () => {
        if (!called) return connected;
        if (!change) throw Error("Wallet unavailable");
        return { ...connected, ...change };
      },
      open: async () => {},
      callContract: async () => {
        called = true;
        return { status: "approved", receipt: { chainId: 6343, transactionHash: hash } };
      },
    };
    assert.deepEqual(
      await signRewardPayment(
        payment, "pay", "attempt_001", async () => dispatched(), async () => moss,
      ),
      { outcome: "unknown", hash },
    );
  }
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
test("a payment holds the wallet alone: other wallet uses are refused until it ends, and it is refused while they are open", async () => {
  const gate = deferred(),
    calling = deferred(),
    opening = deferred();
  const connected = { status: "connected", network: "testnet", address: sender } as const;
  let connects = 0,
    dispatches = 0;
  const moss: RewardMoss = {
    initialise: async () => {},
    connect: async () => {
      connects++;
      return connected;
    },
    status: async () => connected,
    open: async () => {},
    callContract: async () => {
      calling.resolve();
      await gate.promise;
      return { status: "cancelled" };
    },
  };
  const view = {
    schema: "pirate.learner-wallet/1", address: sender, chainId: 6343, token,
    decimals: 6, balanceAtomic: "0", operator: true, practiceOnly: true, drawings: [],
  } as RewardWalletView;
  const pay = () =>
    signRewardPayment(
      payment, "pay", "attempt_001",
      async () => {
        dispatches++;
        return dispatched();
      },
      async () => moss,
    );
  const open = () => openRewardWallet(view, async () => moss);
  const paying = pay();
  await calling.promise;
  await assert.rejects(open(), /Reload this page to use your wallet again/);
  await assert.rejects(pay(), /Reload this page to use your wallet again/);
  assert.deepEqual([connects, dispatches], [1, 1]);
  gate.resolve();
  assert.equal((await paying).outcome, "cancelled");

  const shut = deferred();
  const other = { ...moss, open: async () => {
    opening.resolve();
    await shut.promise;
  } };
  const visiting = openRewardWallet(view, async () => other);
  await opening.promise;
  await assert.rejects(pay(), /Reload this page to use your wallet again/);
  assert.equal(dispatches, 1);
  shut.resolve();
  await visiting;
  assert.equal((await pay()).outcome, "cancelled");
});

for (const action of ["pay", "cancel"] as const) {
  test(`${action} stops if the wallet changes during dispatch`, async () => {
    const connected = { status: "connected", network: "testnet", address: sender } as const;
    for (const after of [
      { ...connected, address: recipient },
      { ...connected, network: "mainnet" },
      { ...connected, address: undefined },
      { ...connected, status: "disconnected" as const },
      { ...connected, status: "cancelled" as const },
      null,
    ]) {
      let calls = 0;
      let persisted = false;
      let checks = 0;
      const moss: RewardMoss = {
        initialise: async () => {},
        connect: async () => connected,
        status: async () => {
          checks++;
          if (!persisted) return connected;
          if (!after) throw Error("Wallet unavailable");
          return after;
        },
        open: async () => {},
        callContract: async () => {
          calls++;
        },
      };
      const result = await signRewardPayment(
        payment,
        action,
        "attempt_001",
        async () => {
          persisted = true;
          const next = dispatched();
          next.attempts[0].action = action;
          return next;
        },
        async () => moss,
      );
      assert.equal(checks, 1);
      assert.equal(persisted, true);
      assert.equal(calls, 0);
      assert.deepEqual(result, { outcome: "error" });
    }
  });
}
