// A Handshake ending may hold digits, such as club.77c. Its community must do
// what club.jazleeuw does, from the choice of the name on.
//
// How this could go wrong, written before the change:
// 1. The name is accepted as a choice and refused later, by setup or the Wizard.
//    (web2-host-setup-hns.test.ts checks the choice in the setup program.)
// 2. The service cannot write the member's sign-in text, or names another host in it.
// 3. A member signs in but cannot comment or vote.
// 4. A viewer cannot sign in to pay for a Live.
// 5. The contract renders another text, so no study result can be published.
// 6. An address or a number passes as a name.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { keccak256, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { normalizeHostname } from "../apps/community-wizard/server/web2-dns-setup.ts";
import { sqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { evaluateProvisioningInputsPreflight } from "../deploy/linux/web2-provisioning-preflight.ts";
import { chain } from "../harness/chain.ts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import { accounts } from "../harness/runtime.ts";
import { normalizeHandshakeName } from "../packages/community-setup/host-names.ts";
import { supportsOrdinarySignIn } from "../packages/community/ordinary-sign-in.ts";
import { digest } from "../packages/protocol/index.ts";
import {
  resultsV4Abi, signInIdV4, signInMessageV4, type SignIn, type SignInV4Context,
} from "../packages/protocol/learning-results-v4.ts";
import { RECORDS_EPOCH_START } from "../packages/protocol/records.ts";
import { readPublicResultsV3 } from "../packages/records/results-v3.ts";
import { completedStudyBundle } from "../packages/study/result-adapter.ts";
import { communityFetch, type CommunityDependencies, type CommunityEnv } from "../services/community-application.ts";
import { learningV4PublicityPolicy } from "../services/learning-policy-v4.ts";
import { livePayerApi } from "../services/live-payer.ts";
import type { SongVerification } from "../services/song-engagement.ts";
import { discussionSite } from "./fixtures/returned-comments.ts";
import { stopChain } from "./payments-fixture.ts";
import { studyResultFixture } from "./study-result-fixture.ts";

const names = ["club.jazleeuw", "club.77c"];

async function signInRow(origin: string) {
  const report = await evaluateProvisioningInputsPreflight({ lifetimes: { bindingPolicyBody: { origin } } },
    { resolveDns: async () => [], fetch: async () => assert.fail("unexpected network") });
  return report.rows.find(row => row.check === "ordinary_sign_in")?.status;
}

for (const name of names) {
  const origin = "https://" + name;

  test(`${name} goes from a chosen name to a member's comment and vote and a payer's sign-in`, async t => {
    assert.equal(normalizeHandshakeName(name), name);
    assert.equal(normalizeHostname(name), name);
    assert.equal(await signInRow(origin), "PASS");

    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    const { config, song, ...site } = await discussionSite(db, origin);
    // The session page also says whether a creator wallet is connected.
    db.exec(await readFile(new URL("../apps/community-wizard/infra/migrations/0004_creator_connection.sql", import.meta.url), "utf8"));
    const { communityId } = config, wallet = privateKeyToAccount(generatePrivateKey());
    const DB = sqliteD1(db) as unknown as D1Database;
    const verify: SongVerification = async scope => ({ ...scope, subject: scope.accountId, expiresAt: Date.now() + 60_000 });
    const env = { DB, COMMUNITY_NAME: "Discussion", SONG_ENGAGEMENT: verify } as CommunityEnv;
    const ports: CommunityDependencies = { ...site.ports, verifyLogin: verifyLoginOffline };
    const call = async (path: string, body?: object, headers = {}) => {
      const response = await communityFetch(new Request(origin + path, body && {
        method: "POST", headers: { origin, "content-type": "application/json", ...headers }, body: JSON.stringify(body),
      } || { headers }), env, ports);
      assert.equal(response.status, 200, path + " " + await response.clone().text());
      return { headers: response.headers, body: await response.json() as Record<string, any> };
    };

    const { body: challenge } = await call("/api/auth/challenge", { address: wallet.address });
    assert.ok(challenge.message.startsWith(name + " wants you to sign in with your Ethereum account:\n" + wallet.address + "\n"));
    assert.ok(challenge.message.includes(`\nURI: ${origin}\n`));
    const verified = await call("/api/auth/verify",
      { id: challenge.id, signature: await wallet.signMessage({ message: challenge.message }) });
    const cookie = verified.headers.get("set-cookie")!.split(";")[0]!;
    const { body: session } = await call("/api/session", undefined, { cookie });
    assert.equal(session.mossAddress, wallet.address.toLowerCase());

    const path = "/api/posts/" + song.postId + "/engagement";
    const act = async (action: object) => (await call(path,
      { communityId, authorId: session.authorId, requestId: crypto.randomUUID(), ...action },
      { cookie, "x-csrf-token": session.csrf })).body;
    const comment = await act({ kind: "comment", parentId: null, body: "From " + name });
    await act({ kind: "vote", commentId: null, vote: "up", version: 0 });
    assert.deepEqual({ ...db.prepare("SELECT id, body FROM song_comments").get() },
      { id: comment.targetId, body: "From " + name });
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM song_votes").get()!.n, 1);

    // The payer of a Live signs a text of its own.
    const payer = async (action: string, body: object) => {
      const response = await livePayerApi(new Request(`${origin}/api/live/payer/live-invite/${"a".repeat(64)}/${action}`, {
        method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body),
      }), DB, { origin, communityId }, (value, status) => Response.json(value, { status }), Date.now,
        async () => "Evening", async () => null);
      assert.equal(response!.status, 200);
      return await response!.json() as Record<string, string>;
    };
    const asked = await payer("challenge", { address: wallet.address });
    assert.ok(asked.message!.startsWith(name + " wants you to sign in"));
    const paid = await payer("verify", { id: asked.id, signature: await wallet.signMessage({ message: asked.message! }) });
    assert.equal(paid.payer, wallet.address.toLowerCase());
  });
}

