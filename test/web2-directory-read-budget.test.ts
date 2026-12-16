import test from "node:test";
import assert from "node:assert/strict";
import { createPublicClient, custom, keccak256, type Hex, type PublicClient } from "viem";
import { web2DirectoryFixture, h } from "./fixtures/web2-directory.ts";
import { readWeb2Community } from "../packages/community/web2-directory-reader.ts";
import { memoryWeb2HistoryCheckpoints } from "../packages/community/web2-directory-checkpoint.ts";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

function wrapClient(
  base: PublicClient,
  intercept?: (method: string, params: readonly unknown[], forward: () => Promise<unknown>) => Promise<unknown>,
) {
  const calls: { method: string; params: readonly unknown[] }[] = [];
  let inFlight = 0;
  const client = createPublicClient({
    transport: custom({
      async request({ method, params }) {
        const list = Array.isArray(params) ? params : [];
        calls.push({ method, params: list });
        inFlight++;
        const forward = () => base.request({ method, params } as Parameters<PublicClient["request"]>[0]);
        try { return intercept ? await intercept(method, list, forward) : await forward(); }
        finally { inFlight--; }
      },
    }),
  });
  return {
    client,
    calls,
    inFlight: () => inFlight,
    count: (method: string, predicate?: (params: readonly unknown[]) => boolean) =>
      calls.filter((c) => c.method === method && (!predicate || predicate(c.params))).length,
  };
}

function shiftSameBlockTx(txHash: Hex, method: string, result: unknown): unknown {
  if (method === "eth_getLogs" && Array.isArray(result)) {
    return result.map((entry: Record<string, unknown>) =>
      entry.transactionHash === txHash ? { ...entry, logIndex: `0x${(Number(entry.logIndex) + 4).toString(16)}` } : entry,
    );
  }
  if (method === "eth_getTransactionReceipt" && result && typeof result === "object") {
    const receipt = result as Record<string, unknown>;
    if (receipt.transactionHash === txHash && Array.isArray(receipt.logs)) {
      return {
        ...receipt,
        logs: receipt.logs.map((entry: Record<string, unknown>) => ({ ...entry, logIndex: `0x${(Number(entry.logIndex) + 4).toString(16)}` })),
      };
    }
  }
  return result;
}

test("opening read overlaps getChainId with getBlock(safe) and preserves wrong_application_chain over safe failure", async () => {
  const f = await web2DirectoryFixture(1);
  const chainGate = deferred(), chainEntered = deferred();
  let chainReleased = false, safeOverlappedChain = false, pinnedEarly = false;

  const spy = wrapClient(f.client, async (method, params, forward) => {
    if (method === "eth_chainId") {
      chainEntered.resolve();
      await chainGate.promise;
      return forward();
    }
    if (method === "eth_getBlockByNumber" && params[0] === "safe") {
      if (!chainReleased) safeOverlappedChain = true;
      return forward();
    }
    if (!chainReleased && (method === "eth_call" || method === "eth_getLogs" || method === "eth_getCode")) {
      pinnedEarly = true;
    }
    return forward();
  });

  const readPromise = readWeb2Community(spy.client, f.profile, f.policy, f.transport);
  try {
    await chainEntered.promise;
    await nextTurn();
    await nextTurn();
  } finally {
    chainReleased = true;
    chainGate.resolve();
  }
  await readPromise;
  assert.equal(safeOverlappedChain, true, "getBlock(safe) must overlap getChainId");
  assert.equal(pinnedEarly, false, "pinned state and history must wait for chainId and safe head");

  const wrong = await web2DirectoryFixture(1, "chain");
  let safeSettled = false;
  const wrongSpy = wrapClient(wrong.client, async (method, params, forward) => {
    if (method === "eth_getBlockByNumber" && params[0] === "safe") {
      await nextTurn();
      safeSettled = true;
      throw new Error("simulated safe head failure");
    }
    return forward();
  });
  await assert.rejects(
    readWeb2Community(wrongSpy.client, wrong.profile, wrong.policy, wrong.transport),
    /wrong_application_chain/,
    "wrong_application_chain must win even if overlapping getBlock(safe) fails",
  );
  assert.equal(safeSettled, true, "overlapping getBlock(safe) must drain before rejecting");
  assert.equal(wrongSpy.inFlight(), 0);
});

