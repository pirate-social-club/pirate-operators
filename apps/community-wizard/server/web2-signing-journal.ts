import { publishingAttachment } from "../../../deploy/linux/web2-publishing-attachment.ts";
import { constants } from "node:fs";
import type { RenewalConsentReceipt } from "./web2-renewal-consent.ts";
import { open, readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  canonical,
  exact,
  hashJson,
  insist,
  object,
} from "../../../packages/community/common.ts";
import { requireOwnerGrantTime } from "../../../packages/release/owner-grant.ts";
import type {
  ConfiguredGrantSelection,
  Web2PublishingAttachment,
} from "../../../deploy/linux/web2-operator-inputs.ts";
import type {
  OwnerAuthorization,
  SignedOwnerAuthorization,
} from "../../../packages/community/owner-authorization.ts";

export interface RenewalIntent {
  schema: "pirate.web2-renewal-intent/1";
  predecessorDigest: `0x${string}`;
  bindingDigest: `0x${string}`;
  selection: ConfiguredGrantSelection;
}
export interface SigningJournal {
  schema: "pirate.web2-signing-sidecar/1";
  selection: ConfiguredGrantSelection;
  custodyBindingDigest: `0x${string}`;
  authorization: OwnerAuthorization;
  accepted: SignedOwnerAuthorization | null;
  attachmentPending: boolean;
  attachment: Web2PublishingAttachment | null;
}
/** Separate immutable selection/accepted originals survive a missing or stale
 * current observation. A failed sync never permits the next external effect. */
