import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import {
  createWeb2SigningJournal,
  type SigningJournal,
} from "../../apps/community-wizard/server/web2-signing-journal.ts";
import {
  canonical,
  hashJson,
  insist,
} from "../../packages/community/common.ts";
import type { LinuxWeb2Draft } from "../../packages/community-setup/linux-web2-profile.ts";
import { privateDirectory, rawDigest, syncDirectory } from "./backend-state.ts";
import {
  canonicalDigest,
  readPrivateText,
  verifyRecord,
} from "./installed-records.ts";
import type { reviewInstalledRenewal } from "./web2-renewal-activation.ts";
import {
  inspectAppliedRenewalWitness,
  type Web2RenewalHostInputs,
} from "./web2-renewal-host.ts";
import type { RenewalController } from "./web2-renewal-installed.ts";
import { readRenewalPromotion } from "./web2-renewal-promotion.ts";
import type { Web2PublishingAttachment } from "./web2-operator-inputs.ts";

export type ArchiveInputs = {
  host: Web2RenewalHostInputs;
  controller: RenewalController;
  draft: LinuxWeb2Draft;
  proposalDigest: string;
  previousPath: string;
  successorPath: string;
};
export type ConfirmationReader = Parameters<typeof reviewInstalledRenewal>[1];
type Inventory = Record<string, string>;
const changed = "web2_renewal_archive_changed";
const promotion = "web2-renewal-promotion.json";
const signing = ["selection", "initialized", "accepted", "sidecar"].map(
  (x) => "web2-signing-" + x + ".json",
);
const json = (value: unknown) => JSON.stringify(value) + "\n";

// Build the same four records as a completed Wizard attachment. Read the
// result back through the ordinary settled journal before accepting the copy.
function successorFiles(
  attachment: Web2PublishingAttachment,
  managed: string,
): Inventory {
  const {
    selection,
    custodyBindingDigest,
    authorization: accepted,
  } = attachment;
  const initial: SigningJournal = {
    schema: "pirate.web2-signing-sidecar/1",
    selection,
    custodyBindingDigest,
    authorization: accepted.authorization,
    accepted: null,
    attachmentPending: false,
    attachment: null,
  };
  return {
    "managed.json": managed,
    "web2-signing-selection.json": json(initial),
    "web2-signing-initialized.json": json({
      schema: "pirate.web2-signing-initialized/1",
      selectionDigest: selection.selectionDigest,
    }),
    "web2-signing-accepted.json": json({ ...initial, accepted }),
    "web2-signing-sidecar.json": json({ ...initial, accepted, attachment }),
  };
}

export function archiveContext(value: ArchiveInputs) {
  const { host, controller, ...paths } = value;
  const { lease, now, ...records } = host;
  const x = {
    ...structuredClone(paths),
    controller: { inspect: controller.inspect.bind(controller) },
    host: {
      ...structuredClone(records),
      now: now.bind(host),
      lease: {
        installationId: lease.installationId,
        assertHeld: lease.assertHeld.bind(lease),
      },
    },
  };
  const p = verifyRecord(x.host.policy, x.host.trust);
  insist(
    rawDigest(x.proposalDigest) &&
      p.installationId === x.host.lease.installationId &&
      x.previousPath !== x.successorPath &&
      [x.previousPath, x.successorPath].every(
        (f) => isAbsolute(f) && resolve(f) === f,
      ),
    changed,
    409,
  );
  const dir = p.bindingDirectory;
  const wizard = x.host.wizardDirectory;
  const archives = join(dir, "renewal-archives");
  const digest = (previous: Inventory, successor: Inventory, record: string) =>
    canonicalDigest({
      schema: "pirate.web2-renewal-archive/1",
      installationId: p.installationId,
      policy: canonicalDigest(x.host.policy),
      draft: hashJson(x.draft),
      wizard,
      previousPath: x.previousPath,
      successorPath: x.successorPath,
      proposalDigest: x.proposalDigest,
      previous,
      successor,
      record,
    });
  return { x, dir, wizard, archives, digest };
}

async function readFiles(directory: string, names: string[]) {
  await privateDirectory(directory);
  const result: Inventory = {};
  for (const name of names) {
    insist(
      name === "managed.json" ||
        signing.includes(name) ||
        /^web2-renewal-[a-z0-9-]+\.json$/.test(name),
      changed,
      409,
    );
    result[name] = await readPrivateText(join(directory, name));
  }
  return result;
}