test("cold read overlaps first eth_getLogs page with pinned contract reads after validating safe head", async () => {
  const f = await web2DirectoryFixture(2);
  const contractGate = deferred(), contractEntered = deferred();
  const safeHex = `0x${f.state.safe.toString(16)}`;
  let safeResolved = false, safeBeforeOverlap = false, contractReleased = false;
  let logsOverlapped = false, finalEarly = false, receiptsDone = 0;

  const spy = wrapClient(f.client, async (method, params, forward) => {
    if (method === "eth_getBlockByNumber" && params[0] === "safe") {
      const result = await forward(); safeResolved = true; return result;
    }
    if (method === "eth_getBlockByNumber" && params[0] === safeHex) {
      if (receiptsDone < 2) finalEarly = true;
      return forward();
    }
    if (method === "eth_call") {
      if (safeResolved) safeBeforeOverlap = true;
      contractEntered.resolve();
      await contractGate.promise;
      return forward();
    }
    if (method === "eth_getLogs") {
      if (safeResolved && !contractReleased) logsOverlapped = true;
      return forward();
    }
    if (method === "eth_getTransactionReceipt") {
      const result = await forward(); receiptsDone++; return result;
    }
    return forward();
  });

  const readPromise = readWeb2Community(spy.client, f.profile, f.policy, f.transport);
  try {
    await contractEntered.promise;
    await nextTurn();
    await nextTurn();
  } finally {
    contractReleased = true;
    contractGate.resolve();
  }
  const result = await readPromise;
  assert.equal(result.config.configurationRevision, 2);
  assert.equal(safeBeforeOverlap, true, "safe head must be validated before pinned reads start");
  assert.equal(logsOverlapped, true, "cold read must overlap first eth_getLogs page with pinned reads");
  assert.equal(finalEarly, false, "final head confirmation must wait until history is authenticated");
  assert.equal(spy.inFlight(), 0);
});

test("warm read overlaps pinned reads with only the first retained proof triple and defers eth_getLogs until checkpoint and retained provenance validate", async () => {
  const f = await web2DirectoryFixture(2), checkpoints = memoryWeb2HistoryCheckpoints();
  await readWeb2Community(f.client, f.profile, f.policy, f.transport, undefined, checkpoints);

  f.state.safe = 80n;
  const tx0 = keccak256(new TextEncoder().encode("v3-config-0"));
  const tx1 = keccak256(new TextEncoder().encode("v3-config-1"));
  const firstBlockHex = `0x${f.records[0]!.block.toString(16)}`;
  const contractGate = deferred(), contractEntered = deferred();
  let contractReleased = false, logsBeforeRetained = false, retainedReceiptsDone = 0;
  let firstReceipt = false, firstBlock = false, firstCode = false, secondReceipt = false;

  const spy = wrapClient(f.client, async (method, params, forward) => {
    if (method === "eth_call") {
      contractEntered.resolve();
      await contractGate.promise;
      return forward();
    }
    if (method === "eth_getLogs") {
      if (!contractReleased || retainedReceiptsDone < 2) logsBeforeRetained = true;
      return forward();
    }
    if (!contractReleased) {
      if (method === "eth_getTransactionReceipt" && params[0] === tx0) firstReceipt = true;
      if (method === "eth_getTransactionReceipt" && params[0] === tx1) secondReceipt = true;
      if (method === "eth_getBlockByNumber" && params[0] === firstBlockHex) firstBlock = true;
      if (method === "eth_getCode" && params[1] === firstBlockHex) firstCode = true;
    }
    if (method === "eth_getTransactionReceipt") {
      const result = await forward(); retainedReceiptsDone++; return result;
    }
    return forward();
  });

  const readPromise = readWeb2Community(spy.client, f.profile, f.policy, f.transport, undefined, checkpoints);
  try {
    await contractEntered.promise;
    await nextTurn();
    await nextTurn();
  } finally {
    contractReleased = true;
    contractGate.resolve();
  }
  const result = await readPromise;
  assert.equal(result.config.configurationRevision, 2);
  assert.equal(firstReceipt, true, "first retained receipt must overlap pinned reads");
  assert.equal(firstBlock, true, "first retained block header must overlap pinned reads");
  assert.equal(firstCode, true, "first retained code check must overlap pinned reads");
  assert.equal(secondReceipt, false, "overlap must stay bounded to the first retained proof triple");
  assert.equal(logsBeforeRetained, false, "warm eth_getLogs must wait until checkpoint and retained provenance validate");
  assert.equal(spy.inFlight(), 0);
});

