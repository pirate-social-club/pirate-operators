import assert from "node:assert/strict";
import test from "node:test";
import { CID } from "multiformats/cid";
import { base36 } from "multiformats/bases/base36";
import { create as createDigest } from "multiformats/hashes/digest";
import {
  concatHex,
  encodeAbiParameters,
  encodeFunctionData,
  parseAbi,
  toHex,
  type Hex,
} from "viem";
import { namehash } from "viem/ens";
import {
  checkEnsContent,
  type CheckEnsContentInput,
} from "../apps/community-wizard/server/ens-listener.ts";

const ENS_REGISTRY = "0x00000000000c2e074ec69a0dfb2997ba6c7d2e1e";
const RESOLVER_ADDRESS = "0x231b0ee14048e9dccd1d247744d114a4eb5e8e63";
const SAFE_BLOCK_HASH = ("0x" + "ab".repeat(32)) as Hex;
const SAFE_BLOCK_NUMBER: Hex = "0x14d2000";
const RPC_URL = "https://eth-mainnet.example/v2/RPC_SECRET_TOKEN_XYZ";

const REGISTRY_ABI = parseAbi([
  "function resolver(bytes32 node) view returns (address)",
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

function createEnsRpcMock(options: {
  chainId?: Hex;
  safeBlock?: { number: Hex; hash: Hex } | null;
  resolver?: Hex;
  resolverError?: { code: number; message: string; data?: Hex };
  contenthash?: Hex;
  contenthashError?: { code: number; message: string; data?: Hex };
  rawContenthashResult?: Hex;
  onCall?: (method: string, params: unknown[]) => void;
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
    options.onCall?.(body.method, body.params);

    if (body.method === "eth_chainId") {
      return json({ jsonrpc: "2.0", id: body.id, result: options.chainId ?? "0x1" });
    }
    if (body.method === "eth_getBlockByNumber") {
      assert.deepEqual(body.params, ["safe", false]);
      return json({
        jsonrpc: "2.0",
        id: body.id,
        result:
          options.safeBlock === undefined
            ? { number: SAFE_BLOCK_NUMBER, hash: SAFE_BLOCK_HASH }
            : options.safeBlock,
      });
    }
    if (body.method === "eth_call") {
      const [callObj, blockParam] = body.params as [{ to: string; data: Hex }, unknown];
      assert.deepEqual(blockParam, {
        blockHash: options.safeBlock?.hash ?? SAFE_BLOCK_HASH,
        requireCanonical: true,
      });
      if (callObj.to.toLowerCase() === ENS_REGISTRY) {
        if (options.resolverError) {
          return json({ jsonrpc: "2.0", id: body.id, error: options.resolverError });
        }
        return json({
          jsonrpc: "2.0",
          id: body.id,
          result: encodeAbiParameters(
            [{ type: "address" }],
            [options.resolver ?? RESOLVER_ADDRESS],
          ),
        });
      }
      if (callObj.to.toLowerCase() === (options.resolver ?? RESOLVER_ADDRESS).toLowerCase()) {
        if (options.contenthashError) {
          return json({ jsonrpc: "2.0", id: body.id, error: options.contenthashError });
        }
        if (options.rawContenthashResult !== undefined) {
          return json({ jsonrpc: "2.0", id: body.id, result: options.rawContenthashResult });
        }
        return json({
          jsonrpc: "2.0",
          id: body.id,
          result: encodeAbiParameters([{ type: "bytes" }], [options.contenthash ?? "0x"]),
        });
      }
    }
    throw new Error(`unexpected rpc method ${body.method}`);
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
        onCall: (method, params) => {
          if (method === "eth_call") {
            const [callObj] = params as [{ to: string; data: Hex }];
            ethCalls.push({ to: callObj.to.toLowerCase(), data: callObj.data });
          }
        },
      }),
    }),
  );

  assert.equal(found, "found");
  assert.deepEqual(ethCalls, [
    {
      to: ENS_REGISTRY,
      data: encodeFunctionData({ abi: REGISTRY_ABI, functionName: "resolver", args: [expectedNode] }),
    },
    {
      to: RESOLVER_ADDRESS,
      data: encodeFunctionData({ abi: RESOLVER_ABI, functionName: "contenthash", args: [expectedNode] }),
    },
  ]);

  assert.equal(
    await checkEnsContent(
      baseInput({
        fetcher: createEnsRpcMock({ resolver: "0x0000000000000000000000000000000000000000" }),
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
    contenthashError: {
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
    () => checkEnsContent(baseInput({ fetcher: createEnsRpcMock({ rawContenthashResult: "0x" }) })),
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
            contenthashError: {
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
            contenthashError: {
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
            resolverError: {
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
