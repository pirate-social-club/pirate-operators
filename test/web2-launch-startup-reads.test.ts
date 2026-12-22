import assert from "node:assert/strict";
import test from "node:test";
import { launchDiagnostics, startupReads } from "../deploy/linux/web2-launch.ts";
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
