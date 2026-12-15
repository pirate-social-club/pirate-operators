import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { web2ActivationProposal } from "../../apps/community-wizard/server/web2-activation-setup.ts";
import {
  canonical,
  exact,
  insist,
  object,
} from "../../packages/community/common.ts";
import { web2PrivatePracticeActivationBody } from "../../packages/community/web2-private-practice-activation.ts";
import { linuxWeb2DraftFrom } from "../../packages/community-setup/linux-web2-profile.ts";
import {
  canonicalDigest,
  readPrivateText,
  verifyRecord,
  type SignedRecord,
} from "./installed-records.ts";
import {
  recordedLifetime,
  type ContainerInstance as Instance,
} from "./container-lifetime.ts";
import type { Web2RenewalHostInputs } from "./web2-renewal-host.ts";
import type { Web2InstallPlan } from "./web2-profile-authority.ts";

const changed = "web2_renewal_host_unsettled";

// An alternating restart changes both instances. Keep the older receipt for
// its own activation, but never use it as evidence for the current process.
function receipt(
  text: string,
  expected: Record<string, unknown>,
  field: string,
  companion: string,
  running: Instance[],
) {
  const value = object(JSON.parse(text));
  const rows = value.containers;
  insist(Array.isArray(rows) && rows.length === running.length, changed, 409);
  const containers = rows.map((row, i) => {
    const { startedAt } = object(row);
    insist(typeof startedAt === "string" && startedAt.length > 0, changed, 409);
    return { ...running[i], startedAt };
  });
  const digest = value[field];
  insist(
    digest === undefined ||
      (typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest)),
    changed,
    409,
  );
  insist(
    text ===
      canonical({
        ...expected,
        ...(digest === undefined ? {} : { [field]: digest }),
        containers,
      }) +
        "\n",
    changed,
    409,
  );
  const current = canonical(containers) === canonical(running);
  insist(!current || digest === companion, changed, 409);
  return { current, containers, pinned: digest === companion };
}

export async function readPracticeEvidence(
  input: Pick<Web2RenewalHostInputs, "trust" | "policy" | "wizardDirectory">,
  plan: Web2InstallPlan,
) {
  const p = input.policy.body,
    template = p.privatePracticeTemplate;
  if (!template) return null;
  const files = [
    [dirname(p.currentAdmissionFile), "web2-private-practice-activation.json"],
    [p.bindingDirectory, "web2-private-practice-activation-applied.json"],
    [input.wizardDirectory, "web2-activation-sidecar.json"],
  ] as const;
  const read = async () =>
    Promise.all(
      files.map(async ([dir, name]) =>
        (await readdir(dir)).includes(name)
          ? await readPrivateText(join(dir, name))
          : null,
      ),
    );
  const before = await read();
  const stable = async () =>
    insist(canonical(before) === canonical(await read()), changed, 409);
  if (before.every((x) => x === null)) return { stable, pair: null };
  const [signed, applied, approval] = before;
  insist(signed && applied && approval && template.dance, changed, 409);
  const envelope: SignedRecord<unknown> = JSON.parse(signed);
  exact(object(envelope), ["schema", "keyId", "body", "signature"]);
  insist(signed === canonical(envelope) + "\n", changed, 409);
  const pp = web2PrivatePracticeActivationBody(
    verifyRecord(envelope, input.trust),
    plan,
    template,
  );
  const digest = canonicalDigest(pp);
  const draft = linuxWeb2DraftFrom(plan.draft);
  const source = template.dance.source;
  const { validFromSeconds, restartElapsedMs } = object(JSON.parse(approval));
  insist(
    pp.configurationRevision === 2 &&
      pp.danceVerdicts &&
      source.pin.directory === draft.configuration.directory &&
      source.pin.learningRecords === pp.learningRecords &&
      typeof validFromSeconds === "number" &&
      Number.isSafeInteger(validFromSeconds) &&
      typeof restartElapsedMs === "number" &&
      Number.isSafeInteger(restartElapsedMs) &&
      restartElapsedMs >= 0,
    changed,
    409,
  );
  const { sidecar } = await web2ActivationProposal(
    draft,
    {
      directoryAddress: draft.configuration.directory,
      communityId: pp.communityId,
      learningRecords: pp.learningRecords,
      danceVerdicts: pp.danceVerdicts,
    },
    validFromSeconds,
  );
  insist(
    sidecar.configurationSha256 === pp.configurationSha256 &&
      sidecar.configurationUri === pp.configurationUri &&
      sidecar.expiresAtSeconds === pp.danceOwnerContextExpiresAtSeconds &&
      approval ===
        canonical({
          ...sidecar,
          transactionHash: pp.activationTransactionHash,
          confirmedOnChain: true,
          live: true,
          restartElapsedMs,
        }) +
          "\n",
    changed,
    409,
  );
  function verify(
    publishing: string,
    activationDigest: string,
    running: Instance[],
    // A staged successor is already on disk, so only the receipted lifetime
    // itself still attests the previous activation.
    exactLifetime = false,
  ) {
    const identity = { planId: plan.planId, planDigest: canonicalDigest(plan) };
    const pub = receipt(
      publishing,
      {
        ...identity,
        schema: "pirate.web2-publishing-activation-applied/1",
        activationDigest,
      },
      "privatePracticeActivationDigest",
      digest,
      running,
    );
    const practice = receipt(
      applied!,
      {
        ...identity,
        schema: "pirate.web2-private-practice-activation-applied/1",
        activationDigest: digest,
        configurationRevision: 2,
        activationTransactionHash: pp.activationTransactionHash,
        learningRecords: pp.learningRecords,
        danceVerdicts: pp.danceVerdicts,
        danceOwnerContextExpiresAtSeconds: pp.danceOwnerContextExpiresAtSeconds,
        restartElapsedMs,
      },
      "publishingActivationDigest",
      activationDigest,
      running,
    );
    if (pub.current || practice.current) return;
    // Neither receipt names the present lifetime. Accept the same containers
    // started again since both, with the later receipt speaking for the pair.
    const order = recordedLifetime(pub.containers, practice.containers),
      reverse = recordedLifetime(practice.containers, pub.containers);
    insist(
      !exactLifetime &&
        recordedLifetime(pub.containers, running) === "earlier" &&
        recordedLifetime(practice.containers, running) === "earlier" &&
        (order !== null || reverse === "earlier") &&
        (order === "earlier" || pub.pinned) &&
        (reverse === "earlier" || practice.pinned),
      changed,
      409,
    );
  }
  return { stable, pair: { digest, verify } };
}
