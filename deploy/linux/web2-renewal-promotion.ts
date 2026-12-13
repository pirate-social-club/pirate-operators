import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { open, rename, rm } from "node:fs/promises";
import {
  canonical,
  exact,
  hashJson,
  insist,
  object,
} from "../../packages/community/common.ts";
import type { LinuxWeb2Draft } from "../../packages/community-setup/linux-web2-profile.ts";
import { web2PublishingActivationBody } from "../../packages/community/web2-publishing-activation.ts";
import {
  createJSON,
  privateDirectory,
  privateFile,
  syncDirectory,
} from "./backend-state.ts";
import {
  canonicalDigest,
  readPrivateJSON,
  readPrivateText,
  verifyRecord,
  type SignedRecord,
} from "./installed-records.ts";
import type { Web2InstallPlan } from "./web2-profile-authority.ts";
import type { Web2RenewalHostInputs } from "./web2-renewal-host.ts";
import { reviewInstalledRenewal } from "./web2-renewal-activation.ts";

type Reader = Parameters<typeof reviewInstalledRenewal>[1];
type Proposal = Awaited<ReturnType<typeof reviewInstalledRenewal>>;
type Activation = SignedRecord<Proposal["body"]>;
const name = "web2-renewal-promotion";
const changed = "web2_renewal_promotion_changed";
const schema = "pirate.web2-renewal-promotion/1";
type Fence = {
  schema: typeof schema;
  proposal: Proposal;
  previous: Activation;
  successor: Activation;
};

function capture(
  value: Web2RenewalHostInputs,
  reader: Reader | null,
  draft: LinuxWeb2Draft,
) {
  const { lease: owner, now, ...records } = value;
  const lease = {
    installationId: owner.installationId,
    assertHeld: owner.assertHeld.bind(owner),
  };
  const inputs = { ...structuredClone(records), lease, now: now.bind(value) };
  const { trust } = inputs;
  const policy = verifyRecord(inputs.policy, trust);
  insist(policy.installationId === lease.installationId, changed, 409);
  const dir = policy.bindingDirectory;
  const admission = dirname(policy.currentAdmissionFile);
  const active = join(admission, "web2-publishing-activation.json");
  const fence = join(dir, name + ".json");
  const original = structuredClone(draft);
  const service = reader && {
    confirmedRenewal: reader.confirmedRenewal.bind(reader),
  };
  const review = () => {
    insist(service, changed, 409);
    return reviewInstalledRenewal(inputs, service, original);
  };

  async function read(digest: string, archive?: string) {
    await lease.assertHeld();
    await privateDirectory(dir);
    await privateDirectory(admission);
    const record = await readPrivateJSON<Fence>(
      archive ? join(dir, "renewal-archives", archive, name + ".json") : fence,
    );
    exact(object(record), ["schema", "proposal", "previous", "successor"]);
    const { proposal, previous, successor } = record;
    const plan = verifyRecord(
      await readPrivateJSON<SignedRecord<Web2InstallPlan>>(
        join(dir, "web2-original.json"),
        16 * 1024 ** 2,
      ),
      trust,
    );
    for (const signature of [previous, successor]) {
      exact(object(signature), ["schema", "keyId", "body", "signature"]);
      web2PublishingActivationBody(verifyRecord(signature, trust), plan);
    }
    insist(
      record.schema === schema &&
        canonicalDigest(proposal) === digest &&
        plan.installationId === lease.installationId &&
        plan.enrollment.schema ===
          "pirate.linux-web2-installation-authorization/1" &&
        !Object.hasOwn(plan, "publishingAttachmentDigest") &&
        canonicalDigest(plan) === proposal.planDigest &&
        canonicalDigest(inputs.previous) === proposal.previousInputsDigest &&
        canonicalDigest(previous.body) === proposal.previousActivationDigest &&
        canonical(successor.body) === canonical(proposal.body) &&
        previous.body.attachmentDigest !== successor.body.attachmentDigest &&
        hashJson(original) === proposal.consumedDraftDigest,
      changed,
      409,
    );
    return record;
  }
  return { lease, dir, admission, active, fence, review, read, trust };
}