export async function createWeb2SigningJournal(directory: string) {
  const path = join(directory, "web2-signing-sidecar.json");
  async function syncParent() {
    const file = await open(directory, "r");
    try {
      await file.sync();
    } finally {
      await file.close();
    }
  }
  async function read<T = SigningJournal>(name: string): Promise<T | null> {
    try {
      const file = await open(
        join(directory, name),
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      try {
        const meta = await file.stat();
        insist(
          meta.isFile() &&
            meta.nlink === 1 &&
            meta.uid === process.getuid!() &&
            !(meta.mode & 0o077) &&
            meta.size <= 262144,
          "web2_signing_original_unreadable",
          503,
        );
        // Only ENOENT means missing. A JSON null must never release a hold.
        return object(JSON.parse(await file.readFile("utf8"))) as T;
      } finally {
        await file.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
  async function original(name: string, value: unknown, exclusive = false) {
    const bytes = JSON.stringify(value) + "\n";
    let file;
    try {
      file = await open(join(directory, name), "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // Only the exclusive creator may dispatch an attempt, even on identical bytes.
      insist(!exclusive, "web2_renewal_conflict", 409);
      insist(
        canonical(await read(name)) === canonical(value),
        "web2_signing_original_changed",
        409,
      );
      file = await open(
        join(directory, name),
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
    }
    try {
      if ((await file.stat()).size === 0) await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    await syncParent();
  }
  async function retained() {
    const selected = await read("web2-signing-selection.json"),
      accepted = await read("web2-signing-accepted.json");
    let current = await read("web2-signing-sidecar.json");
    const marker = await read<{ schema: string; selectionDigest: string }>(
      "web2-signing-initialized.json",
    );
    if (marker) {
      exact(object(marker), ["schema", "selectionDigest"]);
      insist(
        marker.schema === "pirate.web2-signing-initialized/1" &&
          selected?.selection.selectionDigest === marker.selectionDigest,
        "web2_signing_original_changed",
        409,
      );
    }
    if (accepted)
      current = {
        ...accepted,
        attachmentPending: current?.attachmentPending ?? false,
        attachment: current?.attachment ?? null,
      };
    else if (!current && selected) current = selected;
    if (current) {
      exact(object(current), [
        "schema",
        "selection",
        "custodyBindingDigest",
        "authorization",
        "accepted",
        "attachmentPending",
        "attachment",
      ]);
      insist(
        current.schema === "pirate.web2-signing-sidecar/1" &&
          selected &&
          canonical({
            ...current,
            accepted: null,
            attachmentPending: false,
            attachment: null,
          }) === canonical(selected),
        "web2_signing_original_changed",
        409,
      );
    }
    return current;
  }
  // Renewal cannot use ordinary recovery from a single surviving copy.
  async function settled() {
    const j = await retained();
    insist(
      j?.accepted &&
        j.attachment &&
        j.attachmentPending === false &&
        canonical(await read("web2-signing-sidecar.json")) === canonical(j) &&
        canonical(await read("web2-signing-initialized.json")) ===
          canonical({
            schema: "pirate.web2-signing-initialized/1",
            selectionDigest: j.selection.selectionDigest,
          }) &&
        canonical(await read("web2-signing-accepted.json")) ===
          canonical({ ...j, attachment: null }),
      "web2_renewal_unsettled",
      409,
    );
    return j;
  }
  const intentName = "web2-renewal-intent.json",
    pendingName = "web2-renewal-pending.json";
  function pending(intent: RenewalIntent) {
    return {
      schema: "pirate.web2-renewal-pending/1",
      reviewDigest: hashJson(intent),
    };
  }
  // One outstanding cycle. Never adopt another intent's receipt, including
  // after a missing intent or pending marker. Cutover must archive them together.
  const consentPrefix = "web2-renewal-consent-";
  const consentName = (intent: RenewalIntent) =>
    consentPrefix + hashJson(intent) + ".json";
  const conflict = "web2_renewal_conflict";
  const attemptName = (intent: RenewalIntent, number: number) =>
    "web2-renewal-attaching-" + hashJson(intent) + "-" + number + ".json";
  const confirmedName = (intent: RenewalIntent) =>
    "web2-renewal-attached-" + hashJson(intent) + ".json";
  function attempt(consent: RenewalConsentReceipt, number: number) {
    const body = {
      schema: "pirate.web2-renewal-attaching/1",
      reviewDigest: consent.reviewDigest,
      requestDigest: consent.requestDigest,
      selectionDigest: consent.selectionDigest,
      consentDigest: consent.digest,
      number,
    };
    return { ...body, digest: hashJson(body) };
  }
  function confirmation(
    intent: RenewalIntent,
    consent: RenewalConsentReceipt,
    number: number,
    predecessor: SigningJournal,
  ) {
    const original = {
      schema: "pirate.web2-publishing-attachment/1" as const,
      selection: intent.selection,
      authorization: consent.accepted,
      custodyBindingDigest: predecessor.custodyBindingDigest,
    };
    const body = {
      schema: "pirate.web2-renewal-attached/1",
      attemptDigest: attempt(consent, number).digest,
      attachment: publishingAttachment({
        ...original,
        digest: hashJson(original),
      }),
    };
    return { ...body, digest: hashJson(body) };
  }
  let value = await retained();
  return {
    get value() {
      return value ? structuredClone(value) : null;
    },
    settled,
    async renewal() {
      const saved = await read<{ intent: RenewalIntent; reviewDigest: string }>(
        intentName,
      );
      const marker = await read(pendingName);
      const names = new Set(
        (await readdir(directory)).filter(
          (name) =>
            name.startsWith("web2-renewal-") &&
            name !== intentName &&
            name !== pendingName,
        ),
      );
      if (!saved && !marker && !names.size) return null;
      insist(saved, "web2_renewal_conflict", 409);
      const predecessor = await settled();
      exact(object(saved), ["intent", "reviewDigest"]);
      object(saved.intent);
      insist(
        saved.reviewDigest === hashJson(saved.intent) &&
          saved.intent.predecessorDigest === hashJson(predecessor) &&
          (!marker || canonical(marker) === canonical(pending(saved.intent))),
        "web2_renewal_conflict",
        409,
      );
      const { intent } = saved;
      let receipt: RenewalConsentReceipt | null = null;
      let attempts = 0,
        confirmed = false;
      if (names.size) {
        insist(marker && names.delete(consentName(intent)), conflict, 409);
        receipt = await read<RenewalConsentReceipt>(consentName(intent));
        insist(receipt, conflict, 409);
        // Require a contiguous sequence. A foreign, missing or orphaned record
        // can never be treated as a new opportunity to dispatch.
        while (names.delete(attemptName(intent, attempts + 1))) {
          attempts++;
          insist(
            canonical(await read(attemptName(intent, attempts))) ===
              canonical(attempt(receipt, attempts)),
            conflict,
            409,
          );
        }
        confirmed = names.delete(confirmedName(intent));
        if (confirmed)
          insist(
            attempts &&
              canonical(await read(confirmedName(intent))) ===
                canonical(confirmation(intent, receipt, attempts, predecessor)),
            conflict,
            409,
          );
        insist(!names.size, conflict, 409);
      }
      return { intent, pending: Boolean(marker), receipt, attempts, confirmed };
    },
    async retainAttachment(
      intent: RenewalIntent,
      receipt: RenewalConsentReceipt,
      attempts: number,
      phase: "attaching" | "attached",
      now: () => number,
    ) {
      const saved = await this.renewal();
      insist(
        saved?.pending &&
          canonical(saved.intent) === canonical(intent) &&
          canonical(saved.receipt) === canonical(receipt) &&
          saved.attempts === attempts &&
          !saved.confirmed,
        conflict,
        409,
      );
      requireOwnerGrantTime(intent.selection.grant, now());
      if (phase === "attaching")
        await original(
          attemptName(intent, attempts + 1),
          attempt(receipt, attempts + 1),
          true,
        );
      else {
        insist(attempts > 0, conflict, 409);
        await original(
          confirmedName(intent),
          confirmation(intent, receipt, attempts, await settled()),
        );
      }
    },
    async retainConsent(
      intent: RenewalIntent,
      receipt: RenewalConsentReceipt,
      now: () => number,
    ) {
      const saved = await this.renewal();
      insist(
        saved?.pending &&
          canonical(saved.intent) === canonical(intent) &&
          receipt.reviewDigest === hashJson(intent),
        "web2_renewal_conflict",
        409,
      );
      requireOwnerGrantTime(intent.selection.grant, now());
      await original(consentName(intent), receipt);
    },
    async retainRenewal(
      intent: RenewalIntent,
      prepared: boolean,
      now: () => number,
    ) {
      insist(
        intent.predecessorDigest === hashJson(await settled()),
        "web2_renewal_conflict",
        409,
      );
      requireOwnerGrantTime(intent.selection.grant, now());
      await original(intentName, { intent, reviewDigest: hashJson(intent) });
      if (prepared) {
        requireOwnerGrantTime(intent.selection.grant, now());
        await original(pendingName, pending(intent));
      }
    },
    async reload() {
      const next = await retained();
      if (value) {
        insist(
          next &&
            canonical({
              ...next,
              accepted: null,
              attachmentPending: false,
              attachment: null,
            }) ===
              canonical({
                ...value,
                accepted: null,
                attachmentPending: false,
                attachment: null,
              }),
          "web2_signing_original_changed",
          409,
        );
        if (value.accepted)
          insist(
            !next.accepted ||
              canonical(next.accepted) === canonical(value.accepted),
            "web2_original_authorization_changed",
            409,
          );
        if (value.attachment)
          insist(
            canonical(next.attachment) === canonical(value.attachment),
            "web2_publishing_attachment_changed",
            409,
          );
        // A failed local persistence attempt cannot release its candidate fence.
        value = { ...next, accepted: value.accepted ?? next.accepted };
      } else value = next;
    },
    async save(next: SigningJournal) {
      if (value) {
        insist(
          canonical({
            ...next,
            accepted: null,
            attachmentPending: false,
            attachment: null,
          }) ===
            canonical({
              ...value,
              accepted: null,
              attachmentPending: false,
              attachment: null,
            }),
          "web2_signing_original_changed",
          409,
        );
        if (value.accepted)
          insist(
            canonical(next.accepted) === canonical(value.accepted),
            "web2_original_authorization_changed",
            409,
          );
        if (value.attachment)
          insist(
            canonical(next.attachment) === canonical(value.attachment),
            "web2_publishing_attachment_changed",
            409,
          );
      }
      // Fence a submitted/verified candidate in memory even if persistence
      // fails. This runner can only re-sync these same accepted bytes.
      value = structuredClone(next);
      await original("web2-signing-selection.json", {
        ...next,
        accepted: null,
        attachmentPending: false,
        attachment: null,
      });
      await original("web2-signing-initialized.json", {
        schema: "pirate.web2-signing-initialized/1",
        selectionDigest: next.selection.selectionDigest,
      });
      if (next.accepted)
        await original("web2-signing-accepted.json", {
          ...next,
          attachmentPending: false,
          attachment: null,
        });
      const temporary = path + "." + randomUUID(),
        file = await open(temporary, "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify(next) + "\n");
        await file.sync();
        await file.close();
        await rename(temporary, path);
        await syncParent();
        value = structuredClone(next);
      } finally {
        await file.close().catch(() => {});
        await unlink(temporary).catch(() => {});
      }
    },
  };
}
