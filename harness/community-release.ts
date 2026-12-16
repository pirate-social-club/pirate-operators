import "./node-network.ts";
import {
  communityDependencyModules,
  verifyCommunityDependencies,
} from "./community-dependencies.ts";
import { readStudyReleaseSelection } from "./study-release-input.ts";
import { readRewardsReleaseSelection } from "./rewards-release-profile.ts";
import { observeStudyRelease } from "./study-release-observation.ts";
import { observeLearningV4Release } from "./learning-v4-release-observation.ts";
import { observeRewardSuccessors } from "./rewards-successor-observation.ts";
import { megaethReadClient } from "../packages/community/chain.ts";
import { qualifyApplicationPeers } from "./first-song-peers.ts";
import { qualifyRetainedState } from "./published-state.ts";
import { qualifyCommunityConsumer } from "./community-consumer.ts";
import { bindCommunityPublisher } from "./community-credentials.ts";
import { completedCommunityRelease } from "./community-result.ts";
import {
  reviewedPredecessor,
  finishReviewedUpdate,
} from "./reviewed-update.ts";
// Manual staging application upgrade. Dry plan by default; exact reviewed hash
// required for execution. Existing wizard state and resource identities remain.
import { readFile, writeFile, lstat, open, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { privateKeyToAccount } from "viem/accounts";
import { infisicalAuth } from "../apps/community-wizard/server/infisical-auth.ts";
import { operatorEnvironment } from "../apps/community-wizard/server/operator.ts";
import {
  runnerCloudflareToken,
  type RunnerCloudflareTokenPorts,
} from "./cloudflare-runner-token.ts";
import { privateDirectory } from "../apps/community-wizard/server/state.ts";
import { inspectPrivateFiles } from "../apps/community-wizard/server/state-inspection.ts";
import {
  runWithDiagnostics,
  DeploymentFailure,
} from "../apps/community-wizard/server/diagnostics.ts";
import {
  CommunityError,
  insist,
  object,
} from "../packages/community/common.ts";
import { readPublishingReleaseSelection } from "./publishing-release-profile.ts";
import { readLearningV4ReleaseSelection } from "./learning-v4-release-profile.ts";
import {
  communityInventory,
  communityRemoteModules,
  requireIdleCommunity,
} from "./community-inventory.ts";
import {
  communityPackage,
  communityBase,
  communityPrefix,
  communityAccount,
  communityOwned,
} from "./community-package.ts";
import {
  inventoryCommunityState,
  prepareCommunitySuccessor,
  verifyCommunitySuccessor,
} from "./community-state.ts";

import { runCommunityPackageCommand } from "./community-package-custody.ts";
const directory = join(communityBase, "application-service");
async function main() {
  process.umask(0o077);
  const { values } = parseArgs({
      options: {
        execute: { type: "boolean" },
        preflight: { type: "boolean" },
        "write-plan": { type: "boolean" },
        "expected-profile": { type: "string" },
        "reviewed-update": { type: "boolean" },
        "study-profile": { type: "string" },
        "rewards-profile": { type: "string" },
        "publishing-profile": { type: "string" },
        "learning-v4-profile": { type: "string" },
      },
    }),
    study = values["study-profile"]
      ? await readStudyReleaseSelection(values["study-profile"])
      : undefined,
    rewards = values["rewards-profile"]
      ? await readRewardsReleaseSelection(values["rewards-profile"])
      : undefined,
    publishing = values["publishing-profile"]
      ? await readPublishingReleaseSelection(values["publishing-profile"])
      : undefined,
    learningV4 = values["learning-v4-profile"]
      ? await readLearningV4ReleaseSelection(values["learning-v4-profile"])
      : undefined,
    { profile, profileHash, bytes } = await communityPackage(
      study,
      rewards,
      publishing,
      learningV4,
    );
  if (values["write-plan"])
    await writeFile(
      "docs/deployments/first-song-managed-20261105.application-plan.json",
      JSON.stringify({ profileHash, profile }, null, 2) + "\n",
    );
  if (!values.execute && !values.preflight) {
    console.log(JSON.stringify({ profileHash, profile }, null, 2));
    return;
  }
  if (values.execute)
    insist(
      values["expected-profile"] === profileHash,
      "community_profile_not_reviewed",
      409,
    );
  if (study) await observeStudyRelease(megaethReadClient(), study);
  // The reviewed V4 deployment is observed before LEARNING_RESULTS_V4_CONTRACT
  // is bound: runtime code hash, version, community, policy, controller and
  // the publisher's grader roles, at a pinned block.
  if (learningV4)
    await observeLearningV4Release(megaethReadClient(), learningV4);
  const safe = operatorEnvironment(process.env),
    state = profile.stateProtection,
    token = await communityReleaseCloudflareToken(state.projectId, safe),
    cloudEnv = {
      ...safe,
      CLOUDFLARE_ACCOUNT_ID: communityAccount,
      CLOUDFLARE_API_TOKEN: token,
    };
  const inventory = () => communityInventory(cloudEnv);
  const before = await inventory();
  const previousPlan = object(
      JSON.parse(
        await readFile(profile.reviewedUpdate.previousPlanPath, "utf8"),
      ),
    ),
    previousProfile = object(previousPlan.profile);
  insist(
    previousPlan.profileHash === profile.reviewedUpdate.previousProfileHash,
    "community_previous_plan_changed",
    409,
  );
  // Each rewards source this release appends is observed live: code, version,
  // community, the grader's roles and the policies it pins. Sources the
  // deployed predecessor already carries are not re-judged.
  if (rewards?.successors)
    await observeRewardSuccessors(
      megaethReadClient(),
      rewards,
      undefined,
      (object(previousProfile.rewards ?? {}).successors as unknown[]) ?? [],
    );
  const modules = await communityRemoteModules(token);
  insist(
    Object.keys(modules).length === 1 &&
      Object.values(modules).every(
        (h) => h === previousProfile.bundleSha256 || h === profile.bundleSha256,
      ),
    "community_live_source_changed",
    409,
  );
  if (process.env.PIRATE_RELEASE_DEBUG === "1")
    console.error("gate:application-health");
  const live = await fetch(profile.origin + "/health", {
      redirect: "error",
      signal: AbortSignal.timeout(90000),
    }),
    health = object(await live.json());
  insist(
    live.ok &&
      health.planId === profile.planId &&
      health.schema === "pirate.community-application/1" &&
      (health.profileHash === profile.reviewedUpdate.previousProfileHash ||
        health.profileHash === profileHash),
    "community_live_profile_changed",
    409,
  );
  const sdk = await infisicalAuth().client();
  if (process.env.PIRATE_RELEASE_DEBUG === "1")
    console.error("gate:retained-state");
  const get = async (projectId: string, path: string, name: string) => {
    const secret = await sdk.secrets().getSecret({
      projectId,
      environment: "staging",
      secretPath: path,
      secretName: name,
      includeImports: false,
      expandSecretReferences: false,
    });
    insist(secret.secretValue, "community_existing_secret_unavailable", 503);
    return secret.secretValue;
  };
  const password = await get(
    state.projectId,
    state.path,
    "PIRATE_WIZARD_STATE_PASSWORD",
  );
  await verifyCommunitySuccessor(directory, profile, password);
  await reviewedPredecessor(directory, { profile, profileHash });
  await qualifyRetainedState(
    token,
    communityAccount,
    profile.curatedState,
    "application",
    undefined,
    (profile as { ownerPublishing?: { ownerGrant?: unknown } }).ownerPublishing
      ?.ownerGrant,
  );
  await qualifyCommunityConsumer(
    directory,
    password,
    cloudEnv,
    true,
    undefined,
    {
      profileHash,
      policy: profile.reviewedUpdate,
    },
  );
  await qualifyApplicationPeers(profile, values["reviewed-update"] === true);
  if (!values.execute) {
    // The same current package/state binding was authenticated above.
    console.log(
      JSON.stringify(
        {
          profileHash,
          before,
          modules,
          health,
          ownership:
            "authenticated current encrypted resource, Consumer and binding state",
          execution: "not started",
        },
        null,
        2,
      ),
    );
    return;
  }
  await privateDirectory(directory);
  const lockPath = join(directory, "execution.lock"),
    lock = await open(lockPath, "wx", 0o600),
    identity = JSON.stringify({
      pid: process.pid,
      profileHash,
      at: new Date().toISOString(),
    });
  await lock.writeFile(identity);
  await lock.sync();
  try {
    const completed = await completedCommunityRelease(
      directory,
      profile,
      profileHash,
      { inventory: before, modules, health },
      (cwd) => inventoryCommunityState(cwd, password),
    );
    if (completed) {
      console.log(
        JSON.stringify(
          {
            ...completed,
            reconciliation:
              "committed success matches fresh live identities, modules and health; no apply repeated",
          },
          null,
          2,
        ),
      );
      return;
    }
    const active = await prepareCommunitySuccessor(
      directory,
      { profile, profileHash, bytes },
      values["reviewed-update"] === true,
      password,
    );
    const cwd = active.cwd;
    const deadline = Date.now() + profile.bounds.executionSeconds * 1000,
      keyPath = join(
        homedir(),
        ".config/pirate-operators/megaeth-testnet/keys.json",
      ),
      stat = await lstat(keyPath);
    insist(
      stat.isFile() && !(stat.mode & 0o077) && stat.uid === process.getuid!(),
      "community_publisher_file_not_private",
      409,
    );
    const keys = JSON.parse(await readFile(keyPath, "utf8")),
      publisherKey = keys.keys.operator;
    const issuerKey = keys.keys.communityAdmin;
    insist(
      keys.chainId === 6343 &&
        privateKeyToAccount(publisherKey).address.toLowerCase() ===
          profile.publisher,
      "community_publisher_identity_changed",
      409,
    );
    insist(
      privateKeyToAccount(issuerKey).address.toLowerCase() ===
        profile.learning.issuer,
      "learning_issuer_changed",
      409,
    );
    const speech = await get(
      profile.learning.providerCredential.projectId,
      profile.learning.providerCredential.path,
      profile.learning.providerCredential.key,
    );
    await bindCommunityPublisher(sdk, profile, publisherKey, get);
    const env = {
        ...cloudEnv,
        PIRATE_WIZARD_STATE_PASSWORD: password,
        COMMUNITY_PUBLISHER_PRIVATE_KEY: publisherKey,
        APPLICATION_PROFILE_HASH: profileHash,
        MANAGED_PROFILE_HASH: profile.managedProfileHash,
        // Owner publishing binds only the owner values; a registered profile
        // binds only the registered release values.
        ...(profile.ownerPublishing
          ? {
              OWNER_GRANT_JSON: JSON.stringify(
                profile.ownerPublishing.ownerGrant,
              ),
              OWNER_AUTHORIZATION_JSON: JSON.stringify(
                profile.ownerPublishing.ownerAuthorization,
              ),
            }
          : {
              CREATOR_PROFILE_HASH: profile.creatorProfileHash,
              RELEASE_GRANT_HASH: profile.releaseGrant.sha256,
              REGISTRATION_OPERATOR_ADDRESS:
                profile.releaseGrant.registration.operator,
              POSTING_EXPIRES_AT: String(profile.releaseGrant.expiresAt),
            }),
        LEARNING_ELEVENLABS_API_KEY: speech,
        LEARNING_OPERATOR_ADDRESS: profile.learning.operator,
        LEARNING_OPERATOR_ORIGIN: profile.learning.operatorOrigin,
        LEARNING_ISSUER_ADDRESS: profile.learning.issuer,
        LEARNING_ISSUER_PRIVATE_KEY: issuerKey,
        ...(rewards
          ? {
              REWARDS_PROFILE_JSON: JSON.stringify(rewards.profile),
              REWARDS_RESULT_SOURCE_JSON: JSON.stringify(rewards.source),
              // Absent until a successor is appended, so no binding changes.
              ...(rewards.successors
                ? {
                    REWARDS_RESULT_SUCCESSORS_JSON: JSON.stringify(
                      rewards.successors,
                    ),
                  }
                : {}),
            }
          : {}),
        ...(study
          ? {
              LEARNING_PROFILE: "pirate-learning-testnet-v3",
              LEARNING_RESULTS_CONTRACT: study.resultsV2.contract,
              LEARNING_RESULTS_V3_CONTRACT: study.resultsV3.contract,
            }
          : {}),
        // Only a profile that selected V4 binds it; every other is unchanged.
        ...(profile.learningV4
          ? { LEARNING_RESULTS_V4_CONTRACT: profile.learningV4.contract }
          : {}),
      },
      secrets = [password, publisherKey, token, issuerKey, speech],
      logs: string[] = [];
    for (const command of ["plan", "deploy"]) {
      await verifyCommunityDependencies();
      const remaining = Math.floor((deadline - Date.now()) / 1000);
      insist(remaining > 0, "community_execution_window_expired", 409);
      logs.push(
        await runCommunityPackageCommand(
          directory,
          active.binding,
          profile.reviewedUpdate,
          (path) => inventoryCommunityState(path, password),
          async (commandCwd) => {
            await inspectPrivateFiles(commandCwd, secrets);
            return runWithDiagnostics(
              "/usr/bin/timeout",
              [
                "--signal=TERM",
                "--kill-after=15s",
                `${remaining}s`,
                join(communityDependencyModules, ".bin/alchemy"),
                command,
                "--stage",
                "setup",
                "--no-input",
                ...(command === "deploy" ? ["--yes"] : []),
              ],
              {
                cwd: commandCwd,
                env,
                directory,
                password,
                phase: `application-${command}`,
              },
            );
          },
        ),
      );
      await inspectPrivateFiles(cwd, secrets);
    }
    const response = await fetch(profile.origin + "/health", {
        signal: AbortSignal.timeout(60000),
        redirect: "error",
      }),
      status = object(await response.json());
    insist(
      response.ok &&
        status.profileHash === profileHash &&
        status.planId === profile.planId &&
        status.signIn === "available" &&
        // Owner publishing has no creator service dependency.
        (profile.ownerPublishing != null ||
          status.creatorConnection === "available"),
      "community_application_health_unqualified",
      503,
    );
    const after = await inventory();
    const consumer = await qualifyCommunityConsumer(
      directory,
      password,
      cloudEnv,
      true,
      undefined,
      {
        profileHash,
        policy: profile.reviewedUpdate,
      },
    );
    const finished = await verifyCommunitySuccessor(
      directory,
      profile,
      password,
    );
    await finishReviewedUpdate(
      directory,
      { profile, profileHash },
      {
        schema: "pirate.community-application-release/1",
        profileHash,
        packageBinding: finished.binding,
        packageState: finished.state,
        before,
        after,
        logs,
        consumer,
        health: status,
      },
    );
    console.log(
      JSON.stringify(
        {
          profileHash,
          before,
          after,
          health: status,
          privateState: "encrypted successor; original wizard state preserved",
        },
        null,
        2,
      ),
    );
  } finally {
    await lock.close();
    insist(
      (await readFile(lockPath, "utf8")) === identity,
      "community_execution_lock_changed",
      409,
    );
    await unlink(lockPath);
  }
}
export async function communityReleaseCloudflareToken(
  projectId: string,
  safe: Record<string, string> = operatorEnvironment(process.env),
  ports?: RunnerCloudflareTokenPorts,
) {
  return runnerCloudflareToken(
    {
      projectId,
      accountId: communityAccount,
      env: safe,
    },
    ports,
  );
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    if (process.env.PIRATE_RELEASE_DEBUG === "1" && error instanceof Error)
      console.error(
        JSON.stringify({
          type: error.name,
          frames: error.stack
            ?.split("\n")
            .filter((line) => /^\s+at /.test(line))
            .slice(0, 6),
        }),
      );
    console.error(
      error instanceof CommunityError
        ? error.code
        : error instanceof DeploymentFailure
          ? error.message
          : "community_application_release_failed; preserve state and reconcile",
    );
    process.exitCode = 1;
  });
}
