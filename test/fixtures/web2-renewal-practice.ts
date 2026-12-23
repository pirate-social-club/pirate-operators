import { join } from "node:path";
import { keccak256, stringToHex, type Address } from "viem";
import { hashText, canonical } from "../../packages/community/common.ts";
import { danceSourceHash } from "../../packages/dance-chain/v2/wire.ts";
import { DANCE_PRIVATE_MEDIA_POLICY } from "../../packages/dance/contracts.ts";
import type { Web2PrivatePracticePolicySelection } from "../../deploy/linux/web2-private-practice-release.ts";
import type { LinuxWeb2Draft } from "../../packages/community-setup/linux-web2-profile.ts";

export function renewalPractice(
  draft: LinuxWeb2Draft,
  stateBase: string,
  withDance = true,
) {
  const {
    directory,
    postsContract: posts,
    controller,
    publisher,
  } = draft.configuration;
  const communityId = draft.enrollment.communityId;
  const dirCodeHash = hashText("directory"),
    postsCodeHash = hashText("posts");
  const learningAddr = "0x4444444444444444444444444444444444444444" as Address;
  const danceAddr = "0x5555555555555555555555555555555555555555" as Address;
  const captureAddr = "0x6666666666666666666666666666666666666666" as Address;
  const template: Web2PrivatePracticePolicySelection = {
    schema: "pirate.web2-private-practice-policy/1",
    learning: {
      study: true,
      karaoke: true,
      contract: learningAddr,
      releaseHash: hashText("practice release"),
      speechAdmission: {
        keyGeneration: "gen-1",
        dailyUnits: 50,
        websiteStudyReservedUnits: 10,
        telegramTrialUnits: 0,
      },
      speechBudget: { service: "operator", className: "SpeechBudget" },
      karaokeOperator: {
        service: "operator",
        stateRoot: join(stateBase, "operator"),
        address: controller,
        issuerAddress: publisher,
        communityAddress: controller,
        paymentChainId: 6343,
        signatureChainId: 6343,
        paymentToken: "0x0000000000000000000000000000000000000001" as Address,
        rpcUrl: draft.deployment.rpcUrl,
        signerKeyFile: join(stateBase, "karaoke.key"),
        operatorKeyFile: join(stateBase, "operator.key"),
        quoteValidFrom: 1_700_000_000,
        quoteValidUntil: 2_000_000_000,
      },
    },
    dance: {
      policy: {
        version: "pirate.dance-private-policy/2",
        configurationRevision: 2,
        rulesEpoch: 0,
        mediaEpoch: 0,
        captureTtlMs: 600_000,
        consent: {
          version: "private-review-v2",
          termsHash: hashText("Private practice and review terms."),
          publicityPolicyHash: hashText("unit-publicity/2"),
          text: "Private practice and review terms.",
          admission: "admitted",
        },
        rulesDocument: "private-rules-v2",
        rubricText: "Stay on rhythm for the 7-second interval.",
        mediaPolicyDocument: canonical(DANCE_PRIVATE_MEDIA_POLICY),
      },
      source: (() => {
        const domain = {
          chainId: 6343n,
          verifier: danceAddr,
          communityId,
        };
        const pin = {
          directory,
          directoryRuntimeHash: dirCodeHash,
          learningRecords: learningAddr,
          learningRecordsRuntimeHash: hashText("lr-runtime"),
          posts,
          postsRuntimeHash: postsCodeHash,
          executionRule: keccak256(
            stringToHex("directory-current-publisher/1"),
          ),
          deploymentBlock: 10n,
          runtimeCodeHash: hashText("dv-runtime"),
        };
        return {
          schema: "pirate.dance-canonical-source/2" as const,
          domain: { chainId: "6343", verifier: danceAddr, communityId },
          pin: {
            ...pin,
            deploymentBlock: "10",
          },
          sourceHash: danceSourceHash(domain, pin),
          capturePolicy: captureAddr,
          capturePolicyRuntimeHash: hashText("cp-runtime"),
        };
      })(),
      rendererService: "dance-renderer",
      rendererStateRoot: join(stateBase, "dance-renderer"),
      publisherKeyFile: join(stateBase, "dance-pub.key"),
    },
  };
  if (!withDance) delete template.dance;
  return template;
}
