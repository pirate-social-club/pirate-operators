import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import { encodeAbiParameters, encodeEventTopics, keccak256, type PublicClient } from "viem";
import { canonical, hashText } from "../../packages/community/common.ts";
import { preparePin } from "../../packages/community/ipfs.ts";
import { UNREGISTERED_OWNER_POLICY_HASH, UNREGISTERED_OWNER_POLICY_VERSION } from "../../packages/community/owner-policy.ts";
import { postsAbi } from "../../packages/community/post-chain.ts";
import { directoryInstanceId } from "../../packages/community/shared-identity.ts";
import { parseWeb2Configuration } from "../../packages/community/web2-config-manifest.ts";
import { directoryV3Build, web2ProfileDocument } from "../../packages/community/web2-directory.ts";
import type { CommunityDependencies } from "../../services/community-application.ts";

const communityKey = hashText("discussion");
const address = (digit: string) => `0x${digit.repeat(40)}` as const;
const configFor = (origin: string) => parseWeb2Configuration({
  schema: "pirate.community-config/4", chainId: 6343, communityKey, communityId: directoryInstanceId(6343, communityKey),
  installationId: hashText("installation"), configurationRevision: 1, directory: address("1"), postsContract: address("2"),
  controller: address("3"), publisher: address("4"), operatorPayments: address("0"), learningRecords: address("0"),
  app: { label: "Discussion", origin }, feed: { endpoint: origin + "/api/feed", signingKeyId: "fixture" },
  policies: { moderationSigner: address("5"),
    admission: { version: UNREGISTERED_OWNER_POLICY_VERSION, sha256: UNREGISTERED_OWNER_POLICY_HASH } },
  publisherRevocations: [],
});

// Fixed publication facts only. The application proves the indexed manifests and
// receipts on every request. No wallet, signing, network client or media service.
export async function discussionSite(db: DatabaseSync, origin = "https://discussion.invalid") {
  const config = configFor(origin);
  const migrations = "../../apps/community-wizard/infra/migrations/";
  for (const file of ["0001_setup", "0002_first_song", "0008_karaoke", "0019_community_profiles"])
    db.exec(await readFile(new URL(migrations + file + ".sql", import.meta.url), "utf8"));
  db.exec(await readFile(new URL("../../packages/community/song-engagement.sql", import.meta.url), "utf8"));
  const { communityId, installationId, directory, postsContract, controller, chainId } = config;
  db.prepare("INSERT INTO application_identity VALUES(1,?,?)").run(communityId, origin);
  function session(role: string, wallet: string) {
    const authorId = hashText(role), token = hashText(role + "-session").slice(2), csrf = hashText(role + "-csrf").slice(2);
    db.prepare("INSERT INTO community_accounts VALUES(?,?,1)").run(role, authorId);
    db.prepare("INSERT INTO credential_bindings VALUES(?,?,'moss',6343,?,1)").run(role, role, wallet);
    db.prepare("INSERT INTO community_sessions VALUES(?,?,?,?,?,?,?)")
      .run(hashText(token), communityId, origin, role, role, csrf, Date.now() + 300_000);
    return { authorId, headers: { origin, cookie: "__Host-community_session=" + token,
      "x-csrf-token": csrf, "content-type": "application/json" } };
  }
  const operator = session("operator", controller), member = session("member", address("6")), reader = session("reader", address("7"));
  const { authorId } = operator, { version, sha256 } = config.policies.admission;
  async function publication(title: string, blockNumber: bigint) {
    const postId = hashText(title), blockHash = hashText("block-" + title), transactionHash = hashText("post-" + title);
    const audio = await preparePin(new TextEncoder().encode(title), "audio/mpeg");
    const manifest = canonical({
      schema: "pirate.community-post/3", chainId, postsContract, communityId, postId, authorId, kind: "song",
      revision: 1, configurationRevision: 1, publishedAt: 1, title, language: "und", rating: "general",
      media: [{ role: "audio", ...audio }], registration: { status: "absent", reason: "deferred_for_launch" },
      admission: { policyVersion: version, policySha256: sha256, decision: "publish", rating: "general",
        coverDisplayed: false, evidenceSha256: hashText(title + "-evidence"),
        automatedContent: "deferred", declarationSource: "operator_declared" },
    });
    const { uri, sha256: digest } = await preparePin(new TextEncoder().encode(manifest), "application/json");
    db.prepare("INSERT INTO public_post_revisions VALUES(?,?,1,?,1,?,?,?,?,?,?,0,0)")
      .run(communityId, postId, authorId, uri, digest, manifest, String(blockNumber), blockHash, transactionHash);
    const location = { blockNumber, blockHash, transactionHash };
    const log = { ...location, address: postsContract, logIndex: 0,
      topics: encodeEventTopics({ abi: postsAbi, eventName: "PostRevisionPublished", args: { communityId, postId, authorId } }),
      data: encodeAbiParameters([{ type: "uint8" }, { type: "uint64" }, { type: "uint64" }, { type: "bytes32" },
        { type: "string" }], [0, 1n, 1n, digest, uri]) };
    return { postId, ...location, receipt: { ...location, status: "success", logs: [log] },
      state: { authorId, kind: 0, revision: 1n, configurationRevision: 1n, manifestSha256: digest, manifestURI: uri } };
  }
  const song = await publication("Discussion track", 2n), control = await publication("Other track", 3n);
  const posts = [song, control], code = "0x6000";
  db.prepare("INSERT INTO chain_scan_state VALUES(6343,?,'4',?)").run(postsContract, control.blockHash);
  const client = {
    getChainId: async () => chainId, getBlockNumber: async () => 4n, getCode: async () => code,
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ hash: posts.find(p => p.blockNumber === blockNumber)!.blockHash }),
    getTransactionReceipt: async ({ hash }: { hash: string }) => posts.find(p => p.transactionHash === hash)!.receipt,
    readContract: async ({ functionName, args }: { functionName: string; args: string[] }) =>
      functionName === "directory" ? directory : posts.find(p => p.postId === args[1])!.state,
  } as unknown as PublicClient;
  const profile = { address: postsContract, runtimeCodeHash: keccak256(code), deploymentBlock: 1n };
  const configuration = async () => config;
  const ports: CommunityDependencies = {
    configuration, freshConfiguration: configuration, settledConfiguration: configuration,
    verifyLogin: async () => assert.fail("unexpected login"), creatorHealth: async () => assert.fail("unexpected creator check"),
    publicReads: { client, profile },
    deployment: {
      schema: "pirate.community-deployment/2", origin, name: "Discussion", planId: "fixture", postingPeriod: "1",
      rpcUrl: origin, managedOrigin: origin, ipfsGateways: [], freshness: { maxSafeBlockAgeSeconds: "60" },
      posts: { ...profile, deploymentBlock: "1" },
      directoryProfile: web2ProfileDocument({ schema: "pirate.web2-directory/3", chainId, communityId, communityKey,
        directory, installationId, deploymentBlock: 1n, directoryCodeHash: directoryV3Build.runtimeCodeHash,
        directoryAbiSha256: directoryV3Build.abiSha256, sourceCommit: "a".repeat(40) }),
    },
  };
  return { ports, config, origin, operator, member, reader, song, control };
}
