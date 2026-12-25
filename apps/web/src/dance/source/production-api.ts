import type { AnyDanceReview, DanceCapture } from "../capture.ts";
import type {
  DanceOperatorQueue,
  DanceOperatorReview,
  DanceReceipt,
  DanceVerdict,
} from "../../../../../packages/dance/contracts.ts";
import { sameDanceTarget, validDanceTarget, type DanceCataloguePage,
  type DanceProductionTarget, type DanceReferenceGrant, type DanceGuideGrant } from "../../../../../packages/dance/production.ts";
import { DanceClientError } from "../client.ts";
import { assertDanceReview } from "./dance-review-api.ts";
import { assertCapture, captureTarget, type DanceCatalogue } from "./ports.ts";
import type { createProductionDanceAccount } from "./production-account.ts";

const OPERATOR_REVIEW_KEYS = new Set([
  "version",
  "reviewId",
  "revision",
  "communityId",
  "songKey",
  "songRevision",
  "audioSha256",
  "reference",
  "offerId",
  "startSample",
  "durationSamples",
  "rubricText",
  "mediaId",
  "reviewDeadlineMs",
  "state",
]);

function assertOperatorDisclosure(d: unknown) {
  if (!d || typeof d !== "object" || Array.isArray(d))
    throw Error("dance_review_target_mismatch");
  const obj = d as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (
    keys.length !== 2 ||
    !keys.includes("version") ||
    !keys.includes("text") ||
    typeof obj.version !== "string" ||
    !/^[a-zA-Z0-9_:-]{1,128}$/.test(obj.version) ||
    typeof obj.text !== "string" ||
    obj.text.trim().length === 0
  )
    throw Error("dance_review_target_mismatch");
}

function assertOperatorReview(r: DanceOperatorReview, communityId: string) {
  if (!r || typeof r !== "object" || Array.isArray(r))
    throw Error("dance_review_target_mismatch");
  const keys = Object.keys(r);
  const hasDisclosure = Object.prototype.hasOwnProperty.call(r, "reviewDisclosure");
  const expectedCount = OPERATOR_REVIEW_KEYS.size + (hasDisclosure ? 1 : 0);
  if (
    keys.length !== expectedCount ||
    keys.some((k) => !OPERATOR_REVIEW_KEYS.has(k) && k !== "reviewDisclosure")
  )
    throw Error("dance_review_target_mismatch");
  if (hasDisclosure) assertOperatorDisclosure(r.reviewDisclosure);
  if (
    r.version !== "pirate.dance-operator-review/1" ||
    r.communityId !== communityId ||
    r.state !== "awaiting_review" ||
    !/^0x[0-9a-f]{64}$/.test(r.reviewId) ||
    !Number.isSafeInteger(r.revision) ||
    r.revision < 1 ||
    !/^0x[0-9a-f]{64}$/.test(r.songKey) ||
    !Number.isSafeInteger(r.songRevision) ||
    r.songRevision < 1 ||
    !/^0x[0-9a-f]{64}$/.test(r.audioSha256) ||
    !Number.isSafeInteger(r.startSample) ||
    r.startSample < 0 ||
    !Number.isSafeInteger(r.durationSamples) ||
    r.durationSamples < 288000 ||
    typeof r.rubricText !== "string" ||
    !/^[a-f0-9-]{36}$/.test(r.mediaId) ||
    !Number.isSafeInteger(r.reviewDeadlineMs) ||
    r.reviewDeadlineMs <= 0
  )
    throw Error("dance_review_target_mismatch");
  if (
    r.offerId !== null &&
    (typeof r.offerId !== "string" || !/^[a-zA-Z0-9_:-]{1,128}$/.test(r.offerId))
  )
    throw Error("dance_review_target_mismatch");
  if (
    r.reference !== null &&
    (!r.reference ||
      typeof r.reference !== "object" ||
      typeof r.reference.id !== "string" ||
      !Number.isSafeInteger(r.reference.revision) ||
      r.reference.revision < 1)
  )
    throw Error("dance_review_target_mismatch");
}

