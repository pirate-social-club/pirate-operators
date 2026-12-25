import assert from "node:assert/strict";
import test from "node:test";
import { launchDiagnostics, startupReads, startupRpcFetch } from "../deploy/linux/web2-launch.ts";
import { proofsAtOnce } from "../packages/community/chain.ts";
import { CommunityError } from "../packages/community/common.ts";
import { fetchPublicIpfs, preparePin } from "../packages/community/ipfs.ts";
import type { CommunityDeploymentProfile } from "../services/community-deployment-profile.ts";

type Step = () => Response | Promise<Response>;
const lost: Step = () => { throw new TypeError("fetch failed"); };
const stalled: Step = () => { throw new DOMException("timed out", "TimeoutError"); };
const status = (code: number): Step => () => new Response("busy", { status: code });
const cutOff: Step = () => new Response(new ReadableStream({
  pull(controller) { controller.error(new TypeError("terminated")); },
}));
const reply = (body: object): Step => () => Response.json({ jsonrpc: "2.0", id: 1, ...body });

function open(...steps: Step[]) {
  const calls: string[] = [];
  const waits: number[] = [];
  const reads = startupReads(
    { rpcUrl: "https://rpc.example", ipfsGateways: ["https://ipfs.example"] } as unknown as CommunityDeploymentProfile,
    async (input) => {
      calls.push(input instanceof Request ? input.url : String(input));
      const step = steps[calls.length - 1];
      assert(step, "one read too many");
      return step();
    },
    async (ms) => { waits.push(ms); },
  );
  return { ...reads, calls, waits };
}

test("startup asks the chain again when a read got no answer", async () => {
  for (const failure of [lost, stalled, cutOff, status(429), status(503)]) {
    const once = open(failure, reply({ result: "0x18c7" }));
    assert.equal(await once.client.getChainId(), 6343);
    assert.deepEqual(once.waits, [250]);
  }
  const twice = open(lost, status(502), reply({ result: "0x18c7" }));
  assert.equal(await twice.client.getChainId(), 6343);
  assert.deepEqual(twice.waits, [250, 1000]);
  const never = open(lost, lost, lost);
  await assert.rejects(never.client.getChainId());
  assert.equal(never.calls.length, 3);
});

test("startup never repeats a chain read that was answered or refused", async () => {
  for (const answer of [
    reply({ error: { code: 3, message: "execution reverted", data: "0x" } }),
    reply({ error: { code: -32603, message: "internal error" } }),
    reply({ error: { code: -32000, message: "header not found" } }),
    status(400),
    () => { throw new Error("unconfigured_native_fixture_origin"); },
  ] satisfies Step[]) {
    const reads = open(answer);
    await assert.rejects(reads.client.call({ to: "0x00000000000000000000000000000000000000aa" }));
    assert.equal(reads.calls.length, 1);
    assert.deepEqual(reads.waits, []);
  }
});

test("startup reads the configuration again only when a gateway gave no answer", async () => {
  const bytes = new TextEncoder().encode('{"community":"example"}');
  const pin = await preparePin(bytes, "application/json");
  const read = (reads: ReturnType<typeof open>) =>
    fetchPublicIpfs(pin.uri, pin.sha256, 65_536, reads.content);
  const good: Step = () => new Response(bytes);
  // Each of the three looks used to get one attempt.
  for (const failure of [lost, cutOff, status(429), status(504)]) {
    const reads = open(failure, failure, good);
    assert.deepEqual((await read(reads)).bytes, bytes);
    assert.deepEqual(reads.waits, [250, 1000]);
  }
  const never = open(lost, lost, lost, lost, lost, lost, lost, lost, lost);
  await assert.rejects(read(never), { code: "public_ipfs_unavailable" });
  assert.equal(never.calls.length, 9);
  // Wrong, missing or oversized content is an answer: one attempt per look.
  for (const answer of [() => new Response("{}"), status(404), () => new Response(new Uint8Array(65_537))] satisfies Step[]) {
    const reads = open(answer, answer, answer);
    await assert.rejects(read(reads), { code: "public_ipfs_unavailable" });
    assert.equal(reads.calls.length, 3);
    assert.deepEqual(reads.waits, []);
  }
});

test("startup names the refusal that stopped it", (t) => {
  const lines: string[] = [];
  t.mock.method(console, "error", (line: string) => { lines.push(line); });
  const reported = (error: unknown) => {
    launchDiagnostics().failure(error);
    return (JSON.parse(lines.at(-1)!) as { error: string }).error;
  };
  for (const code of [
    "install_current_authority_changed",
    "install_posts_source_changed",
    "original_install_registration_not_safe",
    "original_install_transaction_unavailable",
    "web2_activation_transaction_mismatch",
    "wrong_application_chain",
    "public_ipfs_unavailable",
    "directory_chain_reorganized",
    "directory_safe_block_unavailable",
    "configuration_event_mismatch",
  ]) assert.equal(reported(new CommunityError(code, 503)), code);
  assert.equal(reported(new Error("https://rpc.example/private-key")), "unknown");
});

