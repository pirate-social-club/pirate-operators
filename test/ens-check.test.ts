import assert from "node:assert/strict";
import test from "node:test";
import { CID } from "multiformats/cid";
import { base36 } from "multiformats/bases/base36";
import { create as createDigest } from "multiformats/hashes/digest";
import {
  concatHex,
  encodeAbiParameters,
  encodeErrorResult,
  encodeFunctionData,
  parseAbi,
  toHex,
  type Hex,
} from "viem";
import { namehash } from "viem/ens";
import {
  checkEnsContent,
  readEnsContent,
  type CheckEnsContentInput,
} from "../apps/community-wizard/server/ens-listener.ts";
import { hostEnsName } from "../deploy/linux/web2-host-ens-name.ts";

const UNIVERSAL_RESOLVER = "0xeeeeeeee14d718c2b47d9923deab1335e144eeee";
const RESOLVER_ADDRESS = "0x231b0ee14048e9dccd1d247744d114a4eb5e8e63";
const SAFE_BLOCK_HASH = ("0x" + "ab".repeat(32)) as Hex;
const SAFE_BLOCK_NUMBER: Hex = "0x14d2000";
const RPC_URL = "https://eth-mainnet.example/v2/RPC_SECRET_TOKEN_XYZ";

const UNIVERSAL_RESOLVER_ABI = parseAbi([
  "function resolve(bytes name, bytes data) view returns (bytes, address)",
  "error ResolverNotFound(bytes name)",
  "error ResolverNotContract(bytes name, address resolver)",
  "error UnsupportedResolverProfile(bytes4 selector)",
  "error ResolverError(bytes errorData)",
]);
const RESOLVER_ABI = parseAbi([
  "function contenthash(bytes32 node) view returns (bytes)",
]);

function makeIpns(seedByte: number): { ipns: string; contenthash: Hex } {
  const pubkeyProto = new Uint8Array(36);
  pubkeyProto.set([0x08, 0x01, 0x12, 0x20], 0);
  pubkeyProto.fill(seedByte, 4);
  const cid = CID.createV1(0x72, createDigest(0x00, pubkeyProto));
  return {
    ipns: cid.toString(base36),
    contenthash: concatHex(["0xe501", toHex(cid.bytes)]),
  };
}

function makeRsaIpns(seedByte: number): { ipns: string; contenthash: Hex } {
  const hash = new Uint8Array(32).fill(seedByte);
  const cid = CID.createV1(0x72, createDigest(0x12, hash));
  return {
    ipns: cid.toString(base36),
    contenthash: concatHex(["0xe501", toHex(cid.bytes)]),
  };
}

const KEY_A = makeIpns(0x11);
const KEY_B = makeIpns(0x22);
const RSA_KEY = makeRsaIpns(0x55);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

function baseInput(
  overrides: Partial<CheckEnsContentInput> = {},
): CheckEnsContentInput {
  return {
    ens: "pirate-community.eth",
    ipns: KEY_A.ipns,
    rpcUrl: RPC_URL,
    ...overrides,
  };
}

function dnsEncode(name: string): Hex {
  const labels = name.split(".").map((label) => new TextEncoder().encode(label));
  return toHex(Uint8Array.from([...labels.flatMap((label) => [label.byteLength, ...label]), 0]));
}

type RpcError = { code: number; message: string; data?: unknown };
const reverted = (data?: unknown): RpcError =>
  ({ code: 3, message: "execution reverted", ...(data === undefined ? {} : { data }) });
const notFound = (name: string) =>
  encodeErrorResult({ abi: UNIVERSAL_RESOLVER_ABI, errorName: "ResolverNotFound", args: [dnsEncode(name)] });

/** Ethereum as this check may see it. Only the Universal Resolver answers, so a
 * question to the registry of ENSv1 or to any other contract fails the test. */
