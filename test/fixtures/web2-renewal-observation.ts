import { dirname } from "node:path";
import { preparePin } from "../../packages/community/ipfs.ts";
import { web2ActivationProposal } from "../../apps/community-wizard/server/web2-activation-setup.ts";
import { web2PrivatePracticeActivationBodyFor } from "../../packages/community/web2-private-practice-activation.ts";

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { canonicalDigest } from "../../deploy/linux/installed-records.ts";
import { canonical, hashJson } from "../../packages/community/common.ts";
import { populatedHost } from "./web2-renewal-host.ts";
import { h } from "./web2-directory.ts";

export async function activatedHost(
  t: TestContext,
  options?: {
    publisher?: `0x${string}`;
    beforeExpiry?: boolean;
    foreground?: boolean;
    practice?: boolean | "learning";
    prebound?: boolean;
    wrongSigner?: boolean;
    safeBlock?: string;
  },
) {
  const host = await populatedHost(t, { installed: true, ...options });
  const { original, identity, dir, activation, attachment, f, inputs } = host;
  const body = {
    schema: "pirate.web2-publishing-activation/1",
    installationId: identity.installationId,
    generation: 1,
    planId: identity.planId,
    draftDigest: hashJson(original.body.draft),
    attachmentDigest: attachment.digest,
    attachment,
    managedProfileHash: h("b"),
    managedProfileGeneration: 1,
  };
  const activationDigest = canonicalDigest(body);
  const file = join(dir, "web2-publishing-activation-applied.json");
  const applied = {
    schema: "pirate.web2-publishing-activation-applied/1",
    planId: identity.planId,
    planDigest: identity.planDigest,
    activationDigest,
    containers: [
      {
        key: "app",
        id: "a".repeat(64),
        startedAt: "2026-12-10T12:00:00.000000001Z",
      },
      {
        key: "jobs",
        id: "b".repeat(64),
        startedAt: "2026-12-10T12:00:01.000000001Z",
      },
    ],
  };
  const put = (path: string, value: unknown) =>
    writeFile(path, canonical(value) + "\n", { mode: 0o600 });
  await put(activation, f.host.sign(body));
  await put(file, applied);
  // Script only the foreground controller's fresh observation, separately from the receipt.
  const observation = {
    fingerprint: inputs.policy.body.hostFingerprint,
    resources: ["app", "jobs"].map((_, i) => ({
      spec: { ...inputs.policy.body.target.containers[i] },
      actual: {
        Id: (i ? "b" : "a").repeat(64),
        State: {
          Running: true,
          Dead: false,
          Paused: false,
          Restarting: false,
          Status: "running",
          StartedAt: i
            ? "2026-12-10T12:00:01.000000001Z"
            : "2026-12-10T12:00:00.000000001Z",
        },
      },
    })),
  };
  const controller = {
    inspect: async (_signal: AbortSignal) => structuredClone(observation),
  };
  return {
    ...host,
    put,
    body,
    activationDigest,
    file,
    applied,
    controller,
    observation,
  };
}

export async function activatedPractice(
  host: Awaited<ReturnType<typeof activatedHost>>,
) {
  const {
    inputs,
    draft,
    activation,
    dir,
    f,
    original,
    activationDigest,
    applied,
    observation,
  } = host;
  const privatePractice = inputs.policy.body.privatePracticeTemplate!;
  const source = privatePractice.dance!.source;
  const { sidecar } = await web2ActivationProposal(
    draft,
    {
      directoryAddress: draft.configuration.directory,
      communityId: draft.enrollment.communityId,
      learningRecords: source.pin.learningRecords,
      danceVerdicts: source.domain.verifier,
    },
    1700000000,
  );
  const transactionHash = h("7");
  const confirmed = {
    ...sidecar,
    transactionHash,
    confirmedOnChain: true,
    live: true,
    restartElapsedMs: 345,
  };
  const pp = web2PrivatePracticeActivationBodyFor({
    plan: original.body,
    configurationRevision: 2,
    configurationUri: confirmed.configurationUri,
    configurationSha256: confirmed.configurationSha256,
    activationTransactionHash: transactionHash,
    danceOwnerContextExpiresAtSeconds: confirmed.expiresAtSeconds,
    privatePractice,
  });
  const ppDigest = canonicalDigest(pp);
  const ppFile = join(
    dirname(activation),
    "web2-private-practice-activation.json",
  );
  const receipt = join(dir, "web2-private-practice-activation-applied.json");
  const approval = join(inputs.wizardDirectory, "web2-activation-sidecar.json");
  const roll = () => {
    for (const row of observation.resources) {
      const state = row.actual.State;
      state.StartedAt = new Date(Date.parse(state.StartedAt) + 1000).toISOString();
    }
    return observation.resources.map(({ spec, actual }) => ({
      key: spec.key,
      id: actual.Id,
      startedAt: actual.State.StartedAt,
    }));
  };
  const practice = {
    ...applied,
    schema: "pirate.web2-private-practice-activation-applied/1",
    activationDigest: ppDigest,
    configurationRevision: 2,
    activationTransactionHash: transactionHash,
    learningRecords: pp.learningRecords,
    danceVerdicts: pp.danceVerdicts,
    danceOwnerContextExpiresAtSeconds: pp.danceOwnerContextExpiresAtSeconds,
    publishingActivationDigest: activationDigest,
    restartElapsedMs: 345,
    containers: roll(),
  };
  const signed = f.host.sign(pp);

  const first = f.directoryRecords[0];
  const c = {
    ...first.c,
    configurationRevision: 2,
    learningRecords: pp.learningRecords,
  };
  const bytes = new TextEncoder().encode(canonical(c)),
    pin = await preparePin(bytes, "application/json");
  if (
    pin.sha256 !== confirmed.configurationSha256 ||
    pin.uri !== confirmed.configurationUri
  )
    throw Error("fixture_configuration_changed");
  f.directoryRecords.push({
    ...first,
    c,
    bytes,
    pin,
    block: first.block + 1n,
    origin: { ...first.origin, revision: 2n },
    chainConfig: {
      ...first.chainConfig,
      learningRecords: pp.learningRecords,
      sha256Digest: pin.sha256,
      uri: pin.uri,
    },
  });
  return {
    ppFile,
    receipt,
    approval,
    signed,
    pp,
    ppDigest,
    practice,
    confirmed,
    roll,
  };
}