type RpcCall = { id: number; method: string; params?: unknown[] };
const account = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as const;
const rpcAnswer = (call: RpcCall) => ({
  jsonrpc: "2.0",
  id: call.id,
  result:
    call.method === "eth_chainId"
      ? "0x18c7"
      : call.method === "eth_getBalance"
        ? `0x${BigInt(String(call.params?.[0])).toString(16)}`
        : call.method === "eth_getLogs"
          ? []
          : "0x1",
});

function openRpc(
  handler: (
    parsed: RpcCall | RpcCall[],
    attempt: number,
    init?: RequestInit,
  ) => Response | Promise<Response>,
) {
  const requests: { batch: boolean; methods: string[] }[] = [];
  const waits: number[] = [];
  const reads = startupReads(
    { rpcUrl: "https://rpc.example", ipfsGateways: ["https://ipfs.example"] } as unknown as CommunityDeploymentProfile,
    async (_input, init) => {
      const parsed = JSON.parse(String(init?.body)) as RpcCall | RpcCall[];
      const calls = Array.isArray(parsed) ? parsed : [parsed];
      requests.push({ batch: Array.isArray(parsed), methods: calls.map((c) => c.method) });
      return handler(parsed, requests.length, init);
    },
    async (ms) => { waits.push(ms); },
  );
  return { ...reads, requests, waits };
}

test("startup batches concurrent reads with reversed IDs, isolates eth_getLogs, and keeps proofsAtOnce at 1", async () => {
  const reads = openRpc((parsed) =>
    Response.json(Array.isArray(parsed) ? parsed.map(rpcAnswer).reverse() : rpcAnswer(parsed)),
  );
  assert.equal(proofsAtOnce(reads.client, 8), 1);

  const [chainId, b1, b2, logs] = await Promise.all([
    reads.client.getChainId(),
    reads.client.getBalance({ address: account(1) }),
    reads.client.getBalance({ address: account(2) }),
    reads.client.getLogs({ fromBlock: 1n, toBlock: 2n }),
  ]);
  assert.equal(chainId, 6343);
  assert.equal(b1, 1n);
  assert.equal(b2, 2n);
  assert.deepEqual(logs, []);
  assert.equal(reads.requests.length, 2);
  const batchReq = reads.requests.find((r) => r.batch);
  const logReq = reads.requests.find((r) => !r.batch);
  assert.deepEqual(batchReq?.methods.slice().sort(), ["eth_chainId", "eth_getBalance", "eth_getBalance"]);
  assert.deepEqual(logReq?.methods, ["eth_getLogs"]);
});

test("startup isolates a single item error inside a 200 batch and fails closed on malformed or duplicate IDs", async () => {
  const partial = openRpc((parsed) => {
    assert(Array.isArray(parsed), "expected a batch array");
    return Response.json(
      parsed.map((call, idx) =>
        idx === 1
          ? { jsonrpc: "2.0", id: call.id, error: { code: -32000, message: "header not found" } }
          : rpcAnswer(call),
      ),
    );
  });
  const [r1, r2, r3] = await Promise.allSettled([
    partial.client.getBalance({ address: account(1) }),
    partial.client.getBalance({ address: account(2) }),
    partial.client.getBalance({ address: account(3) }),
  ]);
  assert.deepEqual([r1, r3], [{ status: "fulfilled", value: 1n }, { status: "fulfilled", value: 3n }]);
  assert.equal(r2.status, "rejected");
  assert.match(String((r2 as PromiseRejectedResult).reason), /header not found/);
  assert.deepEqual(partial.waits, []);

  for (const kind of ["missing", "duplicate"] as const) {
    const malformed = openRpc((parsed) => {
      assert(Array.isArray(parsed));
      const answers = parsed.map(rpcAnswer);
      return Response.json(kind === "missing" ? answers.slice(1) : [answers[0]!, answers[0]!, answers[2]!]);
    });
    const settled = await Promise.allSettled([1, 2, 3].map((n) => malformed.client.getBalance({ address: account(n) })));
    assert.deepEqual(settled.map((s) => s.status), ["rejected", "rejected", "rejected"], kind);
    assert.equal(malformed.requests.length, 1, kind);
    assert.deepEqual(malformed.waits, [], kind);
  }
});

