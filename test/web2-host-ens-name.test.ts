// An ENS name in the choices is read once before anything is signed. Ways this can fail:
// 1. A name that already has an IPNS key gets a second one.
// 2. An RPC that does not answer counts as "no key", or blocks the whole site.
// 3. Content that is not IPNS stops setup, although only the owner can change it.
// 4. Two sites in one Filebase account share a key label.
import assert from "node:assert/strict";
import test from "node:test";
import { base36 } from "multiformats/bases/base36";
import { CID } from "multiformats/cid";
import { create as createDigest } from "multiformats/hashes/digest";
import { encodeAbiParameters, encodeErrorResult, parseAbi, toHex, type Hex } from "viem";
import { encodeIpnsContenthash } from "../apps/community-wizard/server/ens-contenthash.ts";
import { readEnsContent } from "../apps/community-wizard/server/ens-listener.ts";
import { DEFAULT_ENS_RPC_URL, hostEnsName, siteKeyLabel } from "../deploy/linux/web2-host-ens-name.ts";

const key = (seed: number) =>
  CID.createV1(0x72, createDigest(0, Uint8Array.from([8, 1, 18, 32, ...Array(32).fill(seed)]))).toString(base36);
const request = { installationId: "a-community-example", ensName: "community-test.eth" };
const UNIVERSAL_RESOLVER = "0xeeeeeeee14d718c2b47d9923deab1335e144eeee";
const RESOLVER = "0x231b0ee14048e9dccd1d247744d114a4eb5e8e63";
// How ENS says that this one name has no resolver.
const NOT_FOUND = encodeErrorResult({ abi: parseAbi(["error ResolverNotFound(bytes name)"]), errorName: "ResolverNotFound",
  args: [toHex(Uint8Array.from([...request.ensName.split(".").flatMap(label => [label.length, ...new TextEncoder().encode(label)]), 0]))] });

/** The real reader over a stand-in RPC. Null is a name without a resolver. */
function reader(contenthash: Hex | null, chain = "0x1") {
  const urls: string[] = [];
  const read: typeof readEnsContent = (input) => readEnsContent({ ...input, fetcher: async (raw, init) => {
    const call = new Request(raw, init), { id, method, params } = await call.json() as { id: number; method: string; params: [{ to: string }] };
    urls.push(call.url);
    if (method === "eth_chainId") return Response.json({ jsonrpc: "2.0", id, result: chain });
    if (method === "eth_getBlockByNumber")
      return Response.json({ jsonrpc: "2.0", id, result: { number: "0x14d2000", hash: "0x" + "ab".repeat(32) } });
    assert.equal(params[0].to.toLowerCase(), UNIVERSAL_RESOLVER);
    if (contenthash === null)
      return Response.json({ jsonrpc: "2.0", id, error: { code: 3, message: "execution reverted", data: NOT_FOUND } });
    return Response.json({ jsonrpc: "2.0", id, result: encodeAbiParameters([{ type: "bytes" }, { type: "address" }],
      [encodeAbiParameters([{ type: "bytes" }], [contenthash]), RESOLVER]) });
  } });
  return { read, urls };
}

test("a name without an IPNS key may get the site's own key, whatever else it points to", async () => {
  for (const [contenthash, content] of [[null, "none"], ["0x", "none"], ["0xe30101701220" + "11".repeat(32), "other"]] as const) {
    const { read, urls } = reader(contenthash as Hex | null);
    assert.deepEqual(await hostEnsName(request, read), { state: "ready", ensName: "community-test.eth", content,
      config: { rpcUrl: DEFAULT_ENS_RPC_URL, keyLabel: "pirate-a-community-example", allowCreate: true, ens: "community-test.eth" } });
    assert(urls.length > 0 && urls.every(url => url.startsWith(DEFAULT_ENS_RPC_URL)));
  }
  assert.notEqual(siteKeyLabel("a-community-example"), siteKeyLabel("b-community-example"));
});

test("an existing IPNS key stops setup until the choices name exactly that key, and then none can be created", async () => {
  const { read } = reader(encodeIpnsContenthash(key(7)));
  assert.deepEqual(await hostEnsName(request, read), { state: "key_not_named", ensName: "community-test.eth", ipns: key(7) });
  assert.deepEqual(await hostEnsName({ ...request, ensKey: { label: "my-listener", ipns: key(8) } }, read),
    { state: "key_differs", ensName: "community-test.eth", ipns: key(7) });
  const named = await hostEnsName({ ...request, ensKey: { label: "my-listener", ipns: key(7) }, ensRpcUrl: "https://ens-rpc.example" }, read);
  assert.deepEqual(named, { state: "ready", ensName: "community-test.eth", content: "ipns",
    config: { rpcUrl: "https://ens-rpc.example", keyLabel: "my-listener", expectedIpns: key(7), allowCreate: false, ens: "community-test.eth" } });
  // A key named for a name that has no record yet is still never replaced.
  const unset = await hostEnsName({ ...request, ensKey: { label: "my-listener", ipns: key(7) } }, reader(null).read);
  assert(unset.state === "ready" && !unset.config.allowCreate && unset.config.expectedIpns === key(7));
});

test("no usable answer is reported and never counts as a name without a key", async () => {
  const damaged = encodeIpnsContenthash(key(7)).slice(0, -8) as Hex;
  for (const [read, reason] of [
    [async () => { throw new Error("ens_rpc_unavailable"); }, "ens_rpc_unavailable"],
    [async () => { throw new Error("connect ECONNREFUSED 192.0.2.1"); }, "ens_rpc_unavailable"],
    [reader(null, "0x5").read, "ens_rpc_wrong_chain"],
    [reader(damaged).read, "ens_ipns_invalid"],
  ] as const) assert.deepEqual(await hostEnsName(request, read), { state: "rpc_unavailable", ensName: "community-test.eth", reason });
});