function createEnsRpcMock(options: {
  chainId?: Hex;
  safeBlock?: { number: Hex; hash: Hex } | null;
  contenthash?: Hex;
  /** What the name's own resolver returned, before it is wrapped. */
  resolverReply?: Hex;
  resolver?: Hex;
  rawResult?: unknown;
  error?: RpcError;
  onCall?: (to: string, data: Hex) => void;
} = {}): typeof fetch {
  return async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    assert.equal(req.method, "POST");
    assert.equal(req.redirect, "manual");
    const body = (await req.json()) as {
      jsonrpc: string;
      id: number;
      method: string;
      params: unknown[];
    };
    assert.equal(body.jsonrpc, "2.0");
    const reply = (row: { result: unknown } | { error: unknown }) =>
      json({ jsonrpc: "2.0", id: body.id, ...row });
    if (body.method === "eth_chainId") return reply({ result: options.chainId ?? "0x1" });
    if (body.method === "eth_getBlockByNumber") {
      assert.deepEqual(body.params, ["safe", false]);
      return reply({
        result: options.safeBlock === undefined
          ? { number: SAFE_BLOCK_NUMBER, hash: SAFE_BLOCK_HASH }
          : options.safeBlock,
      });
    }
    assert.equal(body.method, "eth_call");
    const [call, block] = body.params as [{ to: string; data: Hex }, unknown];
    assert.deepEqual(block, { blockHash: SAFE_BLOCK_HASH, requireCanonical: true });
    assert.equal(call.to.toLowerCase(), UNIVERSAL_RESOLVER);
    options.onCall?.(call.to.toLowerCase(), call.data);
    if (options.error) return reply({ error: options.error });
    if ("rawResult" in options) return reply({ result: options.rawResult });
    return reply({
      result: encodeAbiParameters(
        [{ type: "bytes" }, { type: "address" }],
        [
          options.resolverReply ?? encodeAbiParameters([{ type: "bytes" }], [options.contenthash ?? "0x"]),
          options.resolver ?? RESOLVER_ADDRESS,
        ],
      ),
    });
  };
}

test("checkEnsContent validates .eth, canonical ipns, and https rpcUrl before any RPC call", async () => {
  let calls = 0;
  const fetcher: typeof fetch = async () => {
    calls += 1;
    throw new Error("unexpected fetch");
  };

  const badIdentityLen = CID.createV1(0x72, createDigest(0x00, new Uint8Array(32).fill(0x11))).toString(base36);
  const badIdentityPrefixBytes = new Uint8Array(36).fill(0x11);
  badIdentityPrefixBytes.set([0x08, 0x02, 0x12, 0x20], 0);
  const badIdentityPrefix = CID.createV1(0x72, createDigest(0x00, badIdentityPrefixBytes)).toString(base36);
  const badSha256Len = CID.createV1(0x72, createDigest(0x12, new Uint8Array(31).fill(0x11))).toString(base36);
  const badHashCodec = CID.createV1(0x72, createDigest(0x13, new Uint8Array(64).fill(0x11))).toString(base36);

  for (const [override, pattern] of [
    [{ ens: "community.com" }, /ens_invalid_name/],
    [{ ens: ".eth" }, /ens_invalid_name/],
    [{ ipns: `/ipns/${KEY_A.ipns}` }, /ens_ipns_invalid/],
    [{ ipns: badIdentityLen }, /ens_ipns_invalid/],
    [{ ipns: badIdentityPrefix }, /ens_ipns_invalid/],
    [{ ipns: badSha256Len }, /ens_ipns_invalid/],
    [{ ipns: badHashCodec }, /ens_ipns_invalid/],
    [{ rpcUrl: "http://insecure.example/rpc" }, /ens_rpc_url_invalid/],
  ] as Array<[Partial<CheckEnsContentInput>, RegExp]>) {
    await assert.rejects(
      () => checkEnsContent(baseInput({ ...override, fetcher })),
      pattern,
    );
  }
  assert.equal(calls, 0);
});