test("startup retries whole-batch HTTP 200 rate limits without splitting, and falls back on batch refusal", async () => {
  const rateError = JSON.stringify({
    jsonrpc: "2.0",
    id: null,
    error: { code: -32005, message: "Rate limit exceeded" },
  });
  const recovering = openRpc((parsed, attempt) =>
    attempt === 1
      ? new Response(rateError, { status: 200, headers: { "content-type": "application/json" } })
      : Response.json((parsed as RpcCall[]).map(rpcAnswer)),
  );
  assert.deepEqual(
    await Promise.all([
      recovering.client.getBalance({ address: account(4) }),
      recovering.client.getBalance({ address: account(5) }),
    ]),
    [4n, 5n],
  );
  assert.deepEqual(recovering.requests.map((r) => r.batch), [true, true]);
  assert.deepEqual(recovering.waits, [250]);

  const exhausted = openRpc(
    () => new Response(rateError, { status: 200, headers: { "content-type": "application/json" } }),
  );
  const failed = await Promise.allSettled([
    exhausted.client.getBalance({ address: account(1) }),
    exhausted.client.getBalance({ address: account(2) }),
  ]);
  assert.deepEqual(failed.map((s) => s.status), ["rejected", "rejected"]);
  assert.deepEqual(exhausted.requests.map((r) => r.batch), [true, true, true]);
  assert.deepEqual(exhausted.waits, [250, 1000]);

  for (const refusal of [
    () => new Response("batch disabled", { status: 400 }),
    () => new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Batch calls are disabled" } }), { status: 200 }),
  ]) {
    const fallback = openRpc((parsed) =>
      Array.isArray(parsed) ? refusal() : Response.json(rpcAnswer(parsed)),
    );
    assert.deepEqual(
      await Promise.all([
        fallback.client.getBalance({ address: account(6) }),
        fallback.client.getBalance({ address: account(7) }),
      ]),
      [6n, 7n],
    );
    assert.deepEqual(
      await Promise.all([
        fallback.client.getBalance({ address: account(8) }),
        fallback.client.getBalance({ address: account(9) }),
      ]),
      [8n, 9n],
    );
    assert.equal(fallback.requests.filter((r) => r.batch).length, 1);
    assert.equal(fallback.requests.length, 5);
    assert.deepEqual(fallback.waits, []);
  }
});

test("startup retries truncated batch streams and rejects oversized batch replies before buffering", async () => {
  const truncated = openRpc((parsed, attempt) =>
    attempt === 1 ? cutOff() : Response.json((parsed as RpcCall[]).map(rpcAnswer)),
  );
  assert.deepEqual(
    await Promise.all([
      truncated.client.getChainId(),
      truncated.client.getBalance({ address: account(3) }),
    ]),
    [6343, 3n],
  );
  assert.deepEqual(truncated.requests.map((r) => r.batch), [true, true]);
  assert.deepEqual(truncated.waits, [250]);

  let pulled = 0;
  const chunk = new Uint8Array(1024 * 1024);
  chunk.fill(0x20);
  const oversized = openRpc(() => new Response(new ReadableStream({
    pull(controller) {
      pulled++;
      controller.enqueue(chunk);
    },
  })));
  const results = await Promise.allSettled([
    oversized.client.getChainId(),
    oversized.client.getBalance({ address: account(3) }),
  ]);
  assert.deepEqual(results.map((s) => s.status), ["rejected", "rejected"]);
  assert.equal(oversized.requests.length, 1);
  assert.deepEqual(oversized.waits, []);
  assert.ok(pulled <= 12, `expected stream to stop near 10 MiB cap, pulled ${pulled} MiB`);
});

test("startup batch abort keeps remaining callers running and cancels upstream once all callers leave", async () => {
  let upstreamSignal: AbortSignal | null | undefined;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const rpc = startupRpcFetch(async (_url, init) => {
    upstreamSignal = init?.signal;
    await held;
    const calls = JSON.parse(String(init?.body)) as RpcCall[];
    return Response.json(calls.map(rpcAnswer));
  }, async () => {});
  const ask = (id: number, signal: AbortSignal) => rpc("https://rpc.example", {
    method: "POST",
    signal,
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "eth_getBalance", params: [account(id)] }),
  });

  const one = new AbortController(), two = new AbortController();
  const p1 = ask(1, one.signal), p2 = ask(2, two.signal);
  await new Promise((resolve) => setTimeout(resolve, 10));
  one.abort(new Error("first left"));
  await assert.rejects(p1, /first left/);
  assert.equal(upstreamSignal?.aborted, false);
  release();
  assert.deepEqual(await (await p2).json(), { jsonrpc: "2.0", id: 2, result: "0x2" });

  let allSignal: AbortSignal | null | undefined;
  let attempts = 0;
  const waits: number[] = [];
  const rpcAll = startupRpcFetch(async (_url, init) => {
    attempts++;
    allSignal = init?.signal;
    return await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    });
  }, async (ms) => { waits.push(ms); });
  const a = new AbortController(), b = new AbortController();
  const ra = rpcAll("https://rpc.example", {
    method: "POST",
    signal: a.signal,
    body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "eth_chainId", params: [] }),
  });
  const rb = rpcAll("https://rpc.example", {
    method: "POST",
    signal: b.signal,
    body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "eth_blockNumber", params: [] }),
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  a.abort(new Error("a left"));
  b.abort(new Error("b left"));
  await assert.rejects(ra, /a left/);
  await assert.rejects(rb, /b left/);
  assert.equal(allSignal?.aborted, true);
  assert.equal(attempts, 1);
  assert.deepEqual(waits, []);
});
