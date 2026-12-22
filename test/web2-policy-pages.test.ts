import test from "node:test";
import assert from "node:assert/strict";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import {
  directoryV3Build,
  web2ProfileDocument,
} from "../packages/community/web2-directory.ts";
import {
  communityFetch,
  type CommunityDependencies,
  type CommunityEnv,
} from "../services/community-application.ts";
import {
  web2PolicyPage,
  web2Privacy,
  web2Terms,
} from "../services/web2-policy-pages.ts";

test("Web2 /terms and /privacy serve plain editable pages in the community's name without withdrawal promises", async () => {
  const termsResponse = web2PolicyPage("/terms");
  const privacyResponse = web2PolicyPage("/privacy");
  assert.ok(termsResponse);
  assert.ok(privacyResponse);
  assert.equal(web2PolicyPage("/other"), null);
  assert.equal(termsResponse.status, 200);
  assert.equal(privacyResponse.status, 200);
  assert.equal(
    termsResponse.headers.get("Content-Type"),
    "text/plain; charset=utf-8",
  );
  assert.equal(
    privacyResponse.headers.get("Content-Type"),
    "text/plain; charset=utf-8",
  );

  const termsText = await termsResponse.text();
  const privacyText = await privacyResponse.text();
  assert.equal(termsText, web2Terms);
  assert.equal(privacyText, web2Privacy);

  for (const text of [termsText, privacyText]) {
    assert.equal(/\bpirate\b/i.test(text), false);
    assert.match(text, /Dance/);
    assert.match(text, /Study/);
    assert.match(text, /Karaoke/);
  }
  assert.equal(/\bwallet\b/i.test(termsText), false);
  // A member must be able to read that a failed dance is public as well.
  assert.match(privacyText, /the result is public and stays\. It shows your wallet address/);
  assert.match(privacyText, /This is also true when you did not pass\./);
  assert.match(privacyText, /for up to seven days, or until the reviewer decides, and is then deleted/);
  assert.match(termsText, /Signing in does not authorize any payment/);
  assert.match(termsText, /Study and Karaoke results stay with the community/);
  assert.match(privacyText, /It does not include private recordings, transcripts or retry history\./);
  // Said once, in the Dance paragraph.
  assert.equal(/Dance verdicts are public/i.test(privacyText), false);
  assert.match(termsText, /once the operator decides, the Dance verdict is public and permanent\./);
  for (const text of [termsText, privacyText]) assert.equal(/on chain/i.test(text), false);
  assert.equal(/may be corrected or marked invalid/i.test(termsText), false);
  assert.match(termsText, /testnet/i);
  assert.match(privacyText, /ElevenLabs/);
  assert.match(privacyText, /thirty days/i);
  assert.equal(/revoking enrollment/i.test(termsText), false);
});

test("communityFetch serves /terms and /privacy for Web2 deployments and rejects historical V4 policy routes", async () => {
  const communityKey = `0x${"d".repeat(64)}` as const;
  const communityId = directoryInstanceId(6343, communityKey);
  const origin = "https://community.example";
  const deployment = {
    schema: "pirate.community-deployment/2",
    origin,
    name: "Example Community",
    planId: "a".repeat(64),
    postingPeriod: "2026-12",
    rpcUrl: "https://rpc.example",
    ipfsGateways: ["https://ipfs.example"],
    managedOrigin: "https://managed.example",
    directoryProfile: web2ProfileDocument({
      schema: "pirate.web2-directory/3",
      chainId: 6343,
      communityKey,
      installationId: `0x${"e".repeat(64)}`,
      communityId,
      directory: `0x${"1".repeat(40)}`,
      directoryCodeHash: directoryV3Build.runtimeCodeHash,
      directoryAbiSha256: directoryV3Build.abiSha256,
      sourceCommit: "0".repeat(40),
      deploymentBlock: 1n,
    }),
    posts: {
      address: `0x${"3".repeat(40)}`,
      runtimeCodeHash: `0x${"4".repeat(64)}`,
      deploymentBlock: "1",
    },
    freshness: { maxSafeBlockAgeSeconds: "300" },
  };
  const env = {
    COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
  } as unknown as CommunityEnv;
  const ports = {
    configuration: async () => {
      throw Error("unexpected_configuration_read");
    },
    freshConfiguration: async () => {
      throw Error("unexpected_configuration_read");
    },
  } as unknown as CommunityDependencies;

  const terms = await communityFetch(new Request(`${origin}/terms`), env, ports);
  assert.equal(terms.status, 200, await terms.clone().text());
  assert.equal(
    terms.headers.get("content-type"),
    "text/plain; charset=utf-8",
  );
  assert.equal(await terms.text(), web2Terms);

  const privacy = await communityFetch(
    new Request(`${origin}/privacy`),
    env,
    ports,
  );
  assert.equal(privacy.status, 200, await privacy.clone().text());
  assert.equal(
    privacy.headers.get("content-type"),
    "text/plain; charset=utf-8",
  );
  assert.equal(await privacy.text(), web2Privacy);

  const v4Terms = await communityFetch(
    new Request(`${origin}/learning/v4/terms`),
    env,
    ports,
  );
  assert.equal(v4Terms.status, 404);
});