test("checkEnsContent returns found, missing, and elsewhere pinned by EIP-1898 safe blockHash", async () => {
  const expectedNode = namehash("pirate-community.eth");
  const ethCalls: Array<{ to: string; data: Hex }> = [];

  const found = await checkEnsContent(
    baseInput({
      ens: "Pirate-Community.eth",
      fetcher: createEnsRpcMock({
        contenthash: KEY_A.contenthash,
        onCall: (to, data) => ethCalls.push({ to, data }),
      }),
    }),
  );

  assert.equal(found, "found");
  assert.deepEqual(ethCalls, [
    {
      to: UNIVERSAL_RESOLVER,
      data: encodeFunctionData({
        abi: UNIVERSAL_RESOLVER_ABI,
        functionName: "resolve",
        args: [
          dnsEncode("pirate-community.eth"),
          encodeFunctionData({ abi: RESOLVER_ABI, functionName: "contenthash", args: [expectedNode] }),
        ],
      }),
    },
  ]);

  assert.equal(
    await checkEnsContent(
      baseInput({
        fetcher: createEnsRpcMock({ error: reverted(notFound("pirate-community.eth")) }),
      }),
    ),
    "missing",
  );
  assert.equal(
    await checkEnsContent(baseInput({ fetcher: createEnsRpcMock({ contenthash: "0x" }) })),
    "missing",
  );
  assert.equal(
    await checkEnsContent(baseInput({ fetcher: createEnsRpcMock({ contenthash: KEY_B.contenthash }) })),
    "elsewhere",
  );
  assert.equal(
    await checkEnsContent(
      baseInput({
        fetcher: createEnsRpcMock({ contenthash: ("0xe30101701220" + "11".repeat(32)) as Hex }),
      }),
    ),
    "elsewhere",
  );

  assert.ok(RSA_KEY.ipns.startsWith("k2k4"));
  assert.equal(
    await checkEnsContent(
      baseInput({
        ipns: RSA_KEY.ipns,
        fetcher: createEnsRpcMock({ contenthash: RSA_KEY.contenthash }),
      }),
    ),
    "found",
  );
  assert.equal(
    await checkEnsContent(
      baseInput({
        ipns: RSA_KEY.ipns,
        fetcher: createEnsRpcMock({ contenthash: KEY_A.contenthash }),
      }),
    ),
    "elsewhere",
  );
});

test("checkEnsContent rejects non-mainnet, CCIP OffchainLookup, outages, and redirects without leaking rpcUrl", async () => {
  await assert.rejects(
    () => checkEnsContent(baseInput({ fetcher: createEnsRpcMock({ chainId: "0xaa36a7" }) })),
    /ens_rpc_wrong_chain/,
  );

  const requestedUrls: string[] = [];
  const ccipMock = createEnsRpcMock({
    error: {
      code: 3,
      message: "execution reverted: OffchainLookup",
      data: ("0x556f1830" + "00".repeat(64)) as Hex,
    },
  });
  await assert.rejects(
    () =>
      checkEnsContent(
        baseInput({
          fetcher: async (input, init) => {
            requestedUrls.push(input instanceof Request ? input.url : String(input));
            return ccipMock(input, init);
          },
        }),
      ),
    /ens_ccip_not_supported/,
  );
  assert.equal(requestedUrls.every((u) => u === RPC_URL), true);

  await assert.rejects(
    () => checkEnsContent(baseInput({ fetcher: createEnsRpcMock({ safeBlock: null }) })),
    /ens_rpc_safe_block_unavailable/,
  );
  await assert.rejects(
    () => checkEnsContent(baseInput({ fetcher: createEnsRpcMock({ rawResult: "0x" }) })),
    /ens_resolver_invalid_response/,
  );

  await assert.rejects(
    () =>
      checkEnsContent(
        baseInput({
          fetcher: async () => {
            throw new Error(`connect ECONNREFUSED ${RPC_URL}`);
          },
        }),
      ),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /ens_rpc_unavailable/);
      assert.equal(err.message.includes("RPC_SECRET_TOKEN_XYZ"), false);
      return true;
    },
  );

  await assert.rejects(
    () =>
      checkEnsContent(
        baseInput({
          fetcher: createEnsRpcMock({
            error: {
              code: 3,
              message: "execution reverted",
              data: ("0x08c379a0" + "00".repeat(32)) as Hex,
            },
          }),
        }),
      ),
    /ens_rpc_call_failed/,
  );

  await assert.rejects(
    () =>
      checkEnsContent(
        baseInput({
          fetcher: createEnsRpcMock({
            error: {
              code: -32000,
              message: "execution reverted",
            },
          }),
        }),
      ),
    /ens_rpc_call_failed/,
  );

  await assert.rejects(
    () =>
      checkEnsContent(
        baseInput({
          fetcher: createEnsRpcMock({
            error: {
              code: -32000,
              message: "header not found",
            },
          }),
        }),
      ),
    /ens_rpc_call_failed/,
  );

  await assert.rejects(
    () =>
      checkEnsContent(
        baseInput({
          fetcher: async () =>
            new Response(null, { status: 307, headers: { location: "https://other.example/rpc" } }),
        }),
      ),
    /ens_rpc_redirect_blocked/,
  );
});