export async function readArchivedPromotion(
  input: Web2RenewalHostInputs,
  draft: LinuxWeb2Draft,
  digest: string,
  archive: string,
) {
  insist(/^[a-f0-9]{64}$/.test(archive), changed, 409);
  return capture(input, null, draft).read(digest, archive);
}

export async function readRenewalPromotion(
  input: Web2RenewalHostInputs,
  draft: LinuxWeb2Draft,
  digest: string,
) {
  return capture(input, null, draft).read(digest);
}

// For the foreground owner's serialized operation only. Staging retains both
// signed versions before the active slot changes. It never calls the installer.
export async function stageRenewalActivation(
  input: Web2RenewalHostInputs,
  reader: Reader,
  draft: LinuxWeb2Draft,
  approval: { reviewed: boolean; proposalDigest: string },
  sign: (body: Proposal["body"]) => Promise<Activation>,
) {
  const { reviewed, proposalDigest } = approval;
  insist(reviewed === true, changed, 409);
  const ctx = capture(input, reader, draft);
  const proposal = await ctx.review();
  insist(canonicalDigest(proposal) === proposalDigest, changed, 409);
  let exists = true;
  try {
    await readPrivateText(ctx.fence);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    exists = false;
  }
  if (!exists) {
    const bytes = await readPrivateText(ctx.active);
    const previous: Activation = JSON.parse(bytes);
    insist(
      canonical(previous) + "\n" === bytes &&
        canonicalDigest(verifyRecord(previous, ctx.trust)) ===
          proposal.previousActivationDigest,
      changed,
      409,
    );
    const successor = structuredClone(
      await sign(structuredClone(proposal.body)),
    );
    exact(object(successor), ["schema", "keyId", "body", "signature"]);
    insist(
      canonical(verifyRecord(successor, ctx.trust)) ===
        canonical(proposal.body),
      changed,
      409,
    );
    insist(
      canonicalDigest(await ctx.review()) === proposalDigest,
      changed,
      409,
    );
    await ctx.lease.assertHeld();
    insist((await readPrivateText(ctx.active)) === bytes, changed, 409);
    await createJSON(ctx.dir, name, {
      schema,
      proposal,
      previous,
      successor,
    } satisfies Fence);
  }
  const saved = await ctx.read(proposalDigest);
  await ctx.lease.assertHeld();
  return canonicalDigest(saved.successor.body);
}

// A replay after rename only reports which signed file is present. No start,
// restart, applied receipt or journal promotion can be inferred from this.
export async function replaceRenewalActivation(
  input: Web2RenewalHostInputs,
  reader: Reader,
  draft: LinuxWeb2Draft,
  proposalDigest: string,
) {
  const ctx = capture(input, reader, draft);
  const record = await ctx.read(proposalDigest);
  const old = canonical(record.previous) + "\n",
    next = canonical(record.successor) + "\n";
  const activationDigest = canonicalDigest(record.successor.body);
  const current = await readPrivateText(ctx.active);
  if (current === next) {
    await ctx.lease.assertHeld();
    await syncDirectory(ctx.admission);
    return { activationDigest, replaced: false };
  }
  insist(current === old, changed, 409);
  const check = async () => {
    insist(
      canonicalDigest(await ctx.review()) === proposalDigest,
      changed,
      409,
    );
    insist(
      canonical(await ctx.read(proposalDigest)) === canonical(record),
      changed,
      409,
    );
    await ctx.lease.assertHeld();
    insist((await readPrivateText(ctx.active)) === old, changed, 409);
  };
  await check();
  const committed = await privateFile(ctx.fence, 2 ** 20);
  try {
    await committed.sync();
  } finally {
    await committed.close();
  }
  await syncDirectory(ctx.dir);

  // This buffer has no authority. An interrupted write must not prevent
  // rebuilding the exact successor from the durable promotion record.
  const temporary = join(
    ctx.admission,
    "web2-renewal-next-" + randomUUID() + ".json",
  );
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(next);
      await file.sync();
    } finally {
      await file.close();
    }
    await check();
    insist((await readPrivateText(temporary)) === next, changed, 409);
    await ctx.lease.assertHeld();
    await rename(temporary, ctx.active);
    await syncDirectory(ctx.admission);
    insist((await readPrivateText(ctx.active)) === next, changed, 409);
  } finally {
    await rm(temporary, { force: true });
  }
  return { activationDigest, replaced: true };
}
