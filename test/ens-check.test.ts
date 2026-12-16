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

const PARENT_EXTENDED_RESOLVER = "0x3071ad643ce4ed8b3d67b289845b45db82b068a4";
const ERC165_ABI = parseAbi([
  "function supportsInterface(bytes4 interfaceID) view returns (bool)",
]);
const EXTENDED_RESOLVER_ABI = parseAbi([
  "function resolve(bytes name, bytes data) view returns (bytes)",
]);

function dnsEncode(name: string): Hex {
  const enc = new TextEncoder();
  const labels = name.split(".").map((l) => enc.encode(l));
  const out = new Uint8Array(labels.reduce((n, b) => n + 1 + b.byteLength, 1));
  let offset = 0;
  for (const label of labels) {
    out[offset] = label.byteLength;
    out.set(label, offset + 1);
    offset += 1 + label.byteLength;
  }
  out[offset] = 0;
  return toHex(out);
}

function createEnsip10RpcMock(options: {
  resolversByNode: Record<string, Hex>;
  supportsExtended?: boolean | "empty";
  supportsError?: { code: number; message: string; data?: Hex };
  extendedContenthash?: Hex;
  rawExtendedResult?: Hex;
  extendedOuterBytes?: Hex;
  extendedError?: { code: number; message: string; data?: Hex };
  onCall?: (to: string, data: Hex) => void;
}): typeof fetch {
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
    if (body.method === "eth_chainId") {
      return json({ jsonrpc: "2.0", id: body.id, result: "0x1" });
    }
    if (body.method === "eth_getBlockByNumber") {
      assert.deepEqual(body.params, ["safe", false]);
      return json({
        jsonrpc: "2.0",
        id: body.id,
        result: { number: SAFE_BLOCK_NUMBER, hash: SAFE_BLOCK_HASH },
      });
    }
    if (body.method === "eth_call") {
      const [callObj, blockParam] = body.params as [{ to: string; data: Hex }, unknown];
      assert.deepEqual(blockParam, {
        blockHash: SAFE_BLOCK_HASH,
        requireCanonical: true,
      });
      const to = callObj.to.toLowerCase();
      options.onCall?.(to, callObj.data);
      if (to === ENS_REGISTRY) {
        const queriedNode = ("0x" + callObj.data.slice(10)).toLowerCase();
        const addr =
          options.resolversByNode[queriedNode] ??
          "0x0000000000000000000000000000000000000000";
        return json({
          jsonrpc: "2.0",
          id: body.id,
          result: encodeAbiParameters([{ type: "address" }], [addr]),
        });
      }
      if (callObj.data.toLowerCase().startsWith("0x01ffc9a7")) {
        if (options.supportsError) {
          return json({ jsonrpc: "2.0", id: body.id, error: options.supportsError });
        }
        if (options.supportsExtended === "empty") {
          return json({ jsonrpc: "2.0", id: body.id, result: "0x" });
        }
        return json({
          jsonrpc: "2.0",
          id: body.id,
          result: encodeAbiParameters(
            [{ type: "bool" }],
            [options.supportsExtended ?? true],
          ),
        });
      }
      if (callObj.data.toLowerCase().startsWith("0x9061b923")) {
        if (options.extendedError) {
          return json({ jsonrpc: "2.0", id: body.id, error: options.extendedError });
        }
        if (options.rawExtendedResult !== undefined) {
          return json({ jsonrpc: "2.0", id: body.id, result: options.rawExtendedResult });
        }
        const inner =
          options.extendedOuterBytes ??
          encodeAbiParameters([{ type: "bytes" }], [options.extendedContenthash ?? "0x"]);
        return json({
          jsonrpc: "2.0",
          id: body.id,
          result: encodeAbiParameters([{ type: "bytes" }], [inner]),
        });
      }
    }
    throw new Error(`unexpected rpc method ${body.method}`);
  };
}

