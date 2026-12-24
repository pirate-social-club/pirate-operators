import type { PublicClient } from "viem";

/** How long a request watches another one that is proving the same block. A
 * visitor may leave in the middle, so nobody waits for that one alone. */
const PATIENCE_MS = 1_500;
const POLL_MS = 20;
/** Blocks remembered, over every kind of proof. The safe block stands still for
 * minutes, and a node behind the others may still name the one before. */
const BLOCKS = 6;

type Read = (args: Record<string, unknown>) => Promise<unknown>;
/** The answers a chain gives at an explicit block. Everything else, the chain
 * id and the safe block above all, is asked every time. */
const AT_A_BLOCK = ["getCode", "getBlock", "readContract", "call"] as const;

const abis = new WeakMap<object, number>();
let nextAbi = 0;
const nameOf = (method: string, args: Record<string, unknown>) =>
  JSON.stringify([method, args], (key, value: unknown) => {
    if (typeof value === "bigint") return `${value}n`;
    if (key !== "abi" || !value || typeof value !== "object") return value;
    if (!abis.has(value)) abis.set(value, nextAbi++);
    return abis.get(value);
  });

/** What the chain answered at one exact safe block, in this process only. One
 * instance is shared by the requests that show something (`showsOnly`). The
 * question before a post (`asksBeforePost`) has one of its own, which ends with
 * that request: its later looks may stand on its first, and on nothing else.
 *
 * The caller's whole proof runs every time, with its clock and all its checks.
 * It asks for the chain id and the safe block, and if that block has the very
 * hash an earlier proof ended well with, the questions about it are answered
 * from memory: the same hash is the same state. Another hash asks them all.
 * Nothing is kept of a proof that failed, and one that fails on what was kept
 * ends it, so that a node's wrong answer cannot outlive its own request. */
export class SameBlockReads {
  private readonly blocks = new Map<string, ReadonlyMap<string, unknown>>();
  /** Since when a request has been proving something at a block. */
  private readonly proving = new Map<string, number>();
  private readonly wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

  /** `about` names the proof and the chain, so that two never mix. */
  async prove<T>(about: string, client: PublicClient, work: (client: PublicClient) => Promise<T>): Promise<T> {
    let block: { key: string; number: bigint; since?: number } | undefined,
      fresh = new Map<string, unknown>(),
      reused = false;
    const leave = () => {
      if (block?.since !== undefined && this.proving.get(block.key) === block.since)
        this.proving.delete(block.key);
    };
    const enter = async (found: { hash?: unknown; number?: unknown }) => {
      leave();
      block = undefined;
      fresh = new Map();
      if (typeof found.hash !== "string" || typeof found.number !== "bigint") return;
      const key = `${about}:${found.number}:${found.hash}`,
        began = performance.now();
      // No request may wait on a promise of another one, so it watches this memory.
      while (!this.blocks.has(key) && this.proving.has(key) &&
          performance.now() - this.proving.get(key)! < PATIENCE_MS && performance.now() - began < PATIENCE_MS)
        await this.wait(POLL_MS);
      block = { key, number: found.number };
      console.log("DIAG enter", about.slice(0,12), String(found.number), this.blocks.has(key));
      if (this.blocks.has(key)) return;
      block.since = performance.now();
      this.proving.set(key, block.since);
    };
    const answer = async (name: string, ask: () => Promise<unknown>) => {
      const at = block,
        into = fresh,
        kept = at && this.blocks.get(at.key);
      if (kept?.has(name)) {
        reused = true;
        // Several requests share it, and none may change it for another.
        return structuredClone(kept.get(name));
      }
      const value = await ask();
      if (at && value !== undefined) into.set(name, structuredClone(value));
      return value;
    };
    const reads = Object.fromEntries(AT_A_BLOCK.map((method) => {
      const read = client[method] as unknown as Read;
      return [method, { enumerable: true, value: async (args: Record<string, unknown> = {}) => {
        if (method === "getBlock" && args.blockTag === "safe") {
          const found = await read(args);
          await enter(found as { hash?: unknown; number?: unknown });
          return found;
        }
        const { blockNumber } = args;
        return block && typeof blockNumber === "bigint" && blockNumber <= block.number
          ? answer(nameOf(method, args), () => read(args))
          : read(args);
      } }];
    }));
    const receipt = client.getTransactionReceipt as unknown as Read;
    try {
      const result = await work(Object.create(client, {
        ...reads,
        // Without a block of its own. The reader proves which one it is in.
        getTransactionReceipt: { enumerable: true, value: (args: Record<string, unknown>) =>
          answer(nameOf("getTransactionReceipt", args), () => receipt(args)) },
      }) as PublicClient);
      if (block && fresh.size) this.keep(block.key, fresh);
      console.log("DIAG end", String(block?.number), fresh.size, [...fresh.keys()].map((k)=>k.slice(0,90)).join(" ; "));
      return result;
    } catch (error) {
      if (reused && block) this.blocks.delete(block.key);
      throw error;
    } finally {
      leave();
    }
  }

  private keep(key: string, fresh: ReadonlyMap<string, unknown>) {
    const values = new Map([...(this.blocks.get(key) ?? []), ...fresh]);
    this.blocks.delete(key);
    this.blocks.set(key, values);
    for (const oldest of this.blocks.keys()) {
      if (this.blocks.size <= BLOCKS) break;
      this.blocks.delete(oldest);
    }
  }
}
