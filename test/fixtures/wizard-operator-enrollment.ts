// A registration plan and its enrollment approval, built by the stock code from
// public fixture values. Nothing here reaches a network or a real chain.
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { checkedHostedPreparation } from "../../packages/community-setup/hosted-enrollment-client.ts";
import { canonical, hashText } from "../../packages/community/common.ts";
import {
  enrollmentTypedData,
  policyHash,
  type Enrollment,
  type HostedPolicy,
} from "../../packages/community/hosted-enrollment.ts";
import { preparePin } from "../../packages/community/ipfs.ts";
import { prepareWeb2Registration } from "../../packages/community/web2-registration-chain.ts";
import { web2DirectoryFixture } from "./web2-directory.ts";

/** A public test key. It must never hold funds. */
export const registrar = privateKeyToAccount(`0x${"22".repeat(32)}`);

export async function enrollmentPlan(identity: { controller: Hex; publisher: Hex }, site?: { name: string; origin: string }) {
  const chain = await web2DirectoryFixture(1, "", undefined, { chainId: 6343, ...identity });
  const config = site ? { ...chain.config, app: { label: site.name, origin: site.origin },
    feed: { ...chain.config.feed, endpoint: site.origin + "/api/feed" } } : chain.config;
  const { communityId: _id, communityKey: _key, installationId: _installation, ...deployment } = chain.profile;
  const policy: HostedPolicy = {
    schema: "pirate.hosted-enrollment-policy/1", pilotId: "fixture", serviceOrigin: "https://hosted.example", deployment,
    registrar: registrar.address.toLowerCase() as Hex, funder: `0x${"7".repeat(40)}`, registrarRevision: "1",
    noticeSha256: hashText("Fixture notice"), inviteMaxSeconds: 3_600, challengeSeconds: 3_600, maxSafeBlockAgeSeconds: 600,
    broadcastRetrySeconds: 10, maxBroadcastAttempts: 1, registrationGas: "100000", topupGas: "21000",
    maxFeePerGas: "2", maxPriorityFeePerGas: "1", extraFeeCeiling: "0", extraFeeField: "none",
    globalCeiling: "1000000", communityCeiling: "1000000", recipientCeiling: "0",
    controllerInitialWei: "0", publisherInitialWei: "0",
  };
  const pin = await preparePin(new TextEncoder().encode(canonical(config)), "application/json");
  const plan = prepareWeb2Registration(chain.profile, config, pin.uri, policy.registrar, 1n);
  return { chain, config, policy, plan, id: hashText("hosted-enrollment:" + plan.commitment) };
}
type Planned = Awaited<ReturnType<typeof enrollmentPlan>>;

export const enrollmentOf = ({ policy, plan, id }: Planned, expiresAt: number): Enrollment => ({
  schema: "pirate.hosted-enrollment/1", id, inviteId: null, allowanceId: null, expiresAt,
  policyHash: policyHash(policy), noticeSha256: policy.noticeSha256, plan,
});

/** The approval as the setup page receives it, after the stock client has checked the whole message. */
export function stockChallenge(planned: Planned, expiresAt: number): Record<string, any> {
  const typedData = JSON.parse(JSON.stringify(enrollmentTypedData(enrollmentOf(planned, expiresAt)),
    (_key, value) => typeof value === "bigint" ? String(value) : value));
  return checkedHostedPreparation({ schema: "pirate.hosted-enrollment/1", enrollmentId: planned.id, expiresAt, typedData },
    planned.plan, planned.policy, expiresAt - planned.policy.challengeSeconds).typedData as Record<string, any>;
}
