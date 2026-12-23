// Ways the wallet can mislead the owner before a signature:
// 1. MOSS remembers another account for this site and returns it without asking.
// 2. No account, another network and another account all read as one message.
// 3. Signing fails and MOSS signs out, and that reads as another account.
// 4. An account that changed while signing is accepted.
// The SDK is a stand-in here. It follows the public MOSS page of 23 December 2026.
import assert from "node:assert/strict";
import test from "node:test";
import { hashJson } from "../packages/community/common.ts";
import { createWeb2Wallet } from "../apps/community-wizard/src/web2-wallet.ts";

const owner = ("0x" + "a1".repeat(20)) as `0x${string}`, other = ("0x" + "b2".repeat(20)) as `0x${string}`;
const data = { domain: {}, types: {}, primaryType: "Test", message: { text: "synthetic" } };
const request = { expectedController: owner, requestDigest: hashJson(data) as `0x${string}`, data } as unknown as
  Parameters<ReturnType<typeof createWeb2Wallet>["signTypedData"]>[0];

function moss(options: {
  remembered?: `0x${string}`; chosen?: `0x${string}` | "closed"; network?: string;
  result?: { status: "success" | "cancelled" | "error"; signature?: string }; afterwards?: `0x${string}` | null;
}) {
  const state = { address: options.remembered as string | undefined, asked: 0, signed: 0 };
  const wallet = createWeb2Wallet(async () => ({
    async initialise() {},
    async connect(wanted?: { address: `0x${string}` }) {
      // A remembered account comes back at once, unless another one was asked for.
      if (wanted && wanted.address !== state.address) {
        state.asked++;
        if (options.chosen === "closed") return { status: "cancelled" };
        state.address = options.chosen;
      }
      return { status: state.address ? "connected" : "disconnected", address: state.address, network: options.network ?? "testnet" };
    },
    async signData() {
      state.signed++;
      if (options.afterwards !== undefined) state.address = options.afterwards ?? undefined;
      return options.result ?? { status: "success" as const, signature: "0x1234" };
    },
  }));
  return { state, sign: () => wallet.signTypedData(request) };
}
const failed = (code: string) => ({ status: "error", code });

test("the owner is asked when MOSS remembers another account for this site", async () => {
  const f = moss({ remembered: other, chosen: owner });
  assert.deepEqual(await f.sign(), { status: "success", signature: "0x1234" });
  assert.deepEqual([f.state.asked, f.state.signed], [1, 1]);
});

test("the right account is not asked for again", async () => {
  const f = moss({ remembered: owner });
  assert.equal((await f.sign()).status, "success");
  assert.equal(f.state.asked, 0);
});

test("no account, another network and another account are told apart, and none of them signs", async () => {
  for (const [options, code] of [
    [{ remembered: other, chosen: other }, "web2_wallet_account_changed"],
    [{ remembered: other }, "web2_wallet_address_missing"],
    [{ remembered: other, chosen: "closed" }, "web2_wallet_connection_cancelled"],
    [{ remembered: owner, network: "mainnet" }, "web2_wallet_network_changed"],
  ] as const) {
    const f = moss(options);
    assert.deepEqual(await f.sign(), failed(code));
    assert.equal(f.state.signed, 0, code);
  }
});

test("a failed signature is reported as that, also when MOSS signed out", async () => {
  for (const afterwards of [null, other]) {
    assert.deepEqual(await moss({ remembered: owner, afterwards, result: { status: "error" } }).sign(),
      failed("web2_wallet_signing_unavailable"));
    assert.deepEqual(await moss({ remembered: owner, afterwards, result: { status: "cancelled" } }).sign(), { status: "cancelled" });
  }
});

test("a signature is refused when the account changed meanwhile", async () => {
  assert.deepEqual(await moss({ remembered: owner, afterwards: other }).sign(), failed("web2_wallet_account_changed"));
});
