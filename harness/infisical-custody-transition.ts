import { canonical, object } from "../packages/community/common.ts";

const legacyProject = "fac45f92-9450-42fb-8c2f-f20d043fdfab";
const operatorsProject = "59d553ea-3f63-42e1-8a52-ba00c64ae8ed";
const legacyRunner = {
  projectId: "43d2261a-f739-428f-92f2-5f907db24c07",
  environment: "staging",
  path: "/communities/first-song-20261105-runner",
};
const legacyPublisher = {
  projectId: legacyProject,
  environment: "staging",
  path: "/services/pirate-first-song-20261105",
  name: "COMMUNITY_PUBLISHER_PRIVATE_KEY",
};
const legacySpeech = {
  projectId: legacyProject,
  environment: "staging",
  path: "/services/api-next",
  key: "ELEVENLABS_API_KEY",
};

function moved(
  previous: unknown,
  next: unknown,
  legacy: typeof legacyRunner,
  path: string,
): boolean {
  return (
    canonical(previous ?? null) === canonical(legacy) &&
    canonical(next ?? null) === canonical({ ...legacy, path, projectId: operatorsProject })
  );
}

// Preserve the immutable intent checks for the exact one-way staging move.
// Callers validate both original profile hashes before comparing this view.
export function compareInfisicalCustody(
  previous: Record<string, unknown>,
  next: Record<string, unknown>,
): Record<string, unknown> {
  if (
    previous.schema !== "pirate.community-application-plan/1" ||
    next.schema !== previous.schema
  ) return next;

  const comparison = { ...next };
  if (moved(previous.stateProtection, next.stateProtection, legacyRunner, "/runner")) {
    comparison.stateProtection = previous.stateProtection;
  }
  if (moved(previous.credentialBinding, next.credentialBinding, legacyPublisher, legacyPublisher.path)) {
    comparison.credentialBinding = previous.credentialBinding;
  }
  const previousLearning = object(previous.learning ?? {});
  const nextLearning = object(next.learning ?? {});
  if (moved(previousLearning.providerCredential, nextLearning.providerCredential, legacySpeech, "/services/study")) {
    comparison.learning = { ...nextLearning, providerCredential: previousLearning.providerCredential };
  }
  return comparison;
}
