import { BaseError, ContractFunctionRevertedError, type PublicClient } from "viem";
import { canonical, CommunityError, hashJson, insist } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import type { IpfsTransport, PublicIpfsCache } from "../packages/community/ipfs.ts";
import { parseWeb2ProfileDocument } from "../packages/community/web2-directory.ts";
import { readWeb2Community } from "../packages/community/web2-directory-reader.ts";
import { recoverableWeb2Registration } from "../packages/community-setup/linux-web2-profile.ts";
import { web2ApplicationOriginal } from "./application-native-readback.ts";
import { installedRegistration } from "./installed-registration.ts";
import { isWeb2Deployment, type CommunityDeploymentProfile } from "./community-deployment-profile.ts";
import { requirePrivateKaraoke, requirePrivateStudy } from "./community-private-practice.ts";
import type { PrivatePracticeProfile } from "./community-private-practice-profile.ts";
import type { StudyEnv } from "./study-community.ts";

type InstalledEnv = Parameters<typeof web2ApplicationOriginal>[0] & StudyEnv;

/** Whether a safe read failed only because safe does not hold this community
 * yet. Every other failure is a fault that a newer block must not hide. */
export function notYetSafe(error: unknown) {
  const reverted = error instanceof BaseError
    ? error.walk((part) => part instanceof ContractFunctionRevertedError) : null;
  return (reverted instanceof ContractFunctionRevertedError &&
      reverted.data?.errorName === "UnknownCommunity") ||
    (error instanceof CommunityError &&
      ["directory_not_confirmed", "configuration_history_missing"].includes(error.code));
}

/** The configuration of a first installation that is in a block, but not yet
 * in a safe one: the registration or the first activation. It must be the one
 * the owner signed for this server. Undefined once safe has reached it, for a
 * later generation, and for anything that differs. */
export async function includedWeb2Configuration(input: {
  env: InstalledEnv;
  deployment: CommunityDeploymentProfile;
  client: PublicClient;
  transport: IpfsTransport;
  cache: PublicIpfsCache;
  privatePractice: PrivatePracticeProfile | null;
  dancePolicy(config: CommunityConfig): unknown;
}) {
  const { env, deployment, client, privatePractice } = input;
  if (!isWeb2Deployment(deployment) || !env.NATIVE_APPLICATION_ORIGINAL_JSON || env.NATIVE_APPLICATION_UPGRADE_JSON) return;
  const plan = (await web2ApplicationOriginal(env)).record.body;
  if (plan.generation !== 1) return;
  const registration = plan.enrollment, profile = parseWeb2ProfileDocument(deployment.directoryProfile);
  const evidence = registration.schema === "pirate.linux-web2-enrollment-evidence/1";
  if (!evidence && (registration.schema !== "pirate.linux-web2-installation-authorization/1" ||
      !recoverableWeb2Registration(plan.draft))) return;
  // The anchor only narrows the search. The reader proves revision one again.
  const anchor = await installedRegistration(client, profile, plan);
  /** Whether the registration has left the block that the signed plan names. */
  const moved = registration.schema === "pirate.linux-web2-enrollment-evidence/1" &&
    anchor?.blockHash !== registration.registrationBlockHash;
  const observed = await readWeb2Community(
    client, profile,
    { now: () => BigInt(Math.floor(Date.now() / 1000)),
      maxSafeBlockAgeSeconds: BigInt(deployment.freshness.maxSafeBlockAgeSeconds) },
    input.transport, input.cache, undefined, "latest", anchor,
  );
  if (observed.eligibility.status !== "available") return;
  const { config, history, configurationEvidence: { log } } = observed;
  const approved = plan.draft.configuration;
  if (!history[0] || approved.configurationRevision !== 1 ||
      canonical(history[0]) !== canonical(approved)) return;
  if (config.configurationRevision === 1) {
    if (history.length !== 1 || log.args.revision !== 1n ||
        log.args.uri !== plan.draft.enrollment.configurationUri) return;
  } else {
    if (config.configurationRevision !== 2 || history.length !== 2 ||
        log.args.revision !== 2n || !privatePractice ||
        canonical(config) !== canonical({ ...approved, configurationRevision: 2,
          learningRecords: config.learningRecords })) return;
    if (privatePractice.activities.study) requirePrivateStudy(env, config, privatePractice);
    if (privatePractice.activities.karaoke) requirePrivateKaraoke(env, config, privatePractice);
    const dance = privatePractice.activities.dance;
    if (dance) {
      const policy = input.dancePolicy(config);
      insist(policy && dance.kind === "private-v2" && hashJson(policy) === dance.policyHash,
        "dance_private_v2_runtime_required", 503);
    }
  }
  const stable = await client.getBlock({ blockTag: "safe" });
  if (typeof stable.number !== "bigint" || log.blockNumber <= stable.number) return;
  return { plan, config, log, observed, moved };
}