test("checkEnsContent resolves absent leaf via nearest ENSIP-10 parent extended resolver at same canonical safe block", async () => {
  const leafName = "community-alpha.eth";
  const leafNode = namehash(leafName);
  const ethNode = namehash("eth");
  const calls: Array<{ to: string; data: Hex }> = [];

  const found = await checkEnsContent(
    baseInput({
      ens: "Community-Alpha.eth",
      fetcher: createEnsip10RpcMock({
        resolversByNode: {
          [ethNode.toLowerCase()]: PARENT_EXTENDED_RESOLVER,
        },
        extendedContenthash: KEY_A.contenthash,
        onCall: (to, data) => calls.push({ to, data }),
      }),
    }),
  );

  assert.equal(found, "found");
  const expectedContenthashCall = encodeFunctionData({
    abi: RESOLVER_ABI,
    functionName: "contenthash",
    args: [leafNode],
  });
  assert.deepEqual(calls, [
    {
      to: ENS_REGISTRY,
      data: encodeFunctionData({ abi: REGISTRY_ABI, functionName: "resolver", args: [leafNode] }),
    },
    {
      to: ENS_REGISTRY,
      data: encodeFunctionData({ abi: REGISTRY_ABI, functionName: "resolver", args: [ethNode] }),
    },
    {
      to: PARENT_EXTENDED_RESOLVER,
      data: encodeFunctionData({ abi: ERC165_ABI, functionName: "supportsInterface", args: ["0x9061b923"] }),
    },
    {
      to: PARENT_EXTENDED_RESOLVER,
      data: encodeFunctionData({
        abi: EXTENDED_RESOLVER_ABI,
        functionName: "resolve",
        args: [dnsEncode(leafName), expectedContenthashCall],
      }),
    },
  ]);

  // 3LD stops at nearest non-zero parent without walking to .eth
  const subName = "sub.community-alpha.eth";
  const subNode = namehash(subName);
  const nearestResolver = "0x1111111111111111111111111111111111111111";
  const subCalls: Array<{ to: string; data: Hex }> = [];
  const subFound = await checkEnsContent(
    baseInput({
      ens: subName,
      fetcher: createEnsip10RpcMock({
        resolversByNode: {
          [leafNode.toLowerCase()]: nearestResolver,
          [ethNode.toLowerCase()]: PARENT_EXTENDED_RESOLVER,
        },
        extendedContenthash: KEY_A.contenthash,
        onCall: (to, data) => subCalls.push({ to, data }),
      }),
    }),
  );
  assert.equal(subFound, "found");
  assert.equal(subCalls.length, 4);
  assert.equal(subCalls[0].to, ENS_REGISTRY);
  assert.equal(subCalls[1].to, ENS_REGISTRY);
  assert.equal(subCalls[2].to, nearestResolver);
  assert.equal(subCalls[3].to, nearestResolver);
  assert.equal(
    subCalls[3].data,
    encodeFunctionData({
      abi: EXTENDED_RESOLVER_ABI,
      functionName: "resolve",
      args: [
        dnsEncode(subName),
        encodeFunctionData({ abi: RESOLVER_ABI, functionName: "contenthash", args: [subNode] }),
      ],
    }),
  );

  // Absent leaf + parent extended resolver with wrong record -> elsewhere
  assert.equal(
    await checkEnsContent(
      baseInput({
        ens: leafName,
        fetcher: createEnsip10RpcMock({
          resolversByNode: { [ethNode.toLowerCase()]: PARENT_EXTENDED_RESOLVER },
          extendedContenthash: KEY_B.contenthash,
        }),
      }),
    ),
    "elsewhere",
  );

  // Absent leaf + no resolver anywhere -> missing
  assert.equal(
    await checkEnsContent(
      baseInput({
        ens: subName,
        fetcher: createEnsip10RpcMock({ resolversByNode: {} }),
      }),
    ),
    "missing",
  );

  // Absent leaf + nearest parent does not support 0x9061b923 -> missing (no walk past nearest)
  assert.equal(
    await checkEnsContent(
      baseInput({
        ens: subName,
        fetcher: createEnsip10RpcMock({
          resolversByNode: {
            [leafNode.toLowerCase()]: nearestResolver,
            [ethNode.toLowerCase()]: PARENT_EXTENDED_RESOLVER,
          },
          supportsExtended: false,
        }),
      }),
    ),
    "missing",
  );
  assert.equal(
    await checkEnsContent(
      baseInput({
        ens: leafName,
        fetcher: createEnsip10RpcMock({
          resolversByNode: { [ethNode.toLowerCase()]: PARENT_EXTENDED_RESOLVER },
          supportsExtended: "empty",
        }),
      }),
    ),
    "missing",
  );

  // Absent leaf + extended resolver returns empty outer or empty inner contenthash -> missing
  assert.equal(
    await checkEnsContent(
      baseInput({
        ens: leafName,
        fetcher: createEnsip10RpcMock({
          resolversByNode: { [ethNode.toLowerCase()]: PARENT_EXTENDED_RESOLVER },
          extendedOuterBytes: "0x",
        }),
      }),
    ),
    "missing",
  );
  assert.equal(
    await checkEnsContent(
      baseInput({
        ens: leafName,
        fetcher: createEnsip10RpcMock({
          resolversByNode: { [ethNode.toLowerCase()]: PARENT_EXTENDED_RESOLVER },
          extendedContenthash: "0x",
        }),
      }),
    ),
    "missing",
  );

  // Extended resolver OffchainLookup fails closed with ens_ccip_not_supported and zero gateway calls
  const ccipUrls: string[] = [];
  const ccipParentMock = createEnsip10RpcMock({
    resolversByNode: { [ethNode.toLowerCase()]: PARENT_EXTENDED_RESOLVER },
    extendedError: {
      code: 3,
      message: "execution reverted: OffchainLookup",
      data: ("0x556f1830" + "00".repeat(64)) as Hex,
    },
  });
  await assert.rejects(
    () =>
      checkEnsContent(
        baseInput({
          ens: leafName,
          fetcher: async (input, init) => {
            ccipUrls.push(input instanceof Request ? input.url : String(input));
            return ccipParentMock(input, init);
          },
        }),
      ),
    /ens_ccip_not_supported/,
  );
  assert.equal(ccipUrls.every((u) => u === RPC_URL), true);

  // Malformed extended resolver output fails closed with ens_resolver_invalid_response
  await assert.rejects(
    () =>
      checkEnsContent(
        baseInput({
          ens: leafName,
          fetcher: createEnsip10RpcMock({
            resolversByNode: { [ethNode.toLowerCase()]: PARENT_EXTENDED_RESOLVER },
            rawExtendedResult: "0x",
          }),
        }),
      ),
    /ens_resolver_invalid_response/,
  );
});
