import { authenticateInstalledWeb2ManagedServiceInputs } from "./web2-managed-service-inputs.ts";
import { randomUUID } from "node:crypto";
import { open, readdir, rename, rm, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  canonical,
  insist,
  object,
  CommunityError,
} from "../../packages/community/common.ts";
import { privateDirectory, syncDirectory } from "./backend-state.ts";
import { readConsumedWeb2Original } from "./web2-recovery-journal.ts";
import { linuxWeb2DraftFrom } from "../../packages/community-setup/linux-web2-profile.ts";
import {
  canonicalDigest,
  readPrivateText,
  verifyRecord,
} from "./installed-records.ts";
import {
  archiveContext,
  readRenewalArchive,
  reviewRenewalArchive,
  type ArchiveInputs,
  type ConfirmationReader,
} from "./web2-renewal-archive.ts";
import {
  cutoverFence,
  inspectCutoverTarget,
  inspectInstalledWeb2RenewalHost,
} from "./web2-renewal-host.ts";
import { readArchivedPromotion } from "./web2-renewal-promotion.ts";

const changed = "web2_renewal_cutover_changed";
const signing = ["selection", "initialized", "accepted", "sidecar"].map(
  (n) => "web2-signing-" + n + ".json",
);

async function read(path: string) {
  // Missing entries and dangling links must not be confused.
  const directory = dirname(path);
  await privateDirectory(directory);
  if (!(await readdir(directory)).some((n) => join(directory, n) === path))
    return null;
  return readPrivateText(path);
}

async function replace(
  path: string,
  before: string | null,
  after: string,
  check: () => Promise<void>,
) {
  const dir = dirname(path);
  const tmp = join(dir, ".publishing-" + randomUUID());
  const file = await open(tmp, "wx", 0o600);
  try {
    try {
      await file.writeFile(after);
      await file.sync();
    } finally {
      await file.close();
    }
    await check();
    insist(
      (await read(path)) === before && (await readPrivateText(tmp)) === after,
      changed,
      409,
    );
    await rename(tmp, path);
    await syncDirectory(dir);
    insist((await readPrivateText(path)) === after, changed, 409);
  } finally {
    await rm(tmp, { force: true });
  }
}

// The foreground owner serializes this whole operation against Wizard and
// installer mutations. The archive digest must come from the approved review,
// never from a directory scan. No managed write or service restart occurs here.
export async function finishRenewalCutover(
  value: ArchiveInputs,
  reader: ConfirmationReader,
  pin: string,
) {
  const { x, dir, wizard } = archiveContext(value);
  const { host, draft, controller } = x;
  const held = host.lease.assertHeld;
  const lock = join(dir, "web2-renewal-cutover.json");
  const fence = cutoverFence(pin);
  const { previous, successor, record } = await readRenewalArchive(x, pin);
  const old = JSON.parse(previous["managed.json"]),
    next = JSON.parse(successor["managed.json"]);
  // A restarted owner reads the managed input at its fixed path. Once slot
  // zero has changed, only the exact approved successor can stand there.
  const resumed = canonical(host.previous) !== canonical(old);
  if (resumed)
    insist(
      canonical(host.previous) === canonical(next) &&
        (await readPrivateText(x.previousPath)) === successor["managed.json"],
      changed,
      409,
    );
  authenticateInstalledWeb2ManagedServiceInputs(
    old,
    host.managedInputsTrust,
    host.lease.installationId,
  );
  const original = { ...host, previous: old };
  const target = { ...host, previous: next };
  const verifyTarget = async () => {
    await held();
    const archive = await readRenewalArchive(x, pin);
    const promotion = await readArchivedPromotion(
      original,
      draft,
      x.proposalDigest,
      pin,
    );
    insist(
      archive.record === record &&
        canonical(JSON.parse(record)) === canonical(promotion) &&
        canonicalDigest(next) === promotion.proposal.successorInputsDigest,
      changed,
      409,
    );
    const applied = await inspectCutoverTarget(target, draft, controller, pin);
    insist(
      applied.activationDigest === canonicalDigest(promotion.successor.body) &&
        applied.privatePracticeActivationDigest ===
          promotion.proposal.privatePracticeActivationDigest &&
        applied.attachmentDigest === promotion.successor.body.attachmentDigest,
      changed,
      409,
    );
    await held();
  };
  const slots = ["managed.json", ...signing].map((name) => ({
    path: name === "managed.json" ? x.previousPath : join(wizard, name),
    old: previous[name],
    next: successor[name],
  }));
  insist(
    slots.every((s) => s.old && s.next && s.old !== s.next),
    changed,
    409,
  );
  const retire = Object.keys(previous)
    .filter((name) => name.startsWith("web2-renewal-"))
    .sort()
    .map((name) => ({ path: join(wizard, name), bytes: previous[name] }));
  retire.push({
    path: join(dir, "web2-renewal-promotion.json"),
    bytes: record,
  });

  // A valid interruption is a prefix of the forward sequence. Never adopt
  // missing files or repair an unrelated replacement.
  async function progress() {
    await held();
    const active = await read(lock);
    insist(active === null || active === fence, changed, 409);
    let completed = 0;
    for (const [index, slot] of slots.entries()) {
      const text = await readPrivateText(slot.path);
      if (text === slot.next) {
        insist(index === completed, changed, 409);
        completed++;
      } else insist(text === slot.old, changed, 409);
    }
    let removed = 0;
    for (const [i, entry] of retire.entries()) {
      const text = await read(entry.path);
      if (text === null) {
        insist(completed === slots.length && removed === i, changed, 409);
        removed++;
      } else insist(text === entry.bytes, changed, 409);
    }
    for (const name of await readdir(wizard)) {
      if (/^web2-(renewal|signing)-/.test(name))
        insist(Object.hasOwn(previous, name), changed, 409);
    }
    const finished = removed === retire.length;
    insist(active !== null || completed === 0 || finished, changed, 409);
    return { active, completed, removed, finished };
  }

  const settled = async () => {
    const b = await inspectInstalledWeb2RenewalHost(target, draft, controller);
    insist(
      (await progress()).finished &&
        b.activationDigest ===
          canonicalDigest(JSON.parse(record).successor.body),
      changed,
      409,
    );
    await held();
    return { completed: true, activationDigest: b.activationDigest };
  };
  let state = await progress();
  insist(!resumed || state.completed > 0, changed, 409);
  await verifyTarget();
  if (state.finished && !state.active) {
    await syncDirectory(dir);
    return settled();
  }
  if (state.completed === 0) {
    // Before the first slot changes, check live managed and controller
    // authority even if the fence survived a prior failed attempt.
    insist((await reviewRenewalArchive(x, reader, pin)) === pin, changed, 409);
    if (!state.active) {
      await replace(lock, null, fence, held);
    }
    await syncDirectory(dir);
    state = await progress();
    insist(state.active === fence && state.completed === 0, changed, 409);
  }
  // After the first replacement only finish the already committed local
  // transition. Remote availability cannot hold a mixed signing journal.
  for (let i = state.completed; i < slots.length; i++) {
    const slot = slots[i];
    await replace(slot.path, slot.old, slot.next, async () => {
      await verifyTarget();
      const current = await progress();
      insist(current.active === fence && current.completed === i, changed, 409);
      if (!i) {
        const now = host.now();
        const grant = next.body.registration.body.grant;
        insist(
          Number.isSafeInteger(now) &&
            grant.validFrom * 1000 <= now &&
            now < grant.expiresAt * 1000,
          changed,
          409,
        );
      }
      await held();
    });
  }
  for (const path of new Set([dirname(x.previousPath), wizard, dir]))
    await syncDirectory(path);
  await verifyTarget();
  for (let i = state.removed; i < retire.length; i++) {
    const current = await progress();
    insist(
      current.active === fence &&
        current.completed === slots.length &&
        current.removed === i,
      changed,
      409,
    );
    const entry = retire[i];
    await held();
    insist((await readPrivateText(entry.path)) === entry.bytes, changed, 409);
    await unlink(entry.path);
    await syncDirectory(dirname(entry.path));
  }
  await verifyTarget();
  const done = await progress();
  insist(done.finished && done.active === fence, changed, 409);
  await held();
  insist((await readPrivateText(lock)) === fence, changed, 409);
  await unlink(lock);
  await syncDirectory(dir);
  return settled();
}

