import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { insist } from "../../packages/community/common.ts";
import { profileDigest } from "./profile-canonical.ts";
import type { InstalledTarget } from "./local-target-controller.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";

type Policy = Web2RuntimeBindingPolicy;
const refusal = "web2_docker_binary_transition_invalid";
const digest = /^[0-9a-f]{64}$/;

/** One reviewed change of the Docker client between two adjacent generations.
 * It is part of the target that the release approver and the controller sign. */
export interface Web2DockerBinaryTransition {
  schema: "pirate.web2-docker-binary-transition/1";
  installationId: string;
  priorGeneration: number;
  targetGeneration: number;
  priorPolicyBodyDigest: string;
  /** The one release whose upgrade may carry this change. */
  releaseArtifactDigest: string;
  docker: string;
  priorSha256: string;
  successorSha256: string;
}

/** An omitted or equal digest is no change, so nothing is added to the target. */
export function deriveDockerBinaryTransition(
  prior: Policy, releaseArtifactDigest: string, dockerSha256: string | undefined,
): Web2DockerBinaryTransition | undefined {
  if (dockerSha256 === undefined) return;
  assert(typeof dockerSha256 === "string" && digest.test(dockerSha256), refusal);
  if (dockerSha256 === prior.target.dockerSha256) return;
  return {
    schema: "pirate.web2-docker-binary-transition/1", installationId: prior.installationId,
    priorGeneration: prior.generation, targetGeneration: prior.generation + 1,
    priorPolicyBodyDigest: profileDigest(prior), releaseArtifactDigest,
    docker: prior.target.docker, priorSha256: prior.target.dockerSha256, successorSha256: dockerSha256,
  };
}

/** Checks that a signed policy agrees with the transition it carries. */
export function policyDockerBinary(policy: Policy): Web2DockerBinaryTransition | undefined {
  const { target } = policy;
  if (!Object.hasOwn(target, "dockerBinaryTransition")) return;
  const change = target.dockerBinaryTransition;
  assert(change && Number.isSafeInteger(change.priorGeneration) && change.priorGeneration > 0 &&
    [change.priorPolicyBodyDigest, change.priorSha256, change.successorSha256]
      .every(value => typeof value === "string" && digest.test(value)) &&
    change.priorSha256 !== change.successorSha256, refusal);
  const expected: Web2DockerBinaryTransition = {
    schema: "pirate.web2-docker-binary-transition/1", installationId: policy.installationId,
    priorGeneration: policy.generation - 1, targetGeneration: policy.generation,
    priorPolicyBodyDigest: change.priorPolicyBodyDigest, releaseArtifactDigest: policy.bootstrapArtifactDigest,
    docker: target.docker, priorSha256: change.priorSha256, successorSha256: target.dockerSha256,
  };
  assert(profileDigest(change) === profileDigest(expected), refusal);
  return expected;
}

/** Every target field that an ordinary successor does not derive anew. */
function fixedTarget(policy: Policy) {
  const {
    containers: _containers, dockerSha256: _sha, dockerBinaryTransition: _docker,
    maintenanceTransition: _clock, livePolicyDigest: _live, giveUpLive: _giveUpLive, ...fixed
  } = policy.target;
  return fixed;
}

/** Without a transition the Docker client cannot change. With one, the client's
 * digest changes exactly as signed and the rest of the target stays the same. */
export function requireDockerBinaryContinuity(prior: Policy, next: Policy) {
  policyDockerBinary(prior);
  const change = policyDockerBinary(next);
  if (!change) {
    insist(next.target.docker === prior.target.docker && next.target.dockerSha256 === prior.target.dockerSha256,
      "web2_docker_binary_changed_without_transition", 409);
    return;
  }
  const expected = deriveDockerBinaryTransition(prior, next.bootstrapArtifactDigest, next.target.dockerSha256);
  insist(expected && profileDigest(change) === profileDigest(expected) &&
    profileDigest(fixedTarget(prior)) === profileDigest(fixedTarget(next)), refusal, 409);
  return change;
}

/** One operation runs one Docker client, so both generations' controllers get
 * the same signed digest. Each command still checks the file against it. */
export function withDockerBinary<T extends InstalledTarget>(target: T, dockerSha256: string): T {
  return { ...target, dockerSha256 };
}

/** An early, clear refusal before any effect. It authorizes nothing: the
 * command runner checks the file again before each command. */
export async function requireInstalledDockerBinary(target: InstalledTarget, dockerSha256: string, code: string) {
  const file = createHash("sha256");
  try {
    for await (const chunk of createReadStream(target.docker)) file.update(chunk);
  } catch {
    insist(false, code, 409);
  }
  insist(file.digest("hex") === dockerSha256, code, 409);
}