async function source(
  value: ArchiveInputs,
  reader: ConfirmationReader,
  cutoverDigest?: string,
) {
  const { x, dir, wizard, digest } = archiveContext(value);
  await x.host.lease.assertHeld();
  const verified = await reader.confirmedRenewal(structuredClone(x.draft));
  const before = await readRenewalPromotion(x.host, x.draft, x.proposalDigest);
  const grant = verified.attachment.selection.grant;
  const live = await inspectAppliedRenewalWitness(
    x.host,
    x.draft,
    x.controller,
    {
      proposalDigest: x.proposalDigest,
      successor: verified.successor,
      cutoverDigest,
    },
  );
  const previous = await readFiles(
    wizard,
    (await readdir(wizard)).filter((n) => /^web2-(signing|renewal)-/.test(n)),
  );
  previous["managed.json"] = await readPrivateText(x.previousPath);
  const successor = successorFiles(
    verified.attachment,
    await readPrivateText(x.successorPath),
  );
  const record = await readPrivateText(join(dir, promotion));
  const now = x.host.now();
  insist(
    canonical(live) === canonical(verified.host) &&
      verified.reviewDigest === before.proposal.reviewDigest &&
      canonical(verified.attachment) ===
        canonical(before.successor.body.attachment) &&
      canonical(JSON.parse(previous["managed.json"])) ===
        canonical(x.host.previous) &&
      canonical(x.host.previous) === canonical(verified.previous) &&
      canonical(JSON.parse(successor["managed.json"])) ===
        canonical(verified.successor) &&
      canonical(JSON.parse(record)) === canonical(before) &&
      Number.isSafeInteger(now) &&
      now >= grant.validFrom * 1000 &&
      now < grant.expiresAt * 1000,
    changed,
    409,
  );
  await x.host.lease.assertHeld();
  return {
    previous,
    successor,
    record,
    pin: digest(previous, successor, record),
  };
}

export async function reviewRenewalArchive(
  input: ArchiveInputs,
  reader: ConfirmationReader,
  cutoverDigest?: string,
) {
  return (await source(input, reader, cutoverDigest)).pin;
}

export async function readRenewalArchive(input: ArchiveInputs, pin: string) {
  insist(rawDigest(pin), changed, 409);
  const { x, dir, archives, digest } = archiveContext(input);
  await x.host.lease.assertHeld();
  const location = join(archives, pin);
  for (const path of [dir, archives, location]) await privateDirectory(path);
  const a = join(location, "previous"),
    b = join(location, "successor");
  await privateDirectory(a);
  await privateDirectory(b);
  insist(
    canonical((await readdir(location)).sort()) ===
      canonical(["previous", "successor", promotion]) &&
      canonical((await readdir(b)).sort()) ===
        canonical(["managed.json", ...signing].sort()),
    changed,
    409,
  );
  const previous = await readFiles(a, await readdir(a)),
    successor = await readFiles(b, await readdir(b));
  const record = await readPrivateText(join(location, promotion));
  insist(digest(previous, successor, record) === pin, changed, 409);
  const prior = await createWeb2SigningJournal(a);
  const current = await createWeb2SigningJournal(b);
  const saved = await prior.renewal();
  const next = await current.settled();
  insist(
    saved?.confirmed &&
      saved.receipt &&
      next.attachment &&
      canonical(next.attachment) ===
        canonical(JSON.parse(record).successor.body.attachment) &&
      canonical(next.accepted) === canonical(saved.receipt.accepted) &&
      canonical(next.selection) === canonical(saved.intent.selection) &&
      canonical(successorFiles(next.attachment, successor["managed.json"])) ===
        canonical(successor),
    changed,
    409,
  );
  await x.host.lease.assertHeld();
  return { previous, successor, record };
}

async function copy(path: string, bytes: string) {
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(bytes);
    await file.sync();
  } finally {
    await file.close();
  }
}

// Called only under the foreground owner's exclusive operation queue. An
// incomplete staging directory is never a source of recovery authority.
export async function stageRenewalArchive(
  input: ArchiveInputs,
  reader: ConfirmationReader,
  pin: string,
) {
  const { x, dir, archives } = archiveContext(input);
  const snapshot = await source(x, reader);
  insist(pin === snapshot.pin, changed, 409);
  try {
    await mkdir(archives, { mode: 0o700 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  await privateDirectory(archives);
  await syncDirectory(dir);
  if (!(await readdir(archives)).includes(pin)) {
    const temp = join(archives, "stage-" + randomUUID());
    await mkdir(temp, { mode: 0o700 });
    try {
      for (const slot of ["previous", "successor"] as const) {
        const path = join(temp, slot);
        await mkdir(path, { mode: 0o700 });
        for (const [name, bytes] of Object.entries(snapshot[slot]))
          await copy(join(path, name), bytes);
        await syncDirectory(path);
      }
      await copy(join(temp, promotion), snapshot.record);
      await syncDirectory(temp);
      await x.host.lease.assertHeld();
      await rename(temp, join(archives, pin));
    } finally {
      await rm(temp, { force: true, recursive: true });
    }
  }
  await syncDirectory(archives);
  await readRenewalArchive(x, pin);
}
