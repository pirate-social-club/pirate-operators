// How many rounds a proof waits for, that the last looks stay last, and that
// asking together changed no refusal. Real registration and authorization on
// Anvil; single answers are replaced to make each of them fail.
import assert from "node:assert/strict";
import test from "node:test";
import { TransactionReceiptNotFoundError, type PublicClient } from "viem";
import { CommunityError, hashJson } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import type { SignedOwnerAuthorization } from "../packages/community/owner-authorization-typed-data.ts";
import { verifyOwnerTypedAuthorization } from "../packages/community/owner-authorization-verifier.ts";
import { safeViews } from "../packages/community/safe-view.ts";
import { observeWeb2Registration } from "../packages/community/web2-registration-chain.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

type Answer = (method: string, input: any, real: () => Promise<any>) => Promise<any>;
/** Counts a round whenever a question is asked while none is open. */
function counted(client: PublicClient, answer: Answer = (_m, _i, real) => real()) {
  const log: string[] = [], state = { open: 0, rounds: 0 };
  const track = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    if (state.open++ === 0) state.rounds++;
    log.push(name);
    // Every answer takes long enough for its neighbours to be asked first.
    try { const value = await run(); await new Promise((r) => setTimeout(r, 40)); return value; }
    finally { state.open--; }
  };
  const proxy = new Proxy(client, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      const method = String(key);
      return (input: any) => track(method, () => answer(method, input, () => value.call(target, input)));
    },
  });
  return { client: proxy, log, state, track };
}

test("proofs ask in few rounds, keep their last looks and refuse as before", { timeout: 180000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, localStorage: true });
  t.after(f.close);
  const unhandled: unknown[] = [], note = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", note);
  t.after(() => process.off("unhandledRejection", note));
  const { original } = f.chain, chain = f.chain.client as unknown as PublicClient;
  await f.chain.rpc("evm_mine", []);
  const registration = async (answer?: Answer) => {
    const c = counted(chain, answer);
    const result = await observeWeb2Registration(c.client, original).then((r) => r.status as string, (e: Error) => e.message);
    return { result, rounds: c.state.rounds, log: c.log };
  };
  const missing = () => new TransactionReceiptNotFoundError({ hash: original.transactionHash });
  const fail = (text: string) => { throw new Error(text); };

  await t.test("a registration is proved in three rounds and ends with both blocks", async () => {
    const seen = await registration();
    assert.equal(seen.result, "consumed");
    assert.equal(seen.rounds, 3);
    assert.deepEqual(seen.log.slice(-2), ["getBlock", "getBlock"]);
  });
  await t.test("each refusal keeps its reason, also when a neighbour fails with it", async () => {
    const cases: Array<[string, Answer, string]> = [
      ["wrong chain before anything else", async (m) => m === "getChainId" ? 1 : fail(m), "wrong_application_chain"],
      ["chain unreachable before anything else", async (m) => fail(m), "getChainId"],
      ["no receipt is pending", async (m, _i, real) => m === "getTransactionReceipt" ? Promise.reject(missing()) : real(), "pending"],
      ["no receipt is pending although the head fails", async (m, _i, real) =>
        m === "getTransactionReceipt" ? Promise.reject(missing()) : m === "getBlock" ? fail("head") : real(), "pending"],
      ["a failed receipt before a failed head", async (m, _i, real) => m === "getChainId" ? real() : fail(m), "getTransactionReceipt"],
      ["a failed head", async (m, i, real) => m === "getBlock" && i.blockTag ? fail("head") : real(), "head"],
      ["a failed block before failed code", async (m, i, real) =>
        (m === "getBlock" && !i.blockTag) || m === "getCode" ? fail(m) : real(), "getBlock"],
      ["failed code", async (m, _i, real) => m === "getCode" ? fail(m) : real(), "getCode"],
      ["other code", async (m, _i, real) => m === "getCode" ? "0x00" : real(), "directory_receipt_authentication_failed"],
      ["a receipt above the head is pending", async (m, i, real) =>
        m === "getBlock" && i.blockTag ? { ...await real(), number: 0n } : real(), "pending"],
    ];
    for (const [name, answer, expected] of cases) assert.equal((await registration(answer)).result, expected, name);
  });
  await t.test("a block replaced at the last look refuses", async () => {
    let blocks = 0;
    const honest = (await registration()).log.filter((m) => m === "getBlock").length;
    const seen = await registration(async (m, _i, real) => {
      const value = await real();
      return m === "getBlock" && ++blocks > honest - 2 ? { ...value, hash: `0x${"9".repeat(64)}` } : value;
    });
    assert.equal(seen.result, "directory_chain_reorganized");
  });

  const { env, deployment } = f.application, config = f.application.configuration() as CommunityConfig,
    record = JSON.parse(env.OWNER_AUTHORIZATION_JSON!) as SignedOwnerAuthorization;
  const scope = { communityId: config.communityId, configuration: hashJson(deployment.directoryProfile), endpoint: deployment.rpcUrl };
  const owner = async (shared: boolean, current: () => Promise<CommunityConfig>, answer?: Answer) => {
    const c = counted(chain, answer);
    const result = await verifyOwnerTypedAuthorization(record, config, {
      client: c.client, now: () => Math.floor(Date.now() / 1000), maxSafeBlockAgeSeconds: 600n,
      currentConfiguration: () => c.track("configuration", current),
      ...(shared ? { view: { views: safeViews(), scope } } : {}),
    }).then(() => "valid", (e: unknown) => e instanceof CommunityError ? e.message : String(e));
    return { result, rounds: c.state.rounds, log: c.log };
  };
  await t.test("before an effect the configuration is the last look; a plan asks beside the signature", async () => {
    const live = await owner(false, async () => config), planned = await owner(true, async () => config);
    assert.equal(live.result, "valid");
    assert.equal(planned.result, "valid");
    assert.equal(live.log.at(-1), "configuration", "nothing is asked after the live configuration");
    assert.ok(planned.log.indexOf("configuration") < planned.log.length - 1);
    assert.equal(planned.rounds, live.rounds - 1);
  });
  await t.test("both refuse a changed configuration, and an earlier failure keeps its reason", async () => {
    const changed = async () => ({ ...config, configurationRevision: config.configurationRevision + 1 }) as CommunityConfig;
    for (const shared of [false, true]) {
      assert.equal((await owner(shared, changed)).result, "owner_authorization_authority_changed");
      const both = await owner(shared, async () => fail("configuration"), async (m, i, real) =>
        m === "getBlock" && i.blockNumber !== undefined ? { ...await real(), hash: `0x${"9".repeat(64)}` } : real());
      assert.equal(both.result, "owner_authorization_chain_reorganized");
      assert.equal((await owner(shared, async () => fail("configuration"))).result, "owner_authorization_verification_unavailable");
    }
  });
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(unhandled, [], "no failure is left without an owner");
});