test("same-block events on distinct transactions deduplicate historical getBlock and getCode within one attempt, while repeat reads stay fresh", async () => {
  const f = await web2DirectoryFixture(2);
  f.records[1]!.block = f.records[0]!.block;
  const sharedBlockHex = `0x${f.records[0]!.block.toString(16)}`;
  const safeHex = `0x${f.state.safe.toString(16)}`;
  const tx0 = keccak256(new TextEncoder().encode("v3-config-0"));
  const tx1 = keccak256(new TextEncoder().encode("v3-config-1"));

  const spy = wrapClient(f.client, async (method, _params, forward) => shiftSameBlockTx(tx1, method, await forward()));

  const first = await readWeb2Community(spy.client, f.profile, f.policy, f.transport);
  assert.equal(first.config.configurationRevision, 2);
  assert.equal(first.history.length, 2);
  assert.equal(spy.count("eth_getTransactionReceipt", (p) => p[0] === tx0), 1);
  assert.equal(spy.count("eth_getTransactionReceipt", (p) => p[0] === tx1), 1);
  assert.equal(spy.count("eth_getBlockByNumber", (p) => p[0] === sharedBlockHex), 1, "same-block header dedupes in one attempt");
  assert.equal(spy.count("eth_getCode", (p) => p[1] === sharedBlockHex), 1, "same-block code dedupes in one attempt");
  assert.equal(spy.count("eth_getBlockByNumber", (p) => p[0] === "safe"), 1);
  assert.equal(spy.count("eth_getBlockByNumber", (p) => p[0] === safeHex), 1, "final head confirmation is separate");

  spy.calls.length = 0;
  const second = await readWeb2Community(spy.client, f.profile, f.policy, f.transport);
  assert.equal(second.config.configurationRevision, 2);
  assert.equal(spy.count("eth_getTransactionReceipt"), 2, "repeat read re-authenticates both receipts");
  assert.equal(spy.count("eth_getBlockByNumber", (p) => p[0] === sharedBlockHex), 1, "repeat read fetches header fresh");
  assert.equal(spy.count("eth_getCode", (p) => p[1] === sharedBlockHex), 1, "repeat read fetches code fresh");
  assert.equal(spy.count("eth_getBlockByNumber", (p) => p[0] === "safe"), 1);
  assert.equal(spy.count("eth_getBlockByNumber", (p) => p[0] === safeHex), 1, "repeat read confirms head fresh");
});

test("final head confirmation stays fresh even when an event sits in the safe head block and catches reorganization", async () => {
  const f = await web2DirectoryFixture(1);
  f.state.safe = f.records[0]!.block;
  const headHex = `0x${f.state.safe.toString(16)}`;
  let receiptsSeen = 0, reorgFinalHead = false;

  const spy = wrapClient(f.client, async (method, params, forward) => {
    if (method === "eth_getTransactionReceipt") {
      const result = await forward(); receiptsSeen++; return result;
    }
    if (method === "eth_getBlockByNumber" && params[0] === headHex && reorgFinalHead && receiptsSeen > 0) {
      return { ...((await forward()) as Record<string, unknown>), hash: h("b") };
    }
    return forward();
  });

  const ok = await readWeb2Community(spy.client, f.profile, f.policy, f.transport);
  assert.equal(ok.blockNumber, f.records[0]!.block);
  assert.ok(spy.count("eth_getBlockByNumber", (p) => p[0] === headHex) >= 1);

  receiptsSeen = 0;
  reorgFinalHead = true;
  await assert.rejects(
    readWeb2Community(spy.client, f.profile, f.policy, f.transport),
    /directory_chain_reorganized/,
    "reorg at the head block must never be masked by an earlier header",
  );
  assert.equal(spy.inFlight(), 0);
});