// Every answer that is not a clear yes or no. ENS could still hold a record.
const UNREAD: Array<[string, Parameters<typeof createEnsRpcMock>[0], RegExp]> = [
  ["no resolver for another name", { error: reverted(notFound("other-name.eth")) }, /ens_rpc_call_failed/],
  ["no resolver, with more bytes after it", { error: reverted(notFound("pirate-community.eth") + "00") }, /ens_rpc_call_failed/],
  ["no resolver, only the selector", { error: reverted("0x77209fe8") }, /ens_rpc_call_failed/],
  ["a refusal without its reason", { error: reverted() }, /ens_rpc_call_failed/],
  ["a resolver that is no contract", { error: reverted(encodeErrorResult({ abi: UNIVERSAL_RESOLVER_ABI,
    errorName: "ResolverNotContract", args: [dnsEncode("pirate-community.eth"), RESOLVER_ADDRESS] })) }, /ens_rpc_call_failed/],
  ["a resolver without Content", { error: reverted(encodeErrorResult({ abi: UNIVERSAL_RESOLVER_ABI,
    errorName: "UnsupportedResolverProfile", args: ["0xbc1c58d1"] })) }, /ens_rpc_call_failed/],
  ["a resolver that failed", { error: reverted(encodeErrorResult({ abi: UNIVERSAL_RESOLVER_ABI,
    errorName: "ResolverError", args: ["0x"] })) }, /ens_rpc_call_failed/],
  ["a record outside Ethereum", { error: reverted("0x556f1830" + "00".repeat(64)) }, /ens_ccip_not_supported/],
  ["an empty reply", { rawResult: "0x" }, /ens_resolver_invalid_response/],
  ["no reply", { rawResult: null }, /ens_resolver_invalid_response/],
  ["an empty reply of the resolver", { resolverReply: "0x" }, /ens_resolver_invalid_response/],
  ["an empty record without a resolver", { resolver: "0x0000000000000000000000000000000000000000" }, /ens_resolver_invalid_response/],
  ["a broken reply of the resolver", { resolverReply: "0x1234" }, /ens_resolver_invalid_response/],
];

test("an answer that is not clear is never read as a name without a record", async () => {
  for (const [label, options, pattern] of UNREAD)
    await assert.rejects(() => checkEnsContent(baseInput({ fetcher: createEnsRpcMock(options) })), pattern, label);
  // Some Ethereum services put the reason one level deeper, or in capitals.
  const reason = notFound("pirate-community.eth");
  for (const data of [{ data: reason }, "0x" + reason.slice(2).toUpperCase()])
    assert.equal(await checkEnsContent(baseInput({ fetcher: createEnsRpcMock({ error: reverted(data) }) })), "missing");
});

test("a subname is asked for by its own full name", async () => {
  const names: Hex[] = [];
  const ens = "listen.pirate-community.eth";
  assert.equal(await checkEnsContent(baseInput({ ens,
    fetcher: createEnsRpcMock({ contenthash: KEY_A.contenthash, onCall: (_to, data) => names.push(data) }) })), "found");
  assert.ok(names[0].includes(dnsEncode(ens).slice(2)) && names[0].includes(namehash(ens).slice(2)));
});

test("setup recognises the key of a name that exists only in ENSv2 and never allows a new one", async () => {
  const request = { installationId: "test-installation", ensName: "pirate-community.eth" };
  const setup = (options: Parameters<typeof createEnsRpcMock>[0], extra = {}) =>
    hostEnsName({ ...request, ...extra }, (input) => readEnsContent({ ...input, fetcher: createEnsRpcMock(options) }));

  assert.deepEqual(await setup({ contenthash: KEY_A.contenthash }),
    { state: "key_not_named", ensName: request.ensName, ipns: KEY_A.ipns });
  assert.deepEqual(await setup({ contenthash: KEY_A.contenthash }, { ensKey: { label: "listener", ipns: KEY_B.ipns } }),
    { state: "key_differs", ensName: request.ensName, ipns: KEY_A.ipns });
  const kept = await setup({ contenthash: KEY_A.contenthash }, { ensKey: { label: "listener", ipns: KEY_A.ipns } });
  assert.ok(kept.state === "ready" && !kept.config.allowCreate && kept.config.expectedIpns === KEY_A.ipns);

  for (const [label, options, pattern] of UNREAD) {
    const unread = await setup(options);
    assert.ok(unread.state === "rpc_unavailable", label);
    assert.match(unread.reason, pattern, label);
  }
  const free = await setup({ error: reverted(notFound(request.ensName)) });
  assert.ok(free.state === "ready" && free.content === "none" && free.config.allowCreate);
});
