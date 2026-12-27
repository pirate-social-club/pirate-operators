import { sha256 } from "viem";
import { bytes32, insist, object } from "../community/common.ts";
import {
  providerFetch,
  providerJson,
  providerRequest,
  type ProviderDeadlineTimer,
  type ProviderResponse,
  type ProviderTransport,
} from "../moderation/provider-http.ts";
import {
  type CatalogEnrollment,
  type CatalogFile,
  type CatalogLookup,
  type RecognitionCatalog,
  type Recording,
} from "./model.ts";
import { uploadOutcome } from "./provider-answers.ts";

export interface CatalogProviderOptions {
  namespace: string;
  origin: string;
  bucketId: string;
  token: string;
  transport?: ProviderTransport;
  /** Upload deadline clock; tests substitute a fake one. */
  timer?: ProviderDeadlineTimer;
  received(
    kind: "lookup" | "upload" | "delete",
    recording: Recording,
    receipt: ProviderResponse,
  ): Promise<void>;
}
// Legacy rows without an enrollment cannot prove either zero or an earlier
// upload. Accept explicit nonnegative integers and their decimal text form.
function listedEnrollment(value: unknown): number | null {
  const n = typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value) ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export interface ReplayCatalog extends RecognitionCatalog {
  confirmsRemoval?(r: Recording, receipt: ProviderResponse, enrollment: CatalogEnrollment): boolean;
}