export async function renewalCutoverPin(directory: string) {
  const bytes = await read(join(directory, "web2-renewal-cutover.json"));
  if (bytes === null) return null;
  const pin = object(JSON.parse(bytes)).archiveDigest;
  insist(typeof pin === "string" && cutoverFence(pin) === bytes, changed, 409);
  return pin;
}

// Called under the foreground lease before opening any live signing journal.
// Paths, policy and the verified running release come from the installed owner.
// Only a committed first replacement permits unattended local recovery.
export async function resumeCommittedRenewal(
  input: Pick<
    ArchiveInputs,
    "controller" | "previousPath" | "successorPath"
  > & {
    host: Omit<ArchiveInputs["host"], "previous">;
    expectedPin?: string;
  },
) {
  const { host, controller, previousPath, successorPath, expectedPin } = input;
  const { lease, now, ...rest } = host;
  const records = structuredClone(rest);
  const p = verifyRecord(records.policy, records.trust);
  insist(p.installationId === lease.installationId, changed, 409);
  await lease.assertHeld();
  const lock = join(p.bindingDirectory, "web2-renewal-cutover.json");
  const pin = await renewalCutoverPin(p.bindingDirectory);
  insist(expectedPin === undefined || expectedPin === pin, changed, 409);
  if (pin === null) return null;
  const bytes = cutoverFence(pin);

  // The approved pin covers the proposal, both file inventories, the draft
  // and both fixed paths. Derive the proposal only from that exact archive.
  const archives = join(p.bindingDirectory, "renewal-archives");
  const archive = join(archives, pin);
  await privateDirectory(archives);
  await privateDirectory(archive);
  const promotion = object(
    JSON.parse(
      await readPrivateText(join(archive, "web2-renewal-promotion.json")),
    ),
  );
  const proposalDigest = canonicalDigest(object(promotion.proposal));
  const journal = await readConsumedWeb2Original(records.wizardDirectory);
  insist(journal.installDraft && journal.enrollment, changed, 409);
  const draft = linuxWeb2DraftFrom({
    ...journal.installDraft,
    enrollment: journal.enrollment,
  });
  const active = await readPrivateText(previousPath);
  const options = {
    host: {
      ...records,
      lease,
      now: now.bind(host),
      previous: JSON.parse(active),
    },
    controller,
    previousPath,
    successorPath,
    draft,
    proposalDigest,
  };
  const { previous, successor } = await readRenewalArchive(options, pin);
  insist(
    active !== previous["managed.json"],
    "web2_renewal_review_required",
    409,
  );
  insist(
    active === successor["managed.json"] && (await read(lock)) === bytes,
    changed,
    409,
  );
  return finishRenewalCutover(
    options,
    {
      async confirmedRenewal() {
        throw new CommunityError("web2_renewal_review_required", 409);
      },
    },
    pin,
  );
}
