import {
  createPublicClient,
  decodeEventLog,
  erc20Abi,
  http,
  TransactionReceiptNotFoundError,
  type Hex,
} from "viem";
import { insist } from "../community/common.ts";
import { readBatchingFetch } from "../community/chain.ts";
import type {
  ConfirmedTransfer,
  RewardChain,
  RewardsProfile,
} from "./contracts.ts";
import { rewardAddress, rewardAmount } from "./validation.ts";
import { payOnceAbi, readPaymentGuard } from "./guard-chain.ts";
import { PAY_ONCE } from "./pay-once.ts";

const clientFor = (p: RewardsProfile) =>
  createPublicClient({
    transport: http(p.rpcUrl, {
      retryCount: 0,
      timeout: 10000,
      // workerd rejects "error". viem refuses the unfollowed 3xx as not ok.
      fetchOptions: { credentials: "omit", redirect: "manual" },
    }),
  });
const batchClientFor = (p: RewardsProfile) =>
  createPublicClient({
    transport: http(p.rpcUrl, {
      retryCount: 0,
      timeout: 10000,
      fetchFn: readBatchingFetch(fetch),
      fetchOptions: { credentials: "omit", redirect: "manual" },
    }),
  });
async function checkedClient(p: RewardsProfile) {
  const client = clientFor(p);
  insist((await client.getChainId()) === 6343, "wrong_reward_chain", 503);
  const decimals = await client.readContract({
    address: rewardAddress(p.token) as Hex,
    abi: erc20Abi,
    functionName: "decimals",
  });
  insist(decimals === p.decimals, "reward_token_decimals_changed", 503);
  return client;
}
/** Read-only RPCs. No signer, private key, allowance or transaction-broadcast method exists here. */
export function rewardChain(): RewardChain {
  async function transfers(p: RewardsProfile, hash: string) {
    const client = await checkedClient(p);
    const receipt = await client
      .getTransactionReceipt({ hash: hash as Hex })
      .catch((error) => {
        if (error instanceof TransactionReceiptNotFoundError) return null;
        throw error;
      });
    if (receipt === null) return null;
    insist(
      receipt.transactionHash.toLowerCase() === hash &&
        receipt.status === "success",
      "reward_transaction_failed_or_changed",
      409,
    );
    const [safe, canonical] = await Promise.all([
      client.getBlock({ blockTag: "safe" }),
      client.getBlock({ blockNumber: receipt.blockNumber }),
    ]);
    if (safe.number < receipt.blockNumber) return null;
    insist(
      canonical.hash === receipt.blockHash,
      "reward_transaction_reorged",
      409,
    );
    const result: ConfirmedTransfer[] = [];
    const paid = receipt.logs.flatMap((log) => {
      if (log.address.toLowerCase() !== PAY_ONCE.address) return [];
      try {
        const event = decodeEventLog({ abi: payOnceAbi, data: log.data, topics: log.topics });
        return event.eventName === "Paid" ? [event.args] : [];
      } catch {
        return [];
      }
    });
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== p.token) continue;
      let event;
      try {
        event = decodeEventLog({
          abi: erc20Abi,
          eventName: "Transfer",
          data: log.data,
          topics: log.topics,
        });
      } catch {
        continue;
      }
      // viem picks the event by its topic and ignores eventName here, so the
      // token's Approval decodes too.
      if (event.eventName !== "Transfer") continue;
      insist(log.logIndex !== null, "reward_transfer_index_missing", 503);
      result.push({
        chainId: 6343,
        transactionHash: hash,
        blockHash: receipt.blockHash,
        blockNumber: receipt.blockNumber.toString(),
        logIndex: log.logIndex,
        sender: event.args.from.toLowerCase(),
        recipient: event.args.to.toLowerCase(),
        token: p.token,
        amountAtomic: event.args.value.toString(),
        // Any transfer that could be the paid one counts: calling an expense a
        // payment costs a person a look, the other way round pays twice.
        ...(paid.some((payment) => payment.payer.toLowerCase() === event.args.from.toLowerCase() &&
          payment.recipient.toLowerCase() === event.args.to.toLowerCase() &&
          payment.token.toLowerCase() === p.token && payment.amount === event.args.value) ? { payOnce: true as const } : {}),
      });
    }
    const after = await client.getBlock({ blockNumber: receipt.blockNumber });
    insist(after.hash === canonical.hash, "reward_transaction_reorged", 409);
    return result;
  }
  return {
    async guard(p, nonce, minimumBlock, terms) {
      return readPaymentGuard(
        await checkedClient(p),
        p,
        nonce,
        minimumBlock,
        terms,
        transfers,
      );
    },
    async confirmedPosition(p) {
      const client = await checkedClient(p);
      return (await client.getBlock({ blockTag: "safe" })).number.toString();
    },
    async outgoing(p, fromBlock, toBlock) {
      const from = rewardAmount(fromBlock),
        to = rewardAmount(toBlock);
      insist(to >= from && to - from <= 9999n, "reward_audit_range_invalid");
      const client = await checkedClient(p),
        safe = await client.getBlock({ blockTag: "safe" });
      insist(to <= safe.number, "reward_audit_not_confirmed", 409);
      const logs = await client.getContractEvents({
        address: p.token as Hex,
        abi: erc20Abi,
        eventName: "Transfer",
        args: { from: p.payoutWallet as Hex },
        fromBlock: from,
        toBlock: to,
        strict: true,
      });
      // Anyone can emit an empty transfer from this wallet, and one to itself
      // moves nothing. Neither is money going out, nor counts to the limit.
      const hashes = [
        ...new Set(
          logs
            .filter(
              (l) =>
                !l.removed &&
                l.args.value > 0n &&
                l.args.to.toLowerCase() !== p.payoutWallet,
            )
            .map((l) => l.transactionHash),
        ),
      ];
      insist(hashes.length <= 50, "reward_audit_transaction_limit", 409);
      const events: ConfirmedTransfer[] = [];
      for (const hash of hashes) {
        const rows = await transfers(p, hash);
        insist(rows !== null, "reward_audit_not_confirmed", 409);
        events.push(
          ...rows.filter(
            (r) =>
              r.sender === p.payoutWallet &&
              r.recipient !== p.payoutWallet &&
              rewardAmount(r.amountAtomic) > 0n &&
              rewardAmount(r.blockNumber) >= from &&
              rewardAmount(r.blockNumber) <= to,
          ),
        );
      }
      return events;
    },
    async balanceAt(p, owner, block) {
      const client = await checkedClient(p);
      const blockNumber = rewardAmount(block);
      const safe = await client.getBlock({ blockTag: "safe" });
      insist(blockNumber <= safe.number, "reward_balance_unsafe", 503);
      const before = await client.getBlock({ blockNumber });
      const value = await client.readContract({
        address: p.token as Hex, abi: erc20Abi, functionName: "balanceOf",
        args: [rewardAddress(owner) as Hex], blockNumber,
      });
      const after = await client.getBlock({ blockNumber });
      insist(before.number === blockNumber && after.number === blockNumber &&
        before.hash === after.hash, "reward_balance_changed", 503);
      return String(value);
    },
    async balance(p, owner) {
      if (
        /^0x[0-9a-fA-F]{40}$/.test(p.token) &&
        /^0x[0-9a-fA-F]{40}$/.test(owner)
      ) {
        const client = batchClientFor(p);
        const token = rewardAddress(p.token) as Hex;
        const [chainId, decimals, value] = await Promise.all([
          client.getChainId(),
          client.readContract({
            address: token,
            abi: erc20Abi,
            functionName: "decimals",
          }),
          client.readContract({
            address: token,
            abi: erc20Abi,
            functionName: "balanceOf",
            args: [rewardAddress(owner) as Hex],
          }),
        ]);
        insist(chainId === 6343, "wrong_reward_chain", 503);
        insist(decimals === p.decimals, "reward_token_decimals_changed", 503);
        return value.toString();
      }
      const client = await checkedClient(p);
      const value = await client.readContract({
        address: rewardAddress(p.token) as Hex,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [rewardAddress(owner) as Hex],
      });
      return value.toString();
    },
    async position(p) {
      const client = await checkedClient(p);
      return (await client.getBlockNumber({ cacheTime: 0 })).toString();
    },
    async transfer(p, hash, expected) {
      const events = await transfers(p, hash);
      if (events === null) return null;
      const matches = events.filter(
        (e) =>
          e.sender === expected.sender &&
          e.recipient === expected.recipient &&
          e.amountAtomic === expected.amountAtomic &&
          (expected.logIndex === undefined || e.logIndex === expected.logIndex),
      );
      insist(matches.length === 1, "reward_payment_transfer_not_unique", 409);
      return matches[0];
    },
    async incoming(p, hash, index) {
      insist(
        Number.isSafeInteger(index) && index >= 0,
        "invalid_reward_log_index",
      );
      const events = await transfers(p, hash);
      insist(events !== null, "reward_funding_not_confirmed", 409);
      const event = events.find((e) => e.logIndex === index);
      insist(event, "reward_funding_transfer_missing", 409);
      rewardAmount(event.amountAtomic);
      return event;
    },
  };
}