/** Fresh release catalog only. No bucket discovery, provisioning, import or fallback. */
export function acrCatalog(
  options: CatalogProviderOptions,
): ReplayCatalog {
  const namespace = bytes32(options.namespace),
    origin = new URL(options.origin);
  insist(
    origin.protocol === "https:" &&
      origin.origin === options.origin &&
      ["api-v2.acrcloud.com", "us-api-v2.acrcloud.com"].includes(
        origin.hostname,
      ) &&
      /^[1-9][0-9]*$/.test(options.bucketId) &&
      options.token.length >= 8,
    "recognition_catalog_unconfigured",
    503,
  );
  /** Files that earlier songs left share the title, so there can be several. */
  const PER_PAGE = 20;
  const base = `${origin.origin}/api/buckets/${options.bucketId}/files`,
    title = (r: Recording) => `pirate-${r.recording_id.slice(2)}`;
  const send = async (
    kind: "lookup" | "upload" | "delete",
    r: Recording,
    url: string,
    method: string,
    signal: AbortSignal,
    beforeSend: () => Promise<void>,
    body?: FormData,
  ) => {
    insist(r.namespace === namespace, "recognition_namespace_mismatch", 403);
    const request = new Request(url, {
      method,
      redirect: "manual",
      signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
      headers: {
        accept: "application/json",
        authorization: `Bearer ${options.token}`,
      },
      body,
    });
    return providerRequest(
      request,
      {
        async request(req) {
          await beforeSend();
          signal.throwIfAborted();
          return (options.transport ?? providerFetch).request(req);
        },
      },
      (receipt) => options.received(kind, r, receipt),
    );
  };
  const matches = (r: Recording, meta?: Record<string, unknown>) =>
    meta?.namespace === namespace && meta.recording_id === r.recording_id && meta.audio_sha256 === r.audio_sha256;
  const decode = (r: Recording, input: unknown): CatalogFile => {
    const v = object(input),
      meta = object(v.user_defined);
    insist(
      v.title === title(r) &&
        String(v.bucket_id) === options.bucketId &&
        matches(r, meta) &&
        /^[1-9][0-9]*$/.test(String(v.id)) &&
        typeof v.acr_id === "string" &&
        v.acr_id.length > 0 &&
        v.acr_id.length <= 512 &&
        (v.state === -1 || v.state === 0 || v.state === 1),
      "recognition_catalog_record_invalid",
      503,
    );
    return {
      namespace,
      recordingId: r.recording_id,
      audioSha256: r.audio_sha256,
      fileId: String(v.id),
      matchId: v.acr_id,
      state: v.state === 1 ? "ready" : v.state === 0 ? "processing" : "error",
    };
  };
  const markedFiles = (r: Recording, listed: unknown[]) => listed.flatMap(row => {
    try {
      const file = decode(r, row), meta = object(object(row).user_defined);
      return [{ row, file, enrollment: listedEnrollment(meta.enrollment), uploadAttempt: listedEnrollment(meta.upload_attempt) }];
    } catch {
      return [];
    }
  });
  const different = (value: unknown, expected: string) => {
    if (value == null || value === expected) return false;
    try { return bytes32(value) !== expected; } catch { return false; }
  };
  const id = (value: unknown) => typeof value === "string" || Number.isSafeInteger(value) ? String(value) : "";
  // Only a valid conflicting identity rules out a same-bucket title match.
  // Missing or malformed metadata supplies no evidence either way.
  const sibling = (r: Recording, row: Record<string, unknown> | null) => {
    if (row?.title !== title(r) || id(row.bucket_id) !== options.bucketId ||
      !/^[1-9][0-9]*$/.test(id(row.id))) return;
    const meta = row.user_defined as Record<string, unknown> | undefined;
    const foreign = different(meta?.namespace, namespace) || different(meta?.recording_id, r.recording_id) ||
      different(meta?.audio_sha256, r.audio_sha256);
    return { fileId: String(row.id), foreign, marker: matches(r, meta) ? meta : undefined };
  };
  const lookup = (r: Recording, response: ProviderResponse, { current, earlier }: CatalogEnrollment): CatalogLookup => {
    if (response.status === 429 || response.status >= 500)
      return { outcome: "retryable" };
    const data = providerJson(response),
      listed = data.data;
    insist(Array.isArray(listed), "recognition_catalog_listing_invalid", 503);
    const meta = data.meta === undefined ? null : object(data.meta),
      links = data.links === undefined ? null : object(data.links),
      // Other rows can share the title. Only the full marker proves a file ours.
      marked = markedFiles(r, listed),
      known = marked.find(({ file }) => file.fileId === r.provider_file_id);
    if (known) return { outcome: "exact", file: known.file };
    // Event IDs are global. Only an earlier enrollment of this recording
    // can rule out a title that otherwise looks like the current upload.
    const old = new Set(marked.filter((m) => m.enrollment !== null && earlier.has(m.enrollment)).map((m) => m.row)),
      rows = listed.filter((row) => !old.has(row)),
      own = marked.filter((m) => m.enrollment === current).map((m) => m.file);
    if (
      listed.length >= PER_PAGE ||
      data.next_page_url ||
      links?.next ||
      (typeof meta?.last_page === "number" && meta.last_page > 1) ||
      (typeof data.last_page === "number" && data.last_page > 1)
    )
      return { outcome: "ambiguous", files: own };
    const exact = rows.filter((v) => object(v).title === title(r) &&
      (r.state !== "deleting" || !sibling(r, v)?.foreign));
    if (exact.length === 0) return { outcome: "none" };
    if (exact.length !== 1)
      return own.length === 1
        ? { outcome: "exact", file: own[0]! }
        : { outcome: "ambiguous", files: own };
    return own.length === 1 ? { outcome: "exact", file: own[0]! } : { outcome: "none", unproven: true };
  };
  return {
    receiptCopies(kind, r, receipt) {
      // Only a successful, intact response can supply provider file rows.
      let data: unknown;
      try { data = providerJson(receipt).data; } catch { return []; }
      const rows = kind === "receipt:upload" ? [data] : data;
      if (!Array.isArray(rows)) return [];
      const marked = markedFiles(r, rows);
      const copies = marked.map(m => ({ fileId: m.file.fileId, enrollment: m.enrollment, uploadAttempt: m.uploadAttempt }));
      if (marked.length === rows.length) return copies;
      // A marker survives missing processing fields. It can prove an
      // obligation here, but only find() can select a file for removal.
      const decoded = new Set(marked.map(m => m.row));
      const partial = rows.flatMap(row => {
        const match = !decoded.has(row) && sibling(r, row);
        // Uploads count as copies of this send. Only listings track title-only rows.
        if (!match || (kind === "receipt:upload" && !match.marker)) return [];
        const { fileId, foreign, marker } = match;
        return [{ fileId, foreign, unmarked: !marker, enrollment: listedEnrollment(marker?.enrollment),
          uploadAttempt: listedEnrollment(marker?.upload_attempt) }];
      });
      return [...copies, ...partial];
    },
    confirmsRemoval(r, receipt, enrollment) {
      try {
        const result = lookup({ ...r, provider_file_id: null }, receipt, enrollment);
        return result.outcome === "none" && !result.unproven;
      } catch {
        return false;
      }
    },
    async find(r, signal, beforeSend, enrollment): Promise<CatalogLookup> {
      const url = new URL(base);
      url.search = new URLSearchParams({
        search: title(r),
        page: "1",
        per_page: String(PER_PAGE),
        sort: "id",
        order: "asc",
      }).toString();
      const response = await send(
        "lookup",
        r,
        url.href,
        "GET",
        signal,
        beforeSend,
      );
      return lookup(r, response, enrollment);
    },
    async upload(r, audio, signal, dispatch, enrollment) {
      insist(r.namespace === namespace, "recognition_namespace_mismatch", 403);
      insist(
        audio.byteLength === r.audio_bytes && sha256(audio) === r.audio_sha256,
        "recognition_audio_changed",
        409,
      );
      const body = new FormData();
      body.set("title", title(r));
      body.set("data_type", "audio");
      body.set(
        "user_defined",
        JSON.stringify({
          namespace,
          recording_id: r.recording_id,
          audio_sha256: r.audio_sha256,
          enrollment,
          // Optional for old files. This distinguishes sends, never ownership.
          upload_attempt: r.attempt,
        }),
      );
      body.set(
        "file",
        new Blob([new Uint8Array(audio)], { type: "audio/mpeg" }),
        "recording.mp3",
      );
      // The checks, the journal and the deadline run through dispatch: the
      // 30-second deadline is armed after the journal, immediately before the
      // transport call. Any exception from the transport call on, including
      // a lost receipt, stays unknown.
      const response = await providerRequest(
        new Request(base, {
          method: "POST",
          redirect: "manual",
          headers: {
            accept: "application/json",
            authorization: `Bearer ${options.token}`,
          },
          body,
        }),
        options.transport ?? providerFetch,
        (receipt) => options.received("upload", r, receipt),
        undefined,
        { deadlineMs: 30000, ...dispatch, signal, timer: options.timer },
      );
      const outcome = uploadOutcome(response);
      if (outcome !== "accepted") return { outcome };
      return {
        outcome: "accepted",
        file: decode(r, providerJson(response).data),
      };
    },
    async remove(r, signal, beforeSend) {
      insist(
        r.state === "deleting" &&
          r.provider_file_id &&
          /^[1-9][0-9]*$/.test(r.provider_file_id),
        "recognition_delete_identity_missing",
        409,
      );
      const response = await send(
        "delete",
        r,
        `${base}/${r.provider_file_id}`,
        "DELETE",
        signal,
        beforeSend,
      );
      return response.status === 404 ||
        (response.status >= 200 && response.status < 300)
        ? "deleted"
        : "unknown";
    },
  };
}
