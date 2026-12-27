import type { Page } from "@playwright/test";
import { communityId } from "../community-fixture.ts";

// Exercise the shipped app with an isolated order and a direct wallet double.
const invite = "1".repeat(64), handle = "7".repeat(64);
const payer = "0x" + "2".repeat(40), owner = "0x" + "3".repeat(40);
const token = "0xdbf3ea6f5bee45c02255b2c26a16f300502f68da";
const postage = "0x45a1502382541cd610cc9068e88727426b696293";
const approval = "0x" + "5".repeat(64), purchase = "0x" + "6".repeat(64);
const per = 28965150720n, total = per * 2n ** 21n;
const amount = total.toString().slice(0,-16) + "." + total.toString().slice(-16) + " xBZZ";
const word = (value: bigint) => value.toString(16).padStart(64,"0");
const order = "0x" + "4".repeat(64);
const review = {
  community: communityId, payer, owner, order, token, perChunk: String(per), total: String(total),
  depth: 21, bucketDepth: 16, immutable: true,
  approval: "0x095ea7b3" + word(BigInt(postage)) + word(total),
  purchase: "0x5239af71" + word(BigInt(owner)) + word(per) + word(21n) + word(16n) + order.slice(2) + word(1n),
};
const walletSignature = "0x" + "ab".repeat(65);
async function wallet(page: Page, buy = () => Promise.resolve(purchase)) {
  const calls: {method: string; params?: Record<string, string>[]}[] = [];
  let approved = false, allowed = false;
  // Transactions stay unmined while this is false.
  const chain = { mined: true, account: payer };
  await page.exposeFunction("simulateWallet", (req: typeof calls[number]) => {
    calls.push(req);
    allowed ||= approved && chain.mined;
    const tx = req.params?.[0];
    switch (req.method) {
      case "eth_requestAccounts": case "eth_accounts": return [chain.account];
      case "eth_chainId": return "0x64";
      case "personal_sign": return walletSignature;
      case "eth_getCode": return "0x";
      case "eth_getTransactionCount": return "0x1";
      case "eth_call": return tx?.data?.startsWith("0xc81e25ab") ? "0x" + word(0n).repeat(6) : "0x" + word(allowed || tx?.data?.startsWith("0x70a08231") ? total : 0n);
      case "eth_estimateGas": return "0xc350";
      case "eth_gasPrice": return "0x77359400";
      case "eth_getBalance": return "0x1000000000000000";
      case "eth_getTransactionReceipt": {
        const hash: unknown = req.params?.[0];
        if (hash === approval ? !allowed : !chain.mined || hash !== purchase) return null;
        return { status: "0x1", transactionHash: hash, from: payer, to: hash === approval ? token : postage };
      }
      case "eth_sendTransaction":
        if (approved) return buy();
        approved = true;
        return approval;
      default: throw new Error("Unexpected wallet request");
    }
  });
  await page.addInitScript(() => {
    Object.defineProperty(window, "ethereum", { value: {
      request: (window as unknown as {simulateWallet: unknown}).simulateWallet,
      on() {}, removeListener() {},
    }});
  });
  return { calls, chain, sends: () => calls.filter(c => c.method === "eth_sendTransaction").map(c => c.params?.[0]) };
}

export { wallet, walletSignature, invite, handle, payer, owner, order, review, purchase, approval, token, postage, amount };