test("checkpoint fallback discards attempt-local cache, runs no warm eth_getLogs, and retries cold", async () => {
  const f = await web2DirectoryFixture(2), checkpoints = memoryWeb2HistoryCheckpoints();
  await readWeb2Community(f.client, f.profile, f.policy, f.transport, undefined, checkpoints);

  f.state.hash = h("e");
  f.state.safe = 80n;
  f.state.logRanges.length = 0;
  const firstEventHex = `0x${f.records[0]!.block.toString(16)}`;
  const spy = wrapClient(f.client);

  const replaced = await readWeb2Community(spy.client, f.profile, f.policy, f.transport, undefined, checkpoints);
  assert.equal(replaced.configurationEvidence.log.blockHash, h("e"));
  assert.deepEqual(f.state.logRanges, [[50n, 80n]], "no warm eth_getLogs before rejecting a bad checkpoint");
  assert.ok(spy.count("eth_getBlockByNumber", (p) => p[0] === firstEventHex) >= 2, "cold retry fetches fresh headers");
  assert.ok(spy.count("eth_getCode", (p) => p[1] === firstEventHex) >= 2, "cold retry fetches fresh code");
  assert.equal(spy.inFlight(), 0);
});

test("validation failures preserve error ordering, drain overlapping RPC work, and produce no unhandled rejections", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  try {
    const f = await web2DirectoryFixture(2), checkpoints = memoryWeb2HistoryCheckpoints();
    await readWeb2Community(f.client, f.profile, f.policy, f.transport, undefined, checkpoints);

    f.state.safe = 80n;
    const safeHex = `0x${f.state.safe.toString(16)}`;
    const spy = wrapClient(f.client, async (method, params, forward) => {
      if (method === "eth_getCode" && params[1] === safeHex) return "0x6000";
      if (method === "eth_getLogs") { await nextTurn(); throw new Error("simulated overlapping getLogs failure"); }
      if (method === "eth_getTransactionReceipt") { await nextTurn(); throw new Error("simulated overlapping receipt failure"); }
      return forward();
    });

    await assert.rejects(
      readWeb2Community(spy.client, f.profile, f.policy, f.transport, undefined, checkpoints),
      /directory_binding_changed/,
      "primary validation error must not be masked by overlapping prefetch rejections",
    );
    assert.equal(spy.inFlight(), 0, "all overlapping RPC work must settle before rejecting");

    const cold = await web2DirectoryFixture(1);
    const coldSpy = wrapClient(cold.client, async (method, _params, forward) => {
      if (method === "eth_call") throw new Error("simulated contract read failure");
      if (method === "eth_getLogs") { await nextTurn(); throw new Error("simulated overlapping cold getLogs failure"); }
      return forward();
    });

    await assert.rejects(
      readWeb2Community(coldSpy.client, cold.profile, cold.policy, cold.transport),
      /simulated contract read failure/,
    );
    assert.equal(coldSpy.inFlight(), 0, "overlapping getLogs must settle before cold read rejects");

    // Early receipt failure during event proof must drain slower block/code RPCs before rejecting.
    const proof = await web2DirectoryFixture(1);
    const eventBlockHex = `0x${proof.records[0]!.block.toString(16)}`;
    let blockResolved = false, codeResolved = false;
    const proofSpy = wrapClient(proof.client, async (method, params, forward) => {
      if (method === "eth_getTransactionReceipt") throw new Error("simulated early receipt failure");
      if (method === "eth_getBlockByNumber" && params[0] === eventBlockHex) {
        await nextTurn();
        const result = await forward();
        blockResolved = true;
        return result;
      }
      if (method === "eth_getCode" && params[1] === eventBlockHex) {
        await nextTurn();
        const result = await forward();
        codeResolved = true;
        return result;
      }
      return forward();
    });

    await assert.rejects(
      readWeb2Community(proofSpy.client, proof.profile, proof.policy, proof.transport),
      /simulated early receipt failure/,
    );
    assert.equal(proofSpy.inFlight(), 0, "slower block and code RPCs must drain before rejecting on early receipt error");
    assert.equal(blockResolved, true, "underlying historical getBlock must settle before rejection");
    assert.equal(codeResolved, true, "underlying historical getCode must settle before rejection");

    await nextTurn();
    await nextTurn();
    assert.deepEqual(unhandled, [], "overlapping rejections must never become unhandledRejection events");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

// A matching checkpoint may save only the overlap query. A changed head,
// missing revision or inconsistent live evidence must still trigger discovery
// or refusal, including when every historical event predates the change.
test("a complete checkpoint at the same safe height and hash skips only the overlap query", async () => {
  const f = await web2DirectoryFixture(2), checkpoints = memoryWeb2HistoryCheckpoints();
  const spy = wrapClient(f.client);
  const read = () => readWeb2Community(spy.client, f.profile, f.policy, f.transport, undefined, checkpoints);
  const cold = await read();
  assert.deepEqual(f.state.logRanges, [[f.profile.deploymentBlock, cold.blockNumber]]);
  const retained = checkpoints.load(f.profile)!.logs.map(log => log.transactionHash);
  assert.equal(retained.length, 2);
  const live = spy.calls.filter(({ method }) => method !== "eth_getLogs");
  spy.calls.length = 0;
  f.state.queries.length = 0;
  f.state.listed = false;
  const warm = await read();
  assert.equal(warm.verificationSnapshot.listedAtBlock, false);
  assert.deepEqual(warm.history, cold.history);
  assert.deepEqual(warm.configurationEvidence, cold.configurationEvidence);
  assert.equal(spy.count("eth_getLogs"), 0);
  assert.deepEqual(f.state.queries, retained, "each saved event requires its own fresh receipt");
  assert.equal(spy.count("eth_call"), 12);
  // Every cold RPC except discovery, plus the independent numeric anchor.
  const numericHead = "0x" + cold.blockNumber.toString(16);
  const signatures = (calls: typeof live) => calls.map((call) => JSON.stringify(call)).sort();
  assert.deepEqual(signatures(spy.calls), signatures([
    ...live, { method: "eth_getBlockByNumber", params: [numericHead, false] },
  ]));
});

test("one new safe block requires an inclusive search from the checkpoint", async () => {
  const f = await web2DirectoryFixture(2), checkpoints = memoryWeb2HistoryCheckpoints();
  const read = () => readWeb2Community(f.client, f.profile, f.policy, f.transport, undefined, checkpoints);
  const first = await read();
  f.state.safe = first.blockNumber + 1n;
  f.state.logRanges.length = 0;
  const next = await read();
  assert.equal(next.blockNumber, first.blockNumber + 1n);
  assert.deepEqual(next.history, first.history);
  assert.deepEqual(f.state.logRanges, [[first.blockNumber, next.blockNumber]]);
});

test("a replacement at the same height above every event discards the checkpoint and retries cold", async () => {
  const f = await web2DirectoryFixture(2), checkpoints = memoryWeb2HistoryCheckpoints();
  const read = () => readWeb2Community(f.client, f.profile, f.policy, f.transport, undefined, checkpoints);
  const first = await read();
  f.state.blockHashes.set(first.blockNumber, h("b"));
  f.state.logRanges.length = 0;
  f.state.blockTags.length = 0;
  const replaced = await read();
  assert.equal(replaced.blockHash, h("b"));
  assert.equal(f.state.blockTags.filter(tag => tag === "safe").length, 2);
  assert.deepEqual(f.state.logRanges, [[f.profile.deploymentBlock, first.blockNumber]]);
  assert.equal(checkpoints.load(f.profile)?.blockHash, h("b"));
});

test("a stale numeric anchor cannot override the opening safe hash at the same height", async () => {
  const f = await web2DirectoryFixture(1), checkpoints = memoryWeb2HistoryCheckpoints();
  const first = await readWeb2Community(f.client, f.profile, f.policy, f.transport, undefined, checkpoints);
  f.state.blockHashes.set(first.blockNumber, h("b"));
  f.state.logRanges.length = 0;
  let stale = true;
  const spy = wrapClient(f.client, async (method, params, forward) => {
    const result = await forward();
    if (stale && method === "eth_getBlockByNumber" && params[0] === "0x" + first.blockNumber.toString(16)) {
      stale = false;
      return { ...result as object, hash: first.blockHash };
    }
    return result;
  });
  const replaced = await readWeb2Community(spy.client, f.profile, f.policy, f.transport, undefined, checkpoints);
  assert.equal(replaced.blockHash, h("b"));
  assert.deepEqual(f.state.logRanges, [[f.profile.deploymentBlock, first.blockNumber]]);
  assert.equal(spy.count("eth_getBlockByNumber", p => p[0] === "safe"), 2);
});

test("a new revision at the exact checkpoint requires an overlap search", async () => {
  const f = await web2DirectoryFixture(2), checkpoints = memoryWeb2HistoryCheckpoints();
  const later = f.records.pop()!;
  const read = () => readWeb2Community(f.client, f.profile, f.policy, f.transport, undefined, checkpoints);
  const first = await read();
  later.block = first.blockNumber;
  f.records.push(later);
  f.state.logRanges.length = 0;
  const second = await read();
  assert.equal(second.config.configurationRevision, 2);
  assert.equal(second.configurationEvidence.log.blockNumber, first.blockNumber);
  assert.deepEqual(f.state.logRanges, [[first.blockNumber, first.blockNumber]],
    "a higher live revision requires the checkpoint overlap before any cold retry");
});

test("matching checkpoint still refuses invalid historical code and a reorg at final confirmation", async () => {
  for (const fault of ["code", "confirmation"]) {
    const f = await web2DirectoryFixture(2), checkpoints = memoryWeb2HistoryCheckpoints();
    const first = await readWeb2Community(f.client, f.profile, f.policy, f.transport, undefined, checkpoints);
    f.state.logRanges.length = 0;
    f.state.queries.length = 0;
    const spy = wrapClient(f.client, async (method, params, forward) => {
      if (fault === "code" && method === "eth_getCode" && params[1] === "0x" + f.records[1]!.block.toString(16))
        return "0x6000";
      if (fault === "confirmation" && method === "eth_getBlockByNumber" &&
          params[0] === "0x" + first.blockNumber.toString(16) && f.state.queries.length >= 2)
        return { ...await forward() as object, hash: h("b") };
      return forward();
    });
    await assert.rejects(
      readWeb2Community(spy.client, f.profile, f.policy, f.transport, undefined, checkpoints),
      fault === "code" ? /directory_code_changed/ : /directory_chain_reorganized/,
    );
    assert.equal(checkpoints.load(f.profile), undefined);
    assert.deepEqual(f.state.logRanges, [[f.profile.deploymentBlock, first.blockNumber]]);
    assert.equal(f.state.queries.length, 4, "both attempts prove both receipts");
  }
});

test("the checkpoint anchor must report the requested height even if the hash matches", async () => {
  const f = await web2DirectoryFixture(2), checkpoints = memoryWeb2HistoryCheckpoints();
  const first = await readWeb2Community(f.client, f.profile, f.policy, f.transport, undefined, checkpoints);
  f.state.logRanges.length = 0;
  let wrongHeight = true;
  const spy = wrapClient(f.client, async (method, params, forward) => {
    const result = await forward();
    if (wrongHeight && method === "eth_getBlockByNumber" && params[0] === "0x" + first.blockNumber.toString(16)) {
      wrongHeight = false;
      return { ...result as object, number: "0x" + (first.blockNumber - 1n).toString(16) };
    }
    return result;
  });
  const recovered = await readWeb2Community(spy.client, f.profile, f.policy, f.transport, undefined, checkpoints);
  assert.equal(recovered.blockNumber, first.blockNumber);
  assert.deepEqual(f.state.logRanges, [[f.profile.deploymentBlock, first.blockNumber]]);
  assert.equal(spy.count("eth_getBlockByNumber", p => p[0] === "safe"), 2);
});

test("truncated history requires overlap and cold discovery for the missing event", async () => {
  const f = await web2DirectoryFixture(2), checkpoints = memoryWeb2HistoryCheckpoints();
  const read = () => readWeb2Community(f.client, f.profile, f.policy, f.transport, undefined, checkpoints);
  const first = await read();
  const saved = checkpoints.load(f.profile)!;
  const head = first.blockNumber;
  checkpoints.discard(f.profile);
  checkpoints.save(f.profile, { ...saved, logs: saved.logs.slice(0, 1) });
  f.state.logRanges.length = 0;
  assert.deepEqual((await read()).history, first.history);
  assert.deepEqual(f.state.logRanges, [[head, head], [f.profile.deploymentBlock, head]],
    "a missing event below the overlap requires a full retry");
});

test("a filtered event requires overlap even when the remaining count matches", async () => {
  const f = await web2DirectoryFixture(2), checkpoints = memoryWeb2HistoryCheckpoints();
  const read = () => readWeb2Community(f.client, f.profile, f.policy, f.transport, undefined, checkpoints);
  const first = await read();
  const saved = checkpoints.load(f.profile)!;
  const head = first.blockNumber;
  checkpoints.discard(f.profile);
  checkpoints.save(f.profile, {
    ...saved, logs: [...saved.logs, { ...saved.logs[1]!, blockNumber: head + 1n }],
  });
  f.state.logRanges.length = 0;
  assert.deepEqual((await read()).history, first.history);
  assert.deepEqual(f.state.logRanges, [[head, head]]);
});