test("the contract accepts the sign-in and a study result of each name", { timeout: 120_000 }, async t => {
  const evm = await chain(19964);
  t.after(() => stopChain(evm));
  const learner = accounts[5], initial = studyResultFixture(), { communityId } = initial.source;
  const sites: { name: string; contract: Address; context: SignInV4Context }[] = [];
  let now = (await evm.publicClient.getBlock()).timestamp;
  const period = (now - BigInt(RECORDS_EPOCH_START)) / 86400n + 1n;
  for (const name of names) {
    const origin = "https://" + name;
    const contract = await evm.deploy("LearningResultsV4", [accounts[3].address, communityId, learningV4PublicityPolicy, origin]);
    await evm.write(contract, "LearningResultsV4", "setGrader", [accounts[2].address, 2, true], 3);
    await evm.write(contract, "LearningResultsV4", "activatePolicy", [2, digest(initial.policy), "ipfs://local-policy-fixture", period], 3);
    sites.push({ name, contract, context: { origin, chainId: 31337, contract: contract.toLowerCase() as Address,
      communityId, publicationPolicy: learningV4PublicityPolicy } });
  }
  now = BigInt(RECORDS_EPOCH_START) + period * 86400n + 10n;
  await evm.rpc("evm_setNextBlockTimestamp", [Number(now)]);
  await evm.rpc("evm_mine", []);
  const f = studyResultFixture(undefined, Number(now) * 1000);
  const signed = [];
  for (const { name, contract, context } of sites) {
    const signIn: SignIn = { learner: learner.address, nonce: digest(name), issuedAt: now };
    const message = signInMessageV4(context, signIn), id = signInIdV4(context, signIn);
    assert.ok(message.startsWith(name + " wants you to sign in"));
    assert.equal(await evm.publicClient.readContract({ address: contract, abi: resultsV4Abi, functionName: "signInMessage", args: [signIn] }), message);
    await evm.write(contract, "LearningResultsV4", "authorize", [signIn, await learner.signMessage({ message })], 2);
    signed.push({ contract, bundle: completedStudyBundle({ ...f.input,
      enrollment: { id, issuedAt: Number(now), expiresAt: Number(now) + 86400 } }) });
  }
  await evm.rpc("evm_setNextBlockTimestamp", [Number(signed[0]!.bundle.result.completedAt) + 1]);
  await evm.rpc("evm_mine", []);
  for (const { contract, bundle } of signed) {
    await evm.write(contract, "LearningResultsV4", "publish", [bundle.result, bundle.outcomes], 2);
    const results = await readPublicResultsV3({
      rpcUrl: evm.rpcUrl, chainId: 31337, contract, version: 4, communityId, fromBlock: 0n,
      runtimeCodeHash: keccak256((await evm.publicClient.getCode({ address: contract }))!),
      toBlock: await evm.publicClient.getBlockNumber({ cacheTime: 0 }),
      studyManifest: async hash => hash === digest(f.source) ? f.source : undefined,
      authenticateStudy: async source => digest(source) === digest(f.source),
    });
    assert.equal(results.length, 1);
  }
});

test("a number or an address is still no community name", async () => {
  for (const host of ["club.7", "club.77", "club.0x1", "club.0xff", "192.0.2", "club", "club.77c.", "-club.77c"]) {
    assert.equal(supportsOrdinarySignIn("https://" + host), false, host);
    assert.notEqual(await signInRow("https://" + host), "PASS", host);
  }
});