const RECEIPT_KEYS = new Set([
  "version",
  "commandId",
  "reviewId",
  "revision",
  "state",
  "intentId",
]);

function assertBlindReceipt(r: DanceReceipt, reviewId: string, commandId: string) {
  if (!r || typeof r !== "object" || Array.isArray(r))
    throw Error("dance_receipt_invalid");
  const keys = Object.keys(r);
  if (
    keys.length !== RECEIPT_KEYS.size ||
    keys.some((k) => !RECEIPT_KEYS.has(k))
  )
    throw Error("dance_receipt_invalid");
  if (
    r.version !== "pirate.dance/1" ||
    r.reviewId !== reviewId ||
    r.commandId !== commandId ||
    !Number.isSafeInteger(r.revision) ||
    r.revision < 1
  )
    throw Error("dance_receipt_invalid");
}

export function createProductionDanceApi(input: {
  owner: ReturnType<typeof createProductionDanceAccount>;
  fetcher?: typeof fetch;
}) {
  const lifetime = new AbortController();
  const unsubscribe = input.owner.account.subscribe(() => lifetime.abort());
  async function get<T>(path: string, signal: AbortSignal): Promise<T> {
    const owner = input.owner.currentOwner();
    if (!owner || lifetime.signal.aborted) throw new DanceClientError("dance_account_changed");
    const check = () => {
      signal.throwIfAborted();
      const fresh = input.owner.currentOwner();
      if (lifetime.signal.aborted || !fresh || fresh.communityId !== owner.communityId ||
        fresh.accountId !== owner.accountId || fresh.sessionKey !== owner.sessionKey || fresh.csrf !== owner.csrf)
        throw new DanceClientError("dance_account_changed");
    };
    check();
    const response = await (input.fetcher ?? fetch)("/api/dance/" + path, {
      credentials: "same-origin", cache: "no-store", redirect: "error",
      signal: AbortSignal.any([signal, lifetime.signal]),
      headers: { "x-dance-account": owner.accountId },
    });
    check();
    // Headers are authoritative. Do not await a proxy's stalled denial body.
    if (response.status === 401 || response.status === 403) {
      input.owner.deny(response.status);
      throw new DanceClientError("dance_request_denied", false, response.status);
    }
    let value: unknown;
    try { value = await response.json(); }
    catch { check(); throw new DanceClientError("dance_response_unavailable", false, response.status); }
    check();
    if (!response.ok) throw new DanceClientError(
      value && typeof value === "object" && "error" in value && typeof value.error === "string"
        ? value.error : "dance_request_refused", false, response.status,
    );
    return value as T;
  }
  async function post<T>(path: string, body: unknown, signal: AbortSignal, outlivesPage = false): Promise<T> {
    const owner = input.owner.currentOwner();
    if (!owner || lifetime.signal.aborted) throw new DanceClientError("dance_account_changed");
    const check = () => {
      signal.throwIfAborted();
      const fresh = input.owner.currentOwner();
      if (lifetime.signal.aborted || !fresh || fresh.communityId !== owner.communityId ||
        fresh.accountId !== owner.accountId || fresh.sessionKey !== owner.sessionKey || fresh.csrf !== owner.csrf)
        throw new DanceClientError("dance_account_changed");
    };
    check();
    const response = await (input.fetcher ?? fetch)("/api/dance/" + path, {
      method: "POST",
      keepalive: outlivesPage,
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      ...(outlivesPage ? {} : { signal: AbortSignal.any([signal, lifetime.signal]) }),
      headers: {
        "content-type": "application/json",
        "x-csrf-token": owner.csrf,
        "x-dance-account": owner.accountId,
      },
      body: JSON.stringify(body),
    });
    check();
    if (response.status === 401 || response.status === 403) {
      input.owner.deny(response.status);
      throw new DanceClientError("dance_request_denied", false, response.status);
    }
    let value: unknown;
    try { value = await response.json(); }
    catch { check(); throw new DanceClientError("dance_response_unavailable", false, response.status); }
    check();
    if (!response.ok) throw new DanceClientError(
      value && typeof value === "object" && "error" in value && typeof value.error === "string"
        ? value.error : "dance_request_refused", false, response.status,
    );
    return value as T;
  }
  const targetQuery = (target: DanceProductionTarget) => {
    if (!validDanceTarget(target)) throw Error("dance_preparation_target_changed");
    return "target=" + encodeURIComponent(JSON.stringify({ communityId: target.communityId,
      songKey: target.songKey, songRevision: target.songRevision, audioSha256: target.audioSha256,
      reference: target.reference ? { id: target.reference.id, revision: target.reference.revision } : null,
      offerId: target.offerId }));
  };
  const catalogue: DanceCatalogue = {
    async options(query, signal) {
      const owner = input.owner.currentOwner();
      if (!owner || owner.communityId !== query.communityId || owner.accountId !== query.accountId)
        throw new DanceClientError("dance_account_changed");
      const p = new URLSearchParams({ songKey: query.songKey });
      if (query.cursor) p.set("cursor", query.cursor);
      const page = await get<DanceCataloguePage>("catalogue?" + p, signal);
      if (page.version !== "pirate.dance-catalogue/1" || page.communityId !== query.communityId ||
        page.accountId !== query.accountId || !Array.isArray(page.choices) ||
        page.choices.length > 100 || typeof page.owner !== "boolean" ||
        !(page.cursor === null || typeof page.cursor === "string") ||
        !page.consent || typeof page.consent.version !== "string" || !page.consent.version ||
        typeof page.consent.text !== "string" ||
        !/^0x[0-9a-f]{64}$/.test(page.consent.termsHash) ||
        !/^0x[0-9a-f]{64}$/.test(page.consent.publicityPolicyHash) ||
        !["admitted", "review_pending"].includes(page.consent.admission) ||
        page.choices.some((c: DanceCataloguePage["choices"][number]) => !validDanceTarget(c) || c.communityId !== query.communityId ||
          c.songKey !== query.songKey || typeof c.title !== "string" || !c.title ||
          !Number.isSafeInteger(c.durationMs) || c.durationMs < 6000 || c.durationMs > 30000 ||
          !["ready", "pending", "unavailable"].includes(c.playback) || typeof c.recordingAllowed !== "boolean"))
        throw Error("dance_catalogue_binding_mismatch");
      return page;
    },
    async latest(scope, signal) {
      const r = await get<AnyDanceReview | null>("latest?" + targetQuery(scope), signal);
      if (r !== null) assertDanceReview(r, scope);
      return r;
    },
  };
  return {
    catalogue,
    async songKeyForPost(postId: string, signal: AbortSignal) {
      if (!/^0x[0-9a-f]{64}$/.test(postId)) throw Error("dance_song_target_changed");
      const owner = input.owner.currentOwner();
      const r = await get<{ version: string; communityId: string; accountId: string;
        postId: string; songKey: string; bindingOnly: boolean }>("songs/" + postId, signal);
      if (!owner || r.version !== "pirate.dance-song-key/1" || r.communityId !== owner.communityId ||
        r.accountId !== owner.accountId || r.postId !== postId || r.bindingOnly !== true ||
        !/^0x[0-9a-f]{64}$/.test(r.songKey) || /^0x0+$/.test(r.songKey)) throw Error("dance_song_target_changed");
      return r.songKey;
    },
    async review(id: string, signal: AbortSignal) {
      if (!/^[a-zA-Z0-9_:-]{1,128}$/.test(id)) throw Error("dance_review_target_mismatch");
      const r = await get<AnyDanceReview>("reviews/" + encodeURIComponent(id), signal);
      const owner = input.owner.currentOwner();
      if (!owner || r.reviewId !== id || r.capture.learner.accountId !== owner.accountId ||
        r.capture.communityId !== owner.communityId) throw Error("dance_review_target_mismatch");
      assertDanceReview(r, { ...captureTarget(r.capture), ...owner });
      return r;
    },
    async queue(cursor: string | null, signal: AbortSignal): Promise<DanceOperatorQueue> {
      const owner = input.owner.currentOwner();
      if (!owner) throw new DanceClientError("dance_account_changed");
      const query = cursor ? "?cursor=" + encodeURIComponent(cursor) : "";
      const page = await get<DanceOperatorQueue>("queue" + query, signal);
      if (
        page.version !== "pirate.dance-operator-queue/1" ||
        !Array.isArray(page.items) ||
        !(page.cursor === null || typeof page.cursor === "string")
      )
        throw Error("dance_queue_invalid");
      if (Object.prototype.hasOwnProperty.call(page, "reviewDisclosure"))
        assertOperatorDisclosure(page.reviewDisclosure);
      for (const item of page.items) assertOperatorReview(item, owner.communityId);
      return page;
    },
    async operatorReview(id: string, signal: AbortSignal): Promise<DanceOperatorReview> {
      if (!/^[a-zA-Z0-9_:-]{1,128}$/.test(id)) throw Error("dance_review_target_mismatch");
      const owner = input.owner.currentOwner();
      if (!owner) throw new DanceClientError("dance_account_changed");
      const r = await get<DanceOperatorReview>("queue/" + encodeURIComponent(id), signal);
      assertOperatorReview(r, owner.communityId);
      if (r.reviewId !== id) throw Error("dance_review_target_mismatch");
      return r;
    },
    async decide(
      id: string,
      revision: number,
      verdict: DanceVerdict,
      consentVersion: string | undefined,
      signal: AbortSignal,
      commandId: string = crypto.randomUUID(),
    ): Promise<DanceReceipt> {
      if (
        !/^[a-zA-Z0-9_:-]{1,128}$/.test(id) ||
        (consentVersion !== undefined &&
          (typeof consentVersion !== "string" ||
            !/^[a-zA-Z0-9_:-]{1,128}$/.test(consentVersion)))
      )
        throw Error("dance_review_target_mismatch");
      const owner = input.owner.currentOwner();
      if (!owner) throw new DanceClientError("dance_account_changed");
      const receipt = await post<DanceReceipt>(
        "reviews/" + encodeURIComponent(id) + "/verdict",
        {
          commandId,
          revision,
          verdict,
          ...(consentVersion !== undefined ? { consentVersion } : {}),
        },
        signal,
        // The reviewer is told they can leave, so leaving must not cancel it.
        true,
      );
      assertBlindReceipt(receipt, id, commandId);
      return receipt;
    },
    async captureAccess(c: DanceCapture, signal: AbortSignal) {
      const result = await get<{ version: string; capture: DanceCapture }>(
        "captures/" + encodeURIComponent(c.captureId) + "/access", signal,
      );
      if (result.version !== (c.version === "pirate.dance/2" ? "pirate.dance-capture-access/2" : "pirate.dance-capture-access/1") ||
        result.capture.captureId !== c.captureId || result.capture.captureHash !== c.captureHash ||
        JSON.stringify(result.capture) !== JSON.stringify(c)) throw Error("dance_preparation_target_changed");
      assertCapture(result.capture, captureTarget(c));
    },
    guide: (c: DanceCapture, signal: AbortSignal) =>
      get<DanceGuideGrant>("captures/" + encodeURIComponent(c.captureId) + "/guide", signal),
    async reference(target: DanceProductionTarget, signal: AbortSignal) {
      if (!target.reference) throw Error("dance_reference_unavailable");
      const r = await get<DanceReferenceGrant>("reference?" + targetQuery(target), signal);
      if (!validDanceTarget(r.target) || !sameDanceTarget(r.target, target) ||
        typeof r.url !== "string" || !Number.isSafeInteger(r.expiresAt) ||
        !Number.isSafeInteger(r.renewAt) || r.renewAt <= Date.now() ||
        r.expiresAt <= r.renewAt) throw Error("dance_reference_unavailable");
      return { url: r.url, expiresAt: r.expiresAt, renewAt: r.renewAt };
    },
    dispose() { unsubscribe(); lifetime.abort(); },
  };
}
