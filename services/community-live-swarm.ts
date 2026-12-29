import { closeLiveChat } from "./community-live-chat.ts";
// Durable asynchronous Swarm publication for browser-produced live HLS. D1 is
// the cross-instance journal and lease; R2 stores versioned bytes. Immutable
// media uploads use bounded parallelism while feed writes remain ordered.
// Private writer selection and recovery filtering adapted from v26.
import { invalidPaidWriter, readPaidLiveBatch } from "./community-live-writer.ts";
import { captureExpired, segmentTiming, LIVE_GRACE_MS, LIVE_SILENCE_MS, type HostCapture } from "./community-live-health.ts";
import { bindPrivateWriter, privateBee, type PrivateLiveWriter, type BoundPrivateWriter } from "./live-private-writer.ts";
import { Bee, FeedIndex, PrivateKey, Topic, type FeedWriter, type Reference } from "@ethersphere/bee-js";
import { CommunityError } from "../packages/community/common.ts";
import { LIVE_BROADCAST_VERSION, type LiveBroadcastView, type LivePublicationView } from "../packages/community/live.ts";
import { relativeLivePlaylist, type LiveMediaTransport, type LivePublicationJournalEvent, type LiveTransportUpload } from "./community-live-transport.ts";

export interface SwarmLiveConfig {
  readonly nodeUrl: string;
  readonly gatewayUrl: string;
  readonly postageBatchId: string;
  readonly feedPrivateKey: string;
  readonly nodeAuthToken?: string;
}
type PaidPublicationConfig = Omit<SwarmLiveConfig, "postageBatchId"> & {
  readonly paidOwner: string;
  readonly privateWriter?: BoundPrivateWriter;
  readonly hostWallet: string;
};
type PublicationConfig = SwarmLiveConfig | PaidPublicationConfig;
interface PublicationRow {
  communityId: string;
  broadcastId: string;
  feedOwner: string;
  feedTopic: string;
  gatewayUrl: string;
  nextSequence: number;
  leaseOwner?: string;
  leaseExpiresAtMs: number;
  finalSequence?: number;
  finalFeedIndex?: string;
  finalPayloadSha256?: string;
  finalConfirmedAtMs?: number;
  finalError?: string;
}
interface EventRow {
  communityId: string;
  broadcastId: string;
  sequence: number;
  path: string;
  kind: "media" | "playlist" | "master";
  status: "pending" | "uploading" | "confirmed" | "failed" | "skipped";
  byteLength: number;
  receivedAtMs: number;
  attempts: number;
  reference?: string;
  feedIndex?: string;
  payloadSha256?: string;
  confirmedAtMs?: number;
  error?: string;
}
interface LiveFeedWriter {
  downloadPayload(options?: { index: FeedIndex }): ReturnType<FeedWriter["downloadPayload"]>;
  uploadPayload(batch: string, payload: string, options: { index: FeedIndex }): Promise<{ reference: Reference }>;
}
interface Runtime {
  prepaidChecked?: boolean;
  active: Map<number, Promise<void>>;
  feedInFlight?: number;
  deferredSOC?: number;
  feedChain: Promise<void>;
  workerFailures: Map<number, { count: number; error: unknown }>;
  pumping: boolean;
  slice?: { stop: number; expires: number; signal: AbortSignal };
  leaseOwner?: string;
  playablePlaylists: Set<number>;
  blockedPlaylistPath?: string;
  mediaConfirmedVersion: number;
  captureCompletedAtMs: Map<number, number>;
  ingestSha256: Map<number, string>;
  playlistReceipts: Map<number, LivePublicationJournalEvent["playlist"]>;
  workVersion: number;
  wakePromise: Promise<void>;
  wakeResolve: () => void;
  admissionRetryNeeded: boolean;
  admissionRecoveryRunning: boolean;
  pumpPromise?: Promise<void>;
  rewakeAfterPump?: boolean;
}
const PARALLEL_MEDIA_UPLOADS = 8;
const RETRIES = 3;
const LEASE_MS = 90_000;
const UNCLAIMED_RECOVERY_DELAY_MS = 5_000;
const FINALIZE_TIMEOUT_MS = 20_000;
// The first round of a failed media file is RETRIES attempts. Later rounds
// wait 2, 4, 8, 16, then 30 seconds. 160 rounds last about 78 minutes with
// the 30-second cap. Only End or a new PUT renews the limit.
const MEDIA_ATTEMPT_LIMIT = 160 * RETRIES;
// No client waits for a feed POST longer than 20 s. Leave another 10 s before
// sending the same bytes to the same slot again.
const SOC_QUIET_MS = 30_000;
// Bee's own timeout option does not cancel a request, so recovery sets limits.
// A feed call must end before SOC_QUIET_MS lets the same slot be sent again.
const FEED_CALL_MS = 20_000;
/** One read of the last playlist while Resume waits for it. */
const RESUME_READ_MS = 8_000;
const MEDIA_UPLOAD_MS = 60_000;
// How long one broadcast can hold up the recovery of the next one.
const RECOVERY_TURN_MS = 30_000;
// A missing close is sent again at most five times. The waits after those
// sends are 30, 60, 120, 240 and 480 seconds.
const CLOSING_RESENDS = 5;
const closingWait = (resends: number) => SOC_QUIET_MS * 2 ** Math.max(0, resends - 1);
// After that, only look for a late arrival, this often, until the replay expires.
const STOPPED_READ_MS = 600_000;
const SOC_OUTSTANDING = "swarm_paid_soc_outstanding";
// Saved together with a paid playlist's first slot, and replaced just before
// its first feed POST. Only this mark proves that nothing was sent. A row
// without it may have been sent and refused, or come from an older release.
const SOC_UNSENT = "swarm_paid_soc_unsent";
const LEASE_LOST = "swarm_publication_lease_lost";
const PLAYLIST_REFERENCE_SCHEMA = "pirate.live-playlist-reference/1";
const MAX_DIRECT_FEED_PLAYLIST_BYTES = 3_800;
const VIEWER_READ_TIMEOUT_MS = 4_000;
// Share the previous two-attempt budget across the whole playlist read. A
// successful feed lookup should leave time to fetch its referenced object.
const PLAYLIST_RETRY_DELAY_MS = 100;
const PLAYLIST_READ_BUDGET_MS = 2 * VIEWER_READ_TIMEOUT_MS + PLAYLIST_RETRY_DELAY_MS;

interface ViewerRead {
  deadline: number;
  signal: AbortSignal;
  onSlowFeed?: () => void;
  /** Search the feed of a live broadcast instead of reading its newest confirmed slot. */
  search?: boolean;
}

function viewerRemaining(viewer: ViewerRead) {
  const remaining = Math.ceil(viewer.deadline - performance.now());
  if (remaining <= 0 || viewer.signal.aborted) throw new CommunityError("live_playlist_unavailable", 503);
  return remaining;
}

function viewerSignal(viewer: ViewerRead, limit = VIEWER_READ_TIMEOUT_MS) {
  return AbortSignal.any([viewer.signal, AbortSignal.timeout(Math.min(viewerRemaining(viewer), limit))]);
}

function validHex(value: string, length: number, name: string) {
  if (!new RegExp(`^(0x)?[0-9a-fA-F]{${length}}$`).test(value)) throw new Error(name);
  return value.replace(/^0x/, "").toLowerCase();
}
function versionKey(communityId: string, broadcastId: string, event: Pick<EventRow, "sequence" | "path">) {
  return `live/${communityId}/broadcast/${broadcastId}/swarm-version/${String(event.sequence).padStart(8, "0")}/${event.path}`;
}
function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function recoverySleep(ms: number) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms) as unknown as { unref?: () => void };
    timer.unref?.();
  });
}
/** End a call at its limit even if it ignores cancellation. */
async function within<T>(limitMs: number, call: (signal: AbortSignal) => Promise<T>, parent?: AbortSignal): Promise<T> {
  if (parent?.aborted) throw parent.reason ?? new Error("swarm_call_timeout");
  if (limitMs <= 0) throw new Error("swarm_call_timeout");
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([controller.signal, parent]) : controller.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onParentAbort: (() => void) | undefined;
  const expired = new Promise<never>((_, reject) => {
    const abort = () => {
      const error = parent?.aborted ? (parent.reason ?? new Error("swarm_call_timeout")) : new Error("swarm_call_timeout");
      reject(error);
      controller.abort(error);
    };
    timer = setTimeout(abort, limitMs);
    if (parent) {
      onParentAbort = abort;
      parent.addEventListener("abort", abort, { once: true });
    }
  });
  try {
    return await Promise.race([call(signal), expired]);
  } finally {
    clearTimeout(timer);
    if (parent && onParentAbort) parent.removeEventListener("abort", onParentAbort);
  }
}
/** Wait for the work or the limit, whichever is first. The work keeps running. */
async function settlesWithin(work: Promise<unknown>, limitMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), limitMs); });
  try {
    return await Promise.race([work.then(() => true), limit]);
  } finally {
    clearTimeout(timer);
  }
}
function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
function kindOf(path: string): EventRow["kind"] {
  if (path === "live.m3u8") return "playlist";
  if (path.endsWith(".m3u8")) return "master";
  return "media";
}
function referenceHex(value: unknown): string {
  if (typeof value === "string") return validHex(value, 64, "invalid_swarm_reference");
  const row = value as { toHex?: () => string; reference?: unknown };
  if (typeof row?.toHex === "function") return validHex(row.toHex(), 64, "invalid_swarm_reference");
  return referenceHex(row?.reference);
}
async function sha256Hex(bytes: Uint8Array) {
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
  return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
function optionalString(value: unknown) {
  return typeof value === "string" && value ? value : undefined;
}
function publicationRow(row: Record<string, unknown>): PublicationRow {
  return {
    communityId: String(row.community_id),
    broadcastId: String(row.broadcast_id),
    feedOwner: String(row.feed_owner),
    feedTopic: String(row.feed_topic),
    gatewayUrl: String(row.gateway_url),
    nextSequence: Number(row.next_sequence),
    leaseOwner: optionalString(row.lease_owner),
    leaseExpiresAtMs: Number(row.lease_expires_at_ms),
    finalSequence: row.final_sequence == null ? undefined : Number(row.final_sequence),
    finalFeedIndex: optionalString(row.final_feed_index),
    finalPayloadSha256: optionalString(row.final_payload_sha256),
    finalConfirmedAtMs: row.final_confirmed_at_ms == null ? undefined : Number(row.final_confirmed_at_ms),
    finalError: optionalString(row.final_error),
  };
}
function eventRow(row: Record<string, unknown>): EventRow {
  return {
    communityId: String(row.community_id),
    broadcastId: String(row.broadcast_id),
    sequence: Number(row.sequence),
    path: String(row.path),
    kind: String(row.kind) as EventRow["kind"],
    status: String(row.status) as EventRow["status"],
    byteLength: Number(row.byte_length),
    receivedAtMs: Number(row.received_at_ms),
    attempts: Number(row.attempts),
    reference: optionalString(row.reference),
    feedIndex: optionalString(row.feed_index),
    payloadSha256: optionalString(row.payload_sha256),
    confirmedAtMs: row.confirmed_at_ms == null ? undefined : Number(row.confirmed_at_ms),
    error: optionalString(row.error),
  };
}
/** When an unresolved feed POST was handed off. Zero means a release that did not save the time. */
function handedOffAt(row: EventRow) {
  if (row.status !== "uploading" || !row.error?.startsWith(SOC_OUTSTANDING)) return undefined;
  return Number(/@(\d+)$/.exec(row.error)?.[1] ?? 0);
}
const RETRY_AFTER = / \[retry_after=(\d+)\]$/;
function withRetryAfter(message: string, attempts: number) {
  if (attempts >= MEDIA_ATTEMPT_LIMIT) return message;
  const delay = Math.min(30_000, 2_000 * 2 ** Math.min(4, attempts / RETRIES - 1));
  return `${message} [retry_after=${Date.now() + delay}]`;
}
function laterPlaylistConfirmed(rows: readonly EventRow[], row: EventRow) {
  return rows.some((later) =>
    later.kind === "playlist" && later.status === "confirmed" && later.sequence > row.sequence);
}
/** The oldest playlist whose saved feed slot may already hold its payload. Nothing newer may be
 * written until it settles. A failed one stops mattering once a later playlist is confirmed. */
function unresolvedFeedIntent(rows: readonly EventRow[]) {
  return rows.find((row) => row.kind === "playlist" && !!row.feedIndex && (
    row.status === "pending" || row.status === "uploading" ||
    (row.status === "failed" && !laterPlaylistConfirmed(rows, row))));
}
/** The gateway's latest-feed lookup can lag. Never offer a slot at or below a confirmed playlist. */
function pastConfirmedSlots(index: FeedIndex, rows: readonly EventRow[]) {
  for (const row of rows) {
    // Saved indexes are fixed-width lowercase hex, so they sort as text.
    if (row.kind === "playlist" && row.status === "confirmed" && row.feedIndex && row.feedIndex >= index.toHex())
      index = new FeedIndex(row.feedIndex).next();
  }
  return index;
}
/** The slot after the last confirmed playlist, if the journal alone shows that it is free. Every feed
 * write saves its slot first, so a saved slot that is not confirmed may already be public. Any doubt
 * returns nothing, and the caller searches the feed. */
function journaledNextSlot(rows: readonly EventRow[], state: PublicationRow) {
  if (state.finalSequence !== undefined || state.finalFeedIndex !== undefined) return undefined;
  let last = "";
  for (const row of rows) {
    if (row.kind !== "playlist" || !row.feedIndex) continue;
    // Saved indexes are fixed-width lowercase hex, so they sort as text.
    if (row.status !== "confirmed" || !/^[0-9a-f]{16}$/.test(row.feedIndex) || row.feedIndex <= last) return undefined;
    last = row.feedIndex;
  }
  return last ? new FeedIndex(last).next() : undefined;
}
function playlistMediaPaths(text: string) {
  const paths = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const map = /^\s*#EXT-X-MAP:URI="([^"]+)"/.exec(line);
    const path = map?.[1] ?? (line.trim() && !line.trimStart().startsWith("#") ? line.trim() : undefined);
    if (path) paths.add(path);
  }
  return [...paths];
}
// A host can lose its camera after committing the new initialization file
// and resume again without recording a single segment in between.
function unusedInit(media: readonly { path: string }[], index: number) {
  return /^init-r\d+\.m4s$/.test(media[index]!.path) &&
    (index + 1 === media.length || /^init-r\d+\.m4s$/.test(media[index + 1]!.path));
}
/** The same bounds as segmentTiming. Anything else could not be named by a target. */
function checkPieceLength(line: string) {
  const duration = Number(/^#EXTINF:([0-9.]+),/.exec(line)?.[1]);
  if (!(duration > 0 && duration <= 60)) throw new CommunityError("invalid_live_media", 400);
}
/** A page that stood still records one long piece, on f4 5.8 s under a target of 2. HLS forbids both a
 * piece above the target and another target, but a wrong target would stay wrong for the whole
 * recording. So name the longest piece. Every other byte stays, and so does a target that fits. */
function coverPieces(text: string, added = text) {
  let longest = 0;
  for (const [, duration] of added.matchAll(/^#EXTINF:([0-9.]+),/gm)) longest = Math.max(longest, Math.round(Number(duration)) || 0);
  return text.replace(/^(#EXT-X-TARGETDURATION:)(\d+)(?=\r?$)/m, (line, tag: string, target: string) =>
    longest > Number(target) ? tag + longest : line);
}

const cannotClose = new Set<string>();

function rewritePlaylist(text: string, referenceFor: (path: string) => string | undefined, gatewayUrl: string) {
  const gateway = gatewayUrl.replace(/\/+$/, "");
  const referenceUrl = (path: string) => {
    const reference = referenceFor(path);
    return reference ? `${gateway}/bzz/${reference}/` : undefined;
  };
  return text.split(/(\r?\n)/).map((part) => {
    if (part === "\n" || part === "\r\n" || !part.trim()) return part;
    const map = /^(\s*#EXT-X-MAP:URI=")([^"]+)(".*)$/.exec(part);
    if (map) {
      const url = referenceUrl(map[2]!);
      if (!url) throw new Error(`swarm_reference_missing:${map[2]}`);
      return map[1] + url + map[3];
    }
    if (!part.trimStart().startsWith("#")) {
      const name = part.trim();
      const url = referenceUrl(name);
      if (!url) throw new Error(`swarm_reference_missing:${name}`);
      return part.slice(0, part.indexOf(name)) + url;
    }
    return part;
  }).join("");
}

export interface SwarmConfigEnvironment {
  LIVE_SWARM_NODE_URL?: string;
  LIVE_SWARM_GATEWAY_URL?: string;
  LIVE_SWARM_POSTAGE_BATCH_ID?: string;
  LIVE_SWARM_FEED_PRIVATE_KEY?: string;
  LIVE_SWARM_NODE_AUTH_TOKEN?: string;
}
export interface LiveConfigEnvironment extends SwarmConfigEnvironment {
  LIVE_PRIVATE_WRITER?: PrivateLiveWriter;
  LIVE_HOST_WALLET?: string;
  LIVE_PAID_OWNER?: string;
  LIVE_PAID_RPC_A?: string;
  LIVE_PAID_RPC_B?: string;
}
// Even one partial payment setting disallows the fixed-batch path.
export function paidLiveSelected(env: LiveConfigEnvironment): boolean {
  return "LIVE_PRIVATE_WRITER" in env || "LIVE_PAID_OWNER" in env || "LIVE_PAID_RPC_A" in env || "LIVE_PAID_RPC_B" in env;
}
export type LiveConfigKey =
  | "LIVE_HOST_WALLET"
  | "LIVE_SWARM_NODE_URL"
  | "LIVE_SWARM_GATEWAY_URL"
  | "LIVE_SWARM_POSTAGE_BATCH_ID"
  | "LIVE_SWARM_FEED_PRIVATE_KEY"
  | "LIVE_SWARM_NODE_AUTH_TOKEN";
export type LiveConfigurationState =
  | { readonly status: "off" }
  | {
      readonly status: "configured";
      readonly hostWallet: string;
      readonly swarm: SwarmLiveConfig;
    }
  | {
      readonly status: "incomplete";
      readonly code: "live_configuration_incomplete" | "live_configuration_invalid";
      readonly missing: readonly LiveConfigKey[];
      readonly invalid: readonly LiveConfigKey[];
    };
function isLoopbackHost(hostname: string) {
  const normalized = hostname.toLowerCase();
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "[::1]" || normalized === "localhost";
}
export function validLiveEndpointUrl(
  value: string,
  options: { allowLoopbackHttp?: boolean } = { allowLoopbackHttp: true },
) {
  try {
    if (value.includes("?") || value.includes("#")) return false;
    const url = new URL(value);
    if (url.username || url.password || !url.hostname || url.search || url.hash) return false;
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && options.allowLoopbackHttp !== false && isLoopbackHost(url.hostname);
  } catch {
    return false;
  }
}
function isValidHex(value: string, length: number) {
  return new RegExp(`^(0x)?[0-9a-fA-F]{${length}}$`).test(value);
}
function isNonZeroHex(value: string, length: number) {
  return isValidHex(value, length) && !/^0+$/.test(value.replace(/^0x/, ""));
}
function parseFeedPrivateKey(value: string): PrivateKey | null {
  if (!isValidHex(value, 64)) return null;
  try {
    const key = new PrivateKey(value.replace(/^0x/, "").toLowerCase());
    // Derive the public key and address to reject zero or >= secp256k1 curve order.
    key.publicKey().address().toHex();
    return key;
  } catch {
    return null;
  }
}
const MAX_NODE_AUTH_TOKEN_BYTES = 1024;

function isValidNodeAuthToken(value: string): boolean {
  return (
    value.length >= 1 &&
    value.length <= MAX_NODE_AUTH_TOKEN_BYTES &&
    /^[\x21-\x7e]+$/.test(value)
  );
}
export function isValidLiveFeedPrivateKey(value: string): boolean {
  return parseFeedPrivateKey(value) !== null;
}
function defaultAllowLoopbackHttp(env: LiveConfigEnvironment) {
  const nativeOriginal = (env as { NATIVE_APPLICATION_ORIGINAL_JSON?: unknown })
    .NATIVE_APPLICATION_ORIGINAL_JSON;
  return !(typeof nativeOriginal === "string" && nativeOriginal.length > 0);
}
export function inspectLiveConfiguration(
  env: LiveConfigEnvironment,
  options?: { allowLoopbackHttp?: boolean },
): LiveConfigurationState {
  const resolvedOptions = {
    allowLoopbackHttp:
      options?.allowLoopbackHttp ?? defaultAllowLoopbackHttp(env),
  };
  const hostWallet = env.LIVE_HOST_WALLET?.trim() ?? "";
  const nodeUrl = env.LIVE_SWARM_NODE_URL?.trim() ?? "";
  const gatewayUrl = env.LIVE_SWARM_GATEWAY_URL?.trim() ?? "";
  const postageBatchId = env.LIVE_SWARM_POSTAGE_BATCH_ID?.trim() ?? "";
  const feedPrivateKey = env.LIVE_SWARM_FEED_PRIVATE_KEY?.trim() ?? "";
  const rawNodeAuthToken = env.LIVE_SWARM_NODE_AUTH_TOKEN;
  const hasNodeAuthToken = rawNodeAuthToken !== undefined && rawNodeAuthToken !== "";
  const nodeAuthToken = typeof rawNodeAuthToken === "string" ? rawNodeAuthToken.trim() : "";
  if (!hostWallet && !nodeUrl && !gatewayUrl && !postageBatchId && !feedPrivateKey && !hasNodeAuthToken) {
    return { status: "off" };
  }
  const missing: LiveConfigKey[] = [];
  const invalid: LiveConfigKey[] = [];
  if (!hostWallet) missing.push("LIVE_HOST_WALLET");
  else if (!/^0x[0-9a-fA-F]{40}$/.test(hostWallet) || /^0x0{40}$/.test(hostWallet)) invalid.push("LIVE_HOST_WALLET");
  if (!nodeUrl) missing.push("LIVE_SWARM_NODE_URL");
  else if (!validLiveEndpointUrl(nodeUrl, resolvedOptions)) invalid.push("LIVE_SWARM_NODE_URL");
  if (!gatewayUrl) missing.push("LIVE_SWARM_GATEWAY_URL");
  else if (!validLiveEndpointUrl(gatewayUrl, resolvedOptions)) invalid.push("LIVE_SWARM_GATEWAY_URL");
  if (!postageBatchId) missing.push("LIVE_SWARM_POSTAGE_BATCH_ID");
  else if (!isNonZeroHex(postageBatchId, 64)) invalid.push("LIVE_SWARM_POSTAGE_BATCH_ID");
  if (!feedPrivateKey) missing.push("LIVE_SWARM_FEED_PRIVATE_KEY");
  else if (!parseFeedPrivateKey(feedPrivateKey)) invalid.push("LIVE_SWARM_FEED_PRIVATE_KEY");
  if (hasNodeAuthToken && !isValidNodeAuthToken(nodeAuthToken)) {
    invalid.push("LIVE_SWARM_NODE_AUTH_TOKEN");
  }
  if (missing.length > 0 || invalid.length > 0) {
    return {
      status: "incomplete",
      code: missing.length > 0 ? "live_configuration_incomplete" : "live_configuration_invalid",
      missing,
      invalid,
    };
  }
  return {
    status: "configured",
    hostWallet: hostWallet.toLowerCase(),
    swarm: {
      nodeUrl,
      gatewayUrl,
      postageBatchId,
      feedPrivateKey,
      ...(hasNodeAuthToken ? { nodeAuthToken } : {}),
    },
  };
}
const reportedLiveConfigErrors = new WeakMap<object, Set<string>>();
/** Report incomplete or invalid Live settings privately with key names only. */
export function reportIncompleteLiveConfiguration(
  env: object,
  state: Extract<LiveConfigurationState, { status: "incomplete" }>,
) {
  const signature = JSON.stringify([state.code, state.missing, state.invalid]);
  let seen = reportedLiveConfigErrors.get(env);
  if (!seen) {
    seen = new Set();
    reportedLiveConfigErrors.set(env, seen);
  }
  if (seen.has(signature)) return;
  seen.add(signature);
  console.error(
    JSON.stringify({
      level: "error",
      event: "live_configuration_error",
      code: state.code,
      missing: state.missing,
      invalid: state.invalid,
    }),
  );
}
export function swarmConfiguration(
  env: LiveConfigEnvironment,
  options?: { allowLoopbackHttp?: boolean },
): SwarmLiveConfig | null {
  // Automatic configuration is fixed-batch only. Never mix selections.
  if (paidLiveSelected(env)) return null;
  const state = inspectLiveConfiguration(env, options);
  if (state.status === "off") return null;
  if (state.status === "incomplete") {
    reportIncompleteLiveConfiguration(env, state);
    return null;
  }
  return state.swarm;
}

/** Writer configuration alone does not establish a purchase or advertise a host. */
export function publicationConfiguration(env: LiveConfigEnvironment): PublicationConfig | null {
  if (!paidLiveSelected(env)) return swarmConfiguration(env);
  const paidOwner = env.LIVE_PAID_OWNER;
  const hostWallet = env.LIVE_HOST_WALLET?.trim().toLowerCase();
  if (typeof paidOwner !== "string" || !/^0x(?!0{40}$)[0-9a-f]{40}$/.test(paidOwner) ||
      !hostWallet || hostWallet === paidOwner || "LIVE_SWARM_POSTAGE_BATCH_ID" in env) return null;
  // Keep all of the existing endpoint, native HTTPS, feed and token checks.
  const state = inspectLiveConfiguration(env);
  if (state.status !== "incomplete" || state.invalid.length || state.missing.length !== 1 ||
      state.missing[0] !== "LIVE_SWARM_POSTAGE_BATCH_ID") return null;
  const token = env.LIVE_SWARM_NODE_AUTH_TOKEN?.trim();
  const config = { paidOwner, hostWallet, nodeUrl: env.LIVE_SWARM_NODE_URL!.trim(),
    gatewayUrl: env.LIVE_SWARM_GATEWAY_URL!.trim(), feedPrivateKey: env.LIVE_SWARM_FEED_PRIVATE_KEY!.trim(),
    ...(token ? { nodeAuthToken: token } : {}) };
  if (!("LIVE_PRIVATE_WRITER" in env)) return config;
  try {
    const feedOwner = parseFeedPrivateKey(config.feedPrivateKey)!.publicKey().address().toHex();
    const privateWriter = bindPrivateWriter(env.LIVE_PRIVATE_WRITER, { paidOwner, hostWallet, nodeUrl: config.nodeUrl, feedOwner });
    return { ...config, privateWriter };
  } catch {
    return null;
  }
}

// A paid writer has no fixed batch. Match its private construction snapshot
// to the selected service. The purchase supplies the batch at admission.
const paidWriters = new WeakMap<LiveMediaTransport, {
  db: D1Database; bucket: R2Bucket; config: PaidPublicationConfig;
}>();
export function livePaidWriterMatches(
  writer: LiveMediaTransport | undefined, env: SwarmEnvironment, owner: string,
) {
  const active = writer && paidWriters.get(writer);
  if (!active || active.db !== env.DB || active.bucket !== env.MEDIA ||
      owner !== env.LIVE_PAID_OWNER || active.config.paidOwner !== owner) return false;
  const selected = publicationConfiguration(env);
  if (!selected || !("paidOwner" in selected)) return false;
  const { hostWallet, nodeUrl, gatewayUrl, feedPrivateKey, nodeAuthToken, privateWriter } = active.config;
  if (privateWriter?.binding !== selected.privateWriter?.binding || (privateWriter && !privateWriter.current())) return false;
  return hostWallet === selected.hostWallet && nodeUrl === selected.nodeUrl &&
    gatewayUrl === selected.gatewayUrl && feedPrivateKey === selected.feedPrivateKey &&
    nodeAuthToken === selected.nodeAuthToken;
}

export function isPaidLiveWriter(writer?: LiveMediaTransport) {
  return !!writer && paidWriters.has(writer);
}

async function topicFor(broadcast: LiveBroadcastView) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`pirate-live/${broadcast.communityId}/${broadcast.id}`));
  return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
async function readPublication(db: D1Database, broadcast: LiveBroadcastView): Promise<PublicationRow> {
  const row = await db.prepare(
    `SELECT * FROM live_swarm_publications WHERE community_id=? AND broadcast_id=?`,
  ).bind(broadcast.communityId, broadcast.id).first<Record<string, unknown>>();
  if (!row) throw new Error("swarm_publication_missing");
  return publicationRow(row);
}
/** Names the publication these settings would read for a viewer now, or null if
 * they would not read it. Sealing changes the name, so viewers who share a read
 * by it never get a copy from before End as the replay. */
export async function publicPlaylistVersion(
  env: LiveConfigEnvironment & { DB: D1Database }, broadcast: LiveBroadcastView,
): Promise<string | null> {
  // A shared read cannot carry the identity of a private binding across requests.
  if ("LIVE_PRIVATE_WRITER" in env) return null;
  const config = publicationConfiguration(env);
  const key = config && parseFeedPrivateKey(config.feedPrivateKey);
  if (!config || !key) return null;
  const state = await readPublication(env.DB, broadcast).catch(() => null);
  if (!state || state.feedOwner !== key.publicKey().address().toHex() ||
      state.feedTopic !== await topicFor(broadcast) ||
      state.gatewayUrl !== config.gatewayUrl.replace(/\/+$/, "")) return null;
  return JSON.stringify([config.nodeUrl, state.feedOwner, state.feedTopic, state.gatewayUrl,
    state.finalSequence, state.finalFeedIndex, state.finalPayloadSha256]);
}

export function createSwarmLiveTransport(
  rawDb: D1Database,
  rawBucket: R2Bucket,
  config: PublicationConfig,
  options?: {
    recoverOnStart?: boolean;
    releaseRecoveredLease?: boolean;
    waitUntil?: (promise: Promise<unknown>) => void;
    scheduledPrivate?: {
      deadlineMs: number;
      signal?: AbortSignal;
    };
  },
): LiveMediaTransport {
  // Uploads and admission must retain the same batch if the caller mutates its input.
  config = { ...config };
  if ("paidOwner" in config && "postageBatchId" in config) invalidPaidWriter();
  const parsedKey = parseFeedPrivateKey(config.feedPrivateKey);
  if (!parsedKey) throw new Error("invalid_swarm_feed_key");
  const nodeAuthToken =
    config.nodeAuthToken === undefined ? undefined : config.nodeAuthToken.trim();
  if (nodeAuthToken !== undefined && !isValidNodeAuthToken(nodeAuthToken)) {
    throw new Error("invalid_swarm_node_auth_token");
  }
  const nodeAuthHeaders = nodeAuthToken
    ? { Authorization: `Bearer ${nodeAuthToken}` }
    : undefined;
  const key: PrivateKey = parsedKey;
  const bee = new Bee(config.nodeUrl, {
    timeout: 20_000,
    ...(nodeAuthHeaders ? { headers: nodeAuthHeaders } : {}),
  });
  const owner = key.publicKey().address().toHex();
  const route = "privateWriter" in config ? config.privateWriter : undefined;
  if ("privateWriter" in config && (!route || !route.current() || !("paidOwner" in config) ||
      route.binding.nodeUrl !== config.nodeUrl || route.binding.feedOwner !== owner ||
      route.binding.hostWallet !== config.hostWallet || route.binding.paidOwner !== config.paidOwner)) invalidPaidWriter();
  const local = route && privateBee(bee, key, route, nodeAuthHeaders);
  function checkSite(broadcast: LiveBroadcastView) {
    if (route && (route.communityId !== broadcast.communityId || !route.current())) invalidPaidWriter();
  }
  function readObject(reference: string, signal: AbortSignal) {
    const url = `${config.nodeUrl.replace(/\/+$/, "")}/bzz/${reference}/`;
    const init = { redirect: "manual" as const, signal, ...(nodeAuthHeaders ? { headers: nodeAuthHeaders } : {}) };
    if (!route) return fetch(url, init);
    if (!/^[0-9a-f]{64}$/.test(reference)) invalidPaidWriter();
    return route.fetch(url, init);
  }
  const runtimes = new Map<string, Runtime>();
  let closed = false;
  const scheduled = "paidOwner" in config ? options?.scheduledPrivate : undefined;
  const closeController = new AbortController();
  const scheduledSignal = scheduled
    ? (scheduled.signal ? AbortSignal.any([closeController.signal, scheduled.signal]) : closeController.signal)
    : undefined;
  const SCHEDULED_RESERVE_MS = 4_000;
  const scheduledRemainingMs = (reserveMs = SETTLE_MS) =>
    !scheduled ? undefined : scheduledSignal?.aborted ? 0 : Math.max(0, scheduled.deadlineMs - reserveMs - Date.now());
  const scheduledExhausted = (reserveMs = SETTLE_MS) =>
    scheduled !== undefined && (closed || !!scheduledSignal?.aborted ||
      !!(route && !route.current()) || Date.now() >= scheduled.deadlineMs - reserveMs);
  const boundLocal = <T>(call: () => Promise<T>, reserveMs = SETTLE_MS): Promise<T> => {
    if (!scheduled) return call();
    const limit = scheduledRemainingMs(reserveMs)!;
    if (closed || scheduledSignal?.aborted || limit <= 0) return Promise.reject(new Error("swarm_call_timeout"));
    return within(limit, () => call(), scheduledSignal);
  };
  const db: D1Database = !scheduled ? rawDb : (() => {
    const rawStatements = new WeakMap<object, D1PreparedStatement>();
    const wrapStatement = (stmt: D1PreparedStatement): D1PreparedStatement => {
      const wrapped = new Proxy(stmt, {
        get(target, prop) {
          if (prop === "bind") return (...values: unknown[]) => wrapStatement(target.bind(...values));
          if (prop === "first") return (col?: string) => boundLocal(() => col === undefined ? target.first() : target.first(col));
          if (prop === "all") return () => boundLocal(() => target.all());
          if (prop === "raw") return (opts?: unknown) => boundLocal(() => opts === undefined ? target.raw() : target.raw(opts as { columnNames: true }));
          if (prop === "run") return () => boundLocal(() => target.run(), 0);
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      rawStatements.set(wrapped, stmt);
      return wrapped;
    };
    return new Proxy(rawDb, {
      get(target, prop) {
        if (prop === "prepare") return (query: string) => wrapStatement(target.prepare(query));
        if (prop === "batch") return <T = unknown>(statements: D1PreparedStatement[]) =>
          boundLocal(() => target.batch<T>(statements.map(s => rawStatements.get(s) ?? s)), 0);
        if (prop === "exec") return (query: string) => boundLocal(() => target.exec(query), 0);
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  })();
  const bucket: R2Bucket = !scheduled ? rawBucket : new Proxy(rawBucket, {
    get(target, prop) {
      if (prop === "get") return async (...args: Parameters<R2Bucket["get"]>) => {
        const object = await boundLocal(() => target.get(...args));
        if (!object) return null;
        return new Proxy(object, {
          get(obj, p) {
            if (p === "arrayBuffer" && "arrayBuffer" in obj) return () => boundLocal(() => obj.arrayBuffer());
            if (p === "text" && "text" in obj) return () => boundLocal(() => obj.text());
            const v = Reflect.get(obj, p, obj);
            return typeof v === "function" ? v.bind(obj) : v;
          },
        });
      };
      if (prop === "head") return (key: string) => boundLocal(() => target.head(key));
      if (prop === "put") return (...args: Parameters<R2Bucket["put"]>) => boundLocal(() => target.put(...args));
      if (prop === "delete") return (keys: string | string[]) => boundLocal(() => target.delete(keys));
      if (prop === "list") return (...args: Parameters<R2Bucket["list"]>) => boundLocal(() => target.list(...args));
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const expiredCaptureSql = `(json_valid(b.broadcast_json) AND (
    (json_type(b.broadcast_json,'$.hostCapture.lastAtMs') IN ('integer','real')
      AND json_extract(b.broadcast_json,'$.hostCapture.lastAtMs') + ${LIVE_SILENCE_MS + LIVE_GRACE_MS} <= ?)
    OR (json_type(b.broadcast_json,'$.hostCapture.failedAtMs') IN ('integer','real')
      AND json_extract(b.broadcast_json,'$.hostCapture.failedAtMs') + ${LIVE_GRACE_MS} <= ?)
  ))`;
  const owedReplaySql = `(b.admission_state='ended' AND json_valid(b.broadcast_json)
    AND json_extract(b.broadcast_json,'$.replayPending')=1)`;
  const runtimeFor = (broadcast: LiveBroadcastView) => {
    const id = `${broadcast.communityId}/${broadcast.id}`;
    let runtime = runtimes.get(id);
    if (!runtime) {
      let wakeResolve!: () => void;
      const wakePromise = new Promise<void>((resolve) => { wakeResolve = resolve; });
      runtime = { active: new Map(), feedChain: Promise.resolve(), workerFailures: new Map(), pumping: false, playablePlaylists: new Set(), mediaConfirmedVersion: 0, captureCompletedAtMs: new Map(), ingestSha256: new Map(), playlistReceipts: new Map(), workVersion: 0, wakePromise, wakeResolve, admissionRetryNeeded: false, admissionRecoveryRunning: false };
      runtimes.set(id, runtime);
    }
    return runtime;
  };
  // A fixed writer can never pick up an admitted paid row, even if passed
  // the public view. Check once per legacy runtime, including cold takeover.
  async function checkPublication(broadcast: LiveBroadcastView) {
    checkSite(broadcast);
    if (closed) throw new Error(LEASE_LOST);
    if ("paidOwner" in config) {
      await readPaidLiveBatch(db, broadcast, config);
      return;
    }
    if ("paidAdmission" in broadcast) invalidPaidWriter();
    const runtime = runtimeFor(broadcast);
    if (runtime.prepaidChecked) return;
    if (await hasAdmissionTable()) {
      const row = await db.prepare(
        `SELECT json_type(broadcast_json,'$.paidAdmission') AS paid FROM live_broadcasts
         WHERE community_id=? AND broadcast_id=?`,
      ).bind(broadcast.communityId, broadcast.id).first<{ paid: string | null }>();
      if (row?.paid) invalidPaidWriter();
      if (row) runtime.prepaidChecked = true;
    }
  }
  async function postageFor(broadcast: LiveBroadcastView) {
    checkSite(broadcast);
    const batch = "paidOwner" in config
      ? await readPaidLiveBatch(db, broadcast, config) : config.postageBatchId;
    if (closed) throw new Error(LEASE_LOST);
    return batch;
  }
  const publication = (broadcast: LiveBroadcastView) => readPublication(db, broadcast);
  async function ensurePublication(broadcast: LiveBroadcastView, readOnly = false): Promise<PublicationRow> {
    checkSite(broadcast);
    const now = Date.now(), topic = await topicFor(broadcast), gatewayUrl = config.gatewayUrl.replace(/\/+$/, "");
    if (!readOnly) await db.prepare(
      `INSERT OR IGNORE INTO live_swarm_publications
       (community_id,broadcast_id,feed_owner,feed_topic,gateway_url,next_sequence,lease_expires_at_ms,created_at_ms,updated_at_ms)
       VALUES (?,?,?,?,?,?,0,?,?)`,
    ).bind(broadcast.communityId, broadcast.id, owner, topic, gatewayUrl, 1, now, now).run();
    const row = await publication(broadcast);
    if (row.feedOwner !== owner || row.feedTopic !== topic || row.gatewayUrl !== gatewayUrl)
      throw new Error("swarm_transport_configuration_changed");
    return row;
  }
  async function event(broadcast: LiveBroadcastView, sequence: number): Promise<EventRow | null> {
    const row = await db.prepare(
      `SELECT * FROM live_swarm_publication_events WHERE community_id=? AND broadcast_id=? AND sequence=?`,
    ).bind(broadcast.communityId, broadcast.id, sequence).first<Record<string, unknown>>();
    return row ? eventRow(row) : null;
  }
  async function events(broadcast: LiveBroadcastView): Promise<EventRow[]> {
    const rows = await db.prepare(
      `SELECT * FROM live_swarm_publication_events WHERE community_id=? AND broadcast_id=? ORDER BY sequence`,
    ).bind(broadcast.communityId, broadcast.id).all<Record<string, unknown>>();
    return rows.results.map(eventRow);
  }
  async function acquireLease(broadcast: LiveBroadcastView, runtime: Runtime, deadline?: number) {
    if (closed || scheduledSignal?.aborted) return false;
    await checkPublication(broadcast);
    await ensurePublication(broadcast, deadline !== undefined);
    if (closed || scheduledSignal?.aborted) return false;
    runtime.leaseOwner ??= crypto.randomUUID();
    const now = Date.now();
    const expires = deadline === undefined ? now + LEASE_MS : Math.min(now + SLICE_MS, deadline);
    if (deadline !== undefined) {
      const minTurn = scheduled ? SCHEDULED_RESERVE_MS : MIN_TURN_MS;
      if (expires - now <= minTurn) return false;
      const timeout = AbortSignal.timeout(expires - now - SETTLE_MS);
      runtime.slice = {
        expires, stop: expires - minTurn,
        signal: scheduledSignal ? AbortSignal.any([timeout, scheduledSignal]) : timeout,
      };
    }
    const scheduledGate = scheduled
      ? {
          sql: ` AND EXISTS (SELECT 1 FROM live_broadcasts b
            WHERE b.community_id=live_swarm_publications.community_id
              AND b.broadcast_id=live_swarm_publications.broadcast_id
              AND (${owedReplaySql} OR (b.admission_state IN ('preparing','live') AND ${expiredCaptureSql})))`,
          args: [now, now],
        }
      : { sql: "", args: [] };
    const update = db.prepare(
      `UPDATE live_swarm_publications SET lease_owner=?, lease_expires_at_ms=?, updated_at_ms=?
       WHERE community_id=? AND broadcast_id=? AND (lease_owner=? OR lease_expires_at_ms<?)${scheduledGate.sql}`,
    ).bind(runtime.leaseOwner, expires, now, broadcast.communityId, broadcast.id, runtime.leaseOwner, now, ...scheduledGate.args);
    try {
      if ((await update.run()).meta.changes !== 1) {
        delete runtime.slice;
        return false;
      }
    } catch (error) {
      // A lost reply is ambiguous. Only a read of this exact new token
      // permits continuing. Never issue another claim on an unknown outcome.
      if (!runtime.slice || !(await hasLease(broadcast, runtime))) throw error;
    }
    if (closed && runtime.slice) return false;
    if (closed) {
      await db.prepare(
        `UPDATE live_swarm_publications SET lease_owner=NULL, lease_expires_at_ms=0, updated_at_ms=?
         WHERE community_id=? AND broadcast_id=? AND lease_owner=?`,
      ).bind(Date.now(), broadcast.communityId, broadcast.id, runtime.leaseOwner).run().catch(() => undefined);
      return false;
    }
    return true;
  }
  async function hasLease(broadcast: LiveBroadcastView, runtime: Runtime) {
    // A dropped read says nothing about the lease. Read again, because failing here after an
    // accepted upload would send the same bytes twice.
    for (let attempt = 1; ; attempt++) {
      if (closed || !runtime.leaseOwner || scheduledExhausted()) return false;
      try {
        const row = await publication(broadcast);
        return row.leaseOwner === runtime.leaseOwner && row.leaseExpiresAtMs > Date.now();
      } catch (error) {
        if (scheduledExhausted() || attempt >= RETRIES) throw error;
        await sleep(250 * attempt);
      }
    }
  }
  async function touchLease(broadcast: LiveBroadcastView, runtime: Runtime) {
    if (closed || !runtime.leaseOwner || runtime.slice) return;
    const now = Date.now();
    await db.prepare(
      `UPDATE live_swarm_publications SET lease_expires_at_ms=?, updated_at_ms=?
       WHERE community_id=? AND broadcast_id=? AND lease_owner=? AND lease_expires_at_ms>?`,
    ).bind(now + LEASE_MS, now, broadcast.communityId, broadcast.id, runtime.leaseOwner, now).run();
  }
  // A paid writer is request-scoped. Only a committed event in this capture
  // can release its successor, even when two PUTs reach different workers.
  async function awaitMediaTurn(input: LiveTransportUpload, number: number, requireOpen: () => Promise<void>) {
    const { communityId, id } = input.broadcast;
    const part = input.continuation;
    const init = part ? `init-r${part.revision}.m4s` : "init.m4s";
    const first = part?.firstSequence ?? 1;
    const name = (n: number) => n === 0 ? init : `segment-${(part?.offset ?? 0) + n}.m4s`;
    const previous = name(number - 1), floor = name(Math.max(0, number - 4));
    // Three ordering waits and 750 ms of client backoff must leave room
    // for the PUTs themselves within the capture's 20 second deadline.
    const deadline = Date.now() + 5_500;
    for (let attempt = 0; attempt < 32; attempt++) {
      const rows = await db.prepare(
        `SELECT path,status FROM live_swarm_publication_events
         WHERE community_id=? AND broadcast_id=? AND sequence>=? AND kind='media'
           AND path IN (?,?) ORDER BY sequence LIMIT 3`,
      ).bind(communityId, id, first, previous, floor).all<{ path: string; status: string }>();
      const seen = new Set(rows.results.map(row => row.path));
      // Presence proves durable ingest. Bee delivery can be retried independently.
      if (seen.size !== rows.results.length || (number > 4 && !seen.has(floor)) ||
          rows.results.some(row => row.status === "skipped"))
        throw new CommunityError("live_media_order", 409);
      if (seen.has(previous) && (!attempt || Date.now() < deadline)) return;
      if (Date.now() >= deadline || attempt === 31) break;
      await requireOpen();
      await sleep(Math.min(250, 50 * (attempt + 1), Math.max(0, deadline - Date.now())));
    }
    throw new CommunityError("live_media_pending", 503);
  }

  // A cumulative playlist can lag behind the uploader, never lead it. Keep
  // the feed single-file and do not allow an older snapshot to regress it.
  async function checkCapturePlaylist(input: LiveTransportUpload, latest: EventRow | null) {
    const { communityId, id } = input.broadcast;
    const text = new TextDecoder().decode(input.bytes);
    const paths = playlistMediaPaths(text);
    const segments = text.split(/\r?\n/).map(x => x.trim()).filter(x => x && !x.startsWith("#"));
    if (!segments.length || !paths.includes("init.m4s") ||
        segments.some((path, i) => path !== `segment-${i + 1}.m4s`))
      throw new CommunityError("invalid_live_media", 400);
    const available = await db.prepare(
      `SELECT path FROM live_swarm_publication_events WHERE community_id=? AND broadcast_id=?
         AND kind='media' AND status!='skipped' ORDER BY sequence`,
    ).bind(communityId, id).all<{ path: string }>();
    const names = new Set(available.results.map(row => row.path));
    if (paths.some(path => !names.has(path))) throw new CommunityError("live_media_order", 409);
    const closingPlaylist = text.includes("#EXT-X-ENDLIST");
    if (closingPlaylist) {
      const closing = new Set(paths);
      if (names.size !== available.results.length ||
          available.results.some((row, i, media) => !closing.has(row.path) && !unusedInit(media, i)))
        throw new CommunityError("live_media_order", 409);
    }
    if (latest) {
      const prior = await openPlaylist(latest);
      if (playlistMediaPaths(prior).some((path, i) => paths[i] !== path))
        throw new CommunityError("live_media_order", 409);
    }
    return closingPlaylist ? available.results.length : undefined;
  }

  async function openPlaylist(row: EventRow) {
    const object = await bucket.get(versionKey(row.communityId, row.broadcastId, row));
    if (!object) throw new CommunityError("live_playlist_unavailable", 503);
    const text = new TextDecoder().decode(await object.arrayBuffer());
    if (text.includes("#EXT-X-ENDLIST")) throw new CommunityError("live_media_order", 409);
    return text;
  }

  // Fence every worker mutation in the same D1 statement. A stale
  // request may not reset attempts or save an intent after takeover.
  function workerFence(broadcast: LiveBroadcastView, runtime: Runtime) {
    return runtime.slice || "paidOwner" in config ? {
      sql: ` AND EXISTS (SELECT 1 FROM live_swarm_publications p WHERE p.community_id=?
        AND p.broadcast_id=? AND p.lease_owner=? AND p.lease_expires_at_ms>?)`,
      args: [broadcast.communityId, broadcast.id, runtime.leaseOwner!, Date.now()],
    } : { sql: "", args: [] };
  }
  async function markUploading(broadcast: LiveBroadcastView, runtime: Runtime, row: EventRow) {
    const fence = workerFence(broadcast, runtime);
    // Another try does not change whether the saved slot was ever sent to.
    const marked = await db.prepare(
      `UPDATE live_swarm_publication_events SET status='uploading', attempts=attempts+1,
         error=CASE WHEN feed_index IS NOT NULL AND error='${SOC_UNSENT}' THEN error ELSE NULL END
       WHERE community_id=? AND broadcast_id=? AND sequence=? AND status IN ('pending','uploading')${fence.sql}`,
    ).bind(broadcast.communityId, broadcast.id, row.sequence, ...fence.args).run();
    if ((runtime.slice || "paidOwner" in config) && !marked.meta.changes) throw new Error(LEASE_LOST);
  }
  async function finishEvent(broadcast: LiveBroadcastView, runtime: Runtime, sequence: number, patch: {
    status: EventRow["status"]; reference?: string; feedIndex?: string; payloadSha256?: string; error?: string;
  }) {
    if (!(await hasLease(broadcast, runtime))) return false;
    const fence = workerFence(broadcast, runtime);
    // A confirmation can commit and still lose its reply. The caller's error path must not undo it.
    const finished = await db.prepare(
      `UPDATE live_swarm_publication_events SET status=?, reference=COALESCE(?,reference), feed_index=COALESCE(?,feed_index),
       payload_sha256=COALESCE(?,payload_sha256), confirmed_at_ms=?, error=?
       WHERE community_id=? AND broadcast_id=? AND sequence=? AND status<>'confirmed'${fence.sql}`,
    ).bind(
      patch.status, patch.reference ?? null, patch.feedIndex ?? null, patch.payloadSha256 ?? null,
      patch.status === "confirmed" || patch.status === "skipped" ? Date.now() : null, patch.error ?? null,
      broadcast.communityId, broadcast.id, sequence, ...fence.args,
    ).run();
    if ("paidOwner" in config && !finished.meta.changes) return false;
    if (runtime.slice) return finished.meta.changes === 1;
    await touchLease(broadcast, runtime).catch(() => undefined);
    return true;
  }
  async function setPlaylistIntent(broadcast: LiveBroadcastView, runtime: Runtime, sequence: number, feedIndex: string, payloadSha256: string, fileReference?: string) {
    const fence = workerFence(broadcast, runtime);
    // Only a paid row's first slot is known to be unsent.
    const saved = await db.prepare(
      `UPDATE live_swarm_publication_events SET feed_index=?, payload_sha256=?, reference=COALESCE(reference,?),
         error=CASE WHEN ? AND feed_index IS NULL THEN '${SOC_UNSENT}' ELSE error END
       WHERE community_id=? AND broadcast_id=? AND sequence=? AND status='uploading'${fence.sql}`,
    ).bind(feedIndex, payloadSha256, fileReference ?? null, "paidOwner" in config ? 1 : 0,
      broadcast.communityId, broadcast.id, sequence, ...fence.args).run();
    // Another publisher settled this row. Never write a slot the journal does not hold.
    if (!saved.meta.changes) throw new Error(LEASE_LOST);
  }
  // A request slice already limits its own calls. Everything else, including
  // scheduled recovery, gets a fresh limit for each call.
  function feedWriter(row: PublicationRow, signal: AbortSignal): LiveFeedWriter {
    const topic = new Topic(row.feedTopic);
    return local ? local.feed(topic, signal) : bee.feed.makeWriter(topic, key, { signal });
  }
  function writerFor(row: PublicationRow, runtime?: Runtime): LiveFeedWriter {
    const request = runtime && requestIO(runtime);
    if (request) {
      if (!scheduled) return feedWriter(row, request.signal);
      const remaining = () => Math.max(0, runtime!.slice!.expires - SETTLE_MS - Date.now());
      return {
        downloadPayload: (options) => within(remaining(), async signal => feedWriter(row, signal).downloadPayload(options), request.signal),
        uploadPayload: (batch, payload, options) =>
          within(remaining(), async signal => feedWriter(row, signal).uploadPayload(batch, payload, options), request.signal),
      };
    }
    const limit = () => scheduled ? Math.min(FEED_CALL_MS, scheduledRemainingMs()!) : FEED_CALL_MS;
    return {
      downloadPayload: (options) => within(limit(), async signal => feedWriter(row, signal).downloadPayload(options), scheduledSignal),
      uploadPayload: (batch, payload, options) =>
        within(limit(), async signal => feedWriter(row, signal).uploadPayload(batch, payload, options), scheduledSignal),
    };
  }
  function uploadFile(limitMs: number, batch: string, bytes: Uint8Array, name: string, contentType: string, runtime?: Runtime) {
    const upload = (request: { signal: AbortSignal }) => local
      ? local.uploadFile(batch, bytes, name, contentType, request.signal)
      : bee.file.upload(batch, bytes, name, { contentType }, request);
    const request = runtime && requestIO(runtime);
    if (request) {
      return scheduled
        ? within(Math.max(0, runtime!.slice!.expires - SETTLE_MS - Date.now()), async signal => upload({ signal }), request.signal)
        : upload(request);
    }
    const limit = scheduled ? Math.min(limitMs, scheduledRemainingMs()!) : limitMs;
    return within(limit, async signal => upload({ signal }), scheduledSignal);
  }
  async function nextFeedIndex(writer: LiveFeedWriter) {
    try {
      const latest = await writer.downloadPayload();
      return latest.feedIndexNext ?? latest.feedIndex.next();
    } catch (error) {
      if ((error as { status?: number }).status === 404) return FeedIndex.fromBigInt(0n);
      throw new Error("swarm_feed_index_unconfirmed");
    }
  }
  async function payloadState(writer: LiveFeedWriter, indexHex: string | undefined, expectedSha256: string | undefined) {
    if (!indexHex || !expectedSha256) return "absent" as const;
    try {
      const result = await writer.downloadPayload({ index: new FeedIndex(indexHex) });
      return await sha256Hex(result.payload.toUint8Array()) === expectedSha256 ? "match" as const : "conflict" as const;
    } catch (error) {
      if ((error as { status?: number }).status === 404) return "absent" as const;
      return "inconclusive" as const;
    }
  }
  async function payloadMatches(writer: LiveFeedWriter, indexHex: string | undefined, expectedSha256: string | undefined) {
    return (await payloadState(writer, indexHex, expectedSha256)) === "match";
  }
  // A media row left "uploading" after its lease expired is an interrupted
  // attempt, equivalent to "failed" (retryable below MEDIA_ATTEMPT_LIMIT,
  // exhausted at or above it). Never touch a row whose lease is still active.
  async function settleAbandonedMediaUploads(broadcast: Pick<LiveBroadcastView, "communityId" | "id">) {
    const now = Date.now();
    await db.prepare(
      `UPDATE live_swarm_publication_events
       SET status='failed',
           error=CASE WHEN attempts<${MEDIA_ATTEMPT_LIMIT}
             THEN COALESCE(error,'swarm_media_upload_timeout') || ' [retry_after=' || ? || ']'
             ELSE COALESCE(error,'swarm_media_upload_timeout') END
       WHERE community_id=? AND broadcast_id=? AND kind='media' AND status='uploading'
         AND EXISTS (SELECT 1 FROM live_swarm_publications p
           WHERE p.community_id=live_swarm_publication_events.community_id
             AND p.broadcast_id=live_swarm_publication_events.broadcast_id
             AND p.final_sequence IS NULL AND p.lease_expires_at_ms<=?)`,
    ).bind(String(now), broadcast.communityId, broadcast.id, now).run();
  }
  const mediaRecoverable = (row: EventRow) =>
    row.kind === "media" && (
      row.status === "pending" ||
      row.status === "uploading" ||
      (row.status === "failed" && row.attempts < MEDIA_ATTEMPT_LIMIT && RETRY_AFTER.test(row.error ?? ""))
    );
  async function publishMedia(broadcast: LiveBroadcastView, runtime: Runtime, row: EventRow) {
    for (;;) {
      if (runtime.slice?.signal.aborted || !(await hasLease(broadcast, runtime))) return;
      const current = await event(broadcast, row.sequence);
      if (!current || current.status === "confirmed" || current.status === "failed") return;
      if (current.attempts >= MEDIA_ATTEMPT_LIMIT) {
        await finishEvent(broadcast, runtime, current.sequence, { status: "failed", error: current.error ?? "swarm_media_upload_timeout" });
        return;
      }
      let dispatched = false;
      try {
        const object = await bucket.get(versionKey(broadcast.communityId, broadcast.id, current));
        if (!object) throw new Error("swarm_versioned_media_missing");
        const bytes = new Uint8Array(await object.arrayBuffer());
        const batch = await postageFor(broadcast);
        requestIO(runtime);
        if (closed || runtime.slice?.signal.aborted || scheduledExhausted()) return;
        await markUploading(broadcast, runtime, current);
        dispatched = true;
        const uploaded = await uploadFile(MEDIA_UPLOAD_MS, batch, bytes, current.path,
          current.path.endsWith(".m4s") || current.path.endsWith(".mp4") ? "video/mp4" : "application/octet-stream", runtime);
        if (closed) return;
        try {
          await finishEvent(broadcast, runtime, current.sequence, { status: "confirmed", reference: referenceHex(uploaded.reference) });
        } catch (confirmError) {
          // The database write may have committed even if its reply was lost.
          runtime.mediaConfirmedVersion++;
          delete runtime.blockedPlaylistPath;
          throw confirmError;
        }
        runtime.mediaConfirmedVersion++;
        if (runtime.blockedPlaylistPath === current.path) delete runtime.blockedPlaylistPath;
        return;
      } catch (error) {
        const message = errorMessage(error);
        if (message === LEASE_LOST || runtime.slice?.signal.aborted || scheduledExhausted() ||
            (scheduled && error instanceof CommunityError && error.code === "live_paid_writer_invalid")) return;
        if (!dispatched) {
          await markUploading(broadcast, runtime, current).catch(() => undefined);
        }
        const latest = await event(broadcast, row.sequence);
        if (latest?.status === "confirmed") {
          runtime.mediaConfirmedVersion++;
          if (runtime.blockedPlaylistPath === current.path) delete runtime.blockedPlaylistPath;
          return;
        }
        const attempts = latest?.attempts ?? RETRIES;
        const failed = attempts >= MEDIA_ATTEMPT_LIMIT || attempts % RETRIES === 0;
        await finishEvent(broadcast, runtime, current.sequence, failed
          ? { status: "failed", error: withRetryAfter(message, attempts) }
          : { status: "pending", error: message });
        if (failed || scheduledExhausted() || !(await hasLease(broadcast, runtime))) return;
        await sleep(250 * (attempts % RETRIES));
      }
    }
  }
  // The browser drops a segment once its PUT is accepted, so only the service
  // can retry it. One failed file holds back every later playlist.
  async function reopenMedia(broadcast: LiveBroadcastView, runtime: Runtime) {
    const failed = await db.prepare(
      `SELECT * FROM live_swarm_publication_events
       WHERE community_id=? AND broadcast_id=? AND status='failed' AND kind='media' AND attempts<?
       ORDER BY sequence LIMIT 100`,
    ).bind(broadcast.communityId, broadcast.id, MEDIA_ATTEMPT_LIMIT).all<Record<string, unknown>>();
    const now = Date.now();
    const fence = workerFence(broadcast, runtime);
    const updates = failed.results.map(eventRow)
      .filter((row) => Number(RETRY_AFTER.exec(row.error ?? "")?.[1] ?? 0) <= now)
      .map((row) => db.prepare(
        `UPDATE live_swarm_publication_events SET status='pending', error=NULL
         WHERE community_id=? AND broadcast_id=? AND sequence=? AND status='failed' AND attempts=?
         AND EXISTS (SELECT 1 FROM live_swarm_publications s
           WHERE s.community_id=? AND s.broadcast_id=? AND s.final_sequence IS NULL)${fence.sql}`,
      ).bind(row.communityId, row.broadcastId, row.sequence, row.attempts,
        row.communityId, row.broadcastId, ...fence.args));
    if (!updates.length) return false;
    await db.batch(updates);
    return true;
  }
  // Distinguish an unsent slot (including a staged pointer) from a POST that
  // can still commit. The marker also records when that POST was handed off.
  const outstandingMarker = () => `${SOC_OUTSTANDING}@${Date.now()}`;
  async function dispatchMarker(broadcast: LiveBroadcastView, runtime: Runtime, sequence: number,
    index: string, digest: string, from: string | null, to: string | null) {
    const fence = workerFence(broadcast, runtime);
    const saved = await db.prepare(
      `UPDATE live_swarm_publication_events SET error=?
       WHERE community_id=? AND broadcast_id=? AND sequence=? AND kind='playlist'
       AND status='uploading' AND feed_index=? AND payload_sha256=? AND error IS ?${fence.sql}`,
    ).bind(to, broadcast.communityId, broadcast.id, sequence, index, digest, from, ...fence.args).run();
    if (saved.meta.changes !== 1) throw new Error(LEASE_LOST);
  }
  async function resolveDispatched(broadcast: LiveBroadcastView, runtime: Runtime, row: EventRow) {
    // Leave the marker and exact intent intact on conflict, timeout or
    // inconclusive reads. Bound this turn while allowing media to progress.
    runtime.deferredSOC = row.sequence;
    const sentAt = handedOffAt(row), { feedIndex, payloadSha256 } = row;
    if (sentAt === undefined || !feedIndex || !payloadSha256) return;
    const state = await publication(broadcast);
    const confirm = async () => {
      if (!(await finishEvent(broadcast, runtime, row.sequence, { status: "confirmed", feedIndex, payloadSha256 }))) return;
      delete runtime.deferredSOC;
      if (options?.waitUntil) await reconcileAdmission(broadcast).catch(() => undefined);
      else queueAdmissionRecovery(broadcast, runtime);
    };
    // An ordinary bounded slice needs room for three 2 s absence checks + 1.5 s
    // waits (7.5 s) plus the resend call and settle window (10 s), or it leaves
    // the entire resend step to the next turn instead of missing it every round.
    const RESEND_CHECK_MS = 8_000, RESEND_CALL_MS = 10_000;
    if (!scheduled && runtime.slice && runtime.slice.expires - Date.now() < RESEND_CHECK_MS + RESEND_CALL_MS) return;
    let absent = false;
    for (let attempt = 0; attempt < RETRIES; attempt++) {
      if (attempt) {
        if (scheduled && Date.now() + 500 * attempt >= scheduled.deadlineMs - SETTLE_MS) return;
        await sleep(500 * attempt);
      }
      if (closed || scheduledExhausted() || runtime.slice?.signal.aborted ||
          (scheduled && intakeClosed(runtime)) || !(await hasLease(broadcast, runtime))) return;
      // A node can search the network for several seconds before it reports a
      // missing chunk. Scheduled recovery has no request limit and can wait.
      const result = scheduled
        ? await within(
            Math.min(VIEWER_READ_TIMEOUT_MS, scheduledRemainingMs()!),
            async signal => payloadState(feedWriter(state, signal), feedIndex, payloadSha256),
            runtime.slice?.signal ?? scheduledSignal,
          ).catch(() => "inconclusive" as const)
        : await (() => {
            const timeout = AbortSignal.timeout(runtime.slice ? VIEWER_READ_TIMEOUT_MS : 15_000);
            const signal = runtime.slice ? AbortSignal.any([runtime.slice.signal, timeout]) : timeout;
            return payloadState(feedWriter(state, signal), feedIndex, payloadSha256);
          })();
      if (result === "conflict") return;
      if (result === "match") return confirm();
      absent = result === "absent";
    }
    if (!absent) return;
    try {
      if (!sentAt) {
        // Start the quiet period now, rather than guess when it was sent.
        await dispatchMarker(broadcast, runtime, row.sequence, feedIndex, payloadSha256, row.error!, outstandingMarker());
        return;
      }
      if (Date.now() < sentAt + SOC_QUIET_MS) return;
      const payload = await journaledPayload(broadcast, row, state);
      if (payload === undefined) return;
      const batch = await postageFor(broadcast);
      if (scheduled) requestIO(runtime);
      else if (runtime.slice && (closed || runtime.slice.signal.aborted || Date.now() >= runtime.slice.expires - RESEND_CALL_MS))
        throw new Error(LEASE_LOST);
      await dispatchMarker(broadcast, runtime, row.sequence, feedIndex, payloadSha256, row.error!, outstandingMarker());
      const writer = !scheduled && runtime.slice ? feedWriter(state, runtime.slice.signal) : writerFor(state, runtime);
      if (closed) return;
      try {
        await writer.uploadPayload(batch, payload, { index: new FeedIndex(feedIndex) });
      } catch {
        // Even an explicit refusal describes only this request. The first
        // handoff is still unknown, so keep the marker and its new delay.
        return;
      }
      if (!runtime.slice?.signal.aborted) await confirm();
    } catch (error) {
      if (errorMessage(error) !== LEASE_LOST) throw error;
    }
  }
  // The feed signature is deterministic and the payload carries no timestamp,
  // so equal bytes at an equal index make an identical request. Send nothing
  // unless the stored version still produces the payload that was journaled.
  async function journaledPayload(broadcast: LiveBroadcastView, row: EventRow, state: PublicationRow) {
    const rewritten = await rewrittenVersion(broadcast, row, await events(broadcast), state);
    let payload = new TextDecoder().decode(rewritten);
    if (rewritten.byteLength > MAX_DIRECT_FEED_PLAYLIST_BYTES) {
      if (!row.reference) return undefined;
      payload = JSON.stringify({ schema: PLAYLIST_REFERENCE_SCHEMA, reference: referenceHex(row.reference) });
    }
    return await sha256Hex(new TextEncoder().encode(payload)) === row.payloadSha256 ? payload : undefined;
  }
  async function publishPlaylist(broadcast: LiveBroadcastView, runtime: Runtime, row: EventRow) {
    for (;;) {
      if (runtime.slice?.signal.aborted || !(await hasLease(broadcast, runtime))) return;
      let current = await event(broadcast, row.sequence);
      if (!current || current.status === "confirmed" || current.status === "failed" || current.status === "skipped") return;
      // Never skip a journaled intent. Its exact feed slot may already be public.
      const sequence = current.sequence;
      const intent = unresolvedFeedIntent(await events(broadcast));
      if (intent && intent.sequence !== sequence) return;
      // Resolve before markUploading can clear error or reset attempts.
      if ("paidOwner" in config && handedOffAt(current) !== undefined)
        return resolveDispatched(broadcast, runtime, current);
      if (current.status === "uploading") {
        const fence = workerFence(broadcast, runtime);
        await db.prepare(
          `UPDATE live_swarm_publication_events SET attempts=0 WHERE community_id=? AND broadcast_id=? AND sequence=? AND status='uploading'${fence.sql}`,
        ).bind(broadcast.communityId, broadcast.id, current.sequence, ...fence.args).run();
        current = { ...current, attempts: 0 };
      } else if (current.attempts >= RETRIES) return;
      await markUploading(broadcast, runtime, current);
      let protectedSlot = false;
      try {
        if (!(await hasLease(broadcast, runtime))) throw new Error(LEASE_LOST);
        const object = await bucket.get(versionKey(broadcast.communityId, broadcast.id, current));
        if (!object) throw new Error("swarm_versioned_playlist_missing");
        const original = new TextDecoder().decode(await object.arrayBuffer());
        const rows = await events(broadcast);
        const state = await publication(broadcast);
        const references = new Map<string, string>();
        for (const candidate of rows) {
          if (candidate.kind === "media" && candidate.sequence < current.sequence && candidate.reference)
            references.set(candidate.path, candidate.reference);
        }
        const rewritten = rewritePlaylist(original, (path) => references.get(path), state.gatewayUrl);
        const rewrittenBytes = new TextEncoder().encode(rewritten);
        // Select under the lease before a paid file POST can use up intake.
        // An index lookup is not a reservation. Persist only after the file ACK.
        const indirect = rewrittenBytes.byteLength > MAX_DIRECT_FEED_PLAYLIST_BYTES;
        const paidPointer = indirect && "paidOwner" in config;
        const savedIndex = current.feedIndex;
        const unsent = "paidOwner" in config && (!savedIndex || current.error === SOC_UNSENT);
        const selectSlot = async () => {
          const writer = writerFor(state, runtime);
          // A search can outlast this turn, and the next turn would start it again.
          const index = savedIndex ? new FeedIndex(savedIndex)
            : ("paidOwner" in config ? journaledNextSlot(rows, state) : undefined)
              ?? pastConfirmedSlots(await nextFeedIndex(writer), rows);
          return { writer, index };
        };
        const selected = paidPointer ? await selectSlot() : undefined;
        let playlistReference: string | undefined, payload = rewritten;
        if (indirect) {
          if (paidPointer && current.reference) {
            if (!current.feedIndex) throw new Error("swarm_pointer_intent_missing");
            playlistReference = referenceHex(current.reference);
          } else {
            const uploadedPlaylist = await uploadFile(FEED_CALL_MS, await postageFor(broadcast), rewrittenBytes,
              `playlist-${current.sequence}.m3u8`, "application/vnd.apple.mpegurl", runtime);
            playlistReference = referenceHex(uploadedPlaylist.reference);
          }
          payload = JSON.stringify({ schema: PLAYLIST_REFERENCE_SCHEMA, reference: playlistReference });
        }
        const payloadHash = await sha256Hex(new TextEncoder().encode(payload));
        if ("paidOwner" in config && (paidPointer || current.reference) &&
            savedIndex && current.payloadSha256 !== payloadHash)
          throw new Error("swarm_pointer_intent_changed");
        const { writer, index } = selected ?? await selectSlot();
        const indexHex = index.toHex();
        // One fenced receipt survives a handoff. A successor reads the exact
        // index before deciding whether a SOC write is still needed.
        await setPlaylistIntent(broadcast, runtime, current.sequence, indexHex, payloadHash,
          paidPointer ? playlistReference : undefined);
        if (paidPointer && intakeClosed(runtime)) return;
        // Proving a slot empty can be as slow as a search. Skip it only for a
        // row that is marked as never sent.
        if (current.feedIndex && !unsent) {
          const existing = await payloadState(writer, indexHex, payloadHash);
          if (existing === "match") {
            if (closed || !(await hasLease(broadcast, runtime))) throw new Error(LEASE_LOST);
            const finished = await finishEvent(broadcast, runtime, current.sequence, {
              status: "confirmed", reference: playlistReference, feedIndex: indexHex, payloadSha256: payloadHash,
            });
            if (finished) {
              if (options?.waitUntil) await reconcileAdmission(broadcast).catch(() => undefined);
              else queueAdmissionRecovery(broadcast, runtime);
            }
            return;
          }
          if (existing === "conflict") {
            // Different bytes were read from this exact slot, so this version is not there. Journal the
            // next slot; the bounded retry reads it before writing. Never move past a newer version.
            if (!laterPlaylistConfirmed(rows, current)) {
              if (!(await hasLease(broadcast, runtime))) throw new Error(LEASE_LOST);
              await setPlaylistIntent(broadcast, runtime, current.sequence, pastConfirmedSlots(index.next(), rows).toHex(), payloadHash);
            }
            throw new Error("swarm_feed_payload_conflict");
          }
          if (existing === "inconclusive") throw new Error("swarm_feed_payload_unconfirmed");
        }
        let uploadReference: string | undefined;
        if ("paidOwner" in config) {
          const batch = await postageFor(broadcast);
          requestIO(runtime);
          // Write ahead of the network handoff, including on cold recovery.
          // A lost D1 reply must not fall through to the generic row reset.
          protectedSlot = true;
          const armed = outstandingMarker(), before = unsent ? SOC_UNSENT : null;
          await dispatchMarker(broadcast, runtime, sequence, indexHex, payloadHash, before, armed);
          let handedOff = false;
          try {
            requestIO(runtime);
            if (closed) throw new Error(LEASE_LOST);
            handedOff = true;
            const uploaded = await writer.uploadPayload(batch, payload, { index });
            if (runtime.slice?.signal.aborted) return;
            uploadReference = referenceHex(uploaded.reference);
          } catch (error) {
            const status = (error as { status?: number } | null)?.status;
            // Only explicit refusals can clear an outstanding POST. The
            // installed proxy also returns 502 for a malformed success reply.
            const rejected = typeof status === "number" &&
              [400, 401, 403, 404, 409, 413, 416, 429, 503].includes(status);
            if (handedOff && !rejected) return;
            await dispatchMarker(broadcast, runtime, sequence, indexHex, payloadHash, armed, handedOff ? null : before);
            protectedSlot = false;
            throw error;
          }
        } else try {
          const batch = await postageFor(broadcast);
          requestIO(runtime);
          const uploaded = await writer.uploadPayload(batch, payload, { index });
          uploadReference = referenceHex(uploaded.reference);
        } catch (error) {
          const uncertain = await payloadState(writer, indexHex, payloadHash);
          if (uncertain !== "match") throw error;
        }
        if (closed || !(await hasLease(broadcast, runtime))) throw new Error(LEASE_LOST);
        const finished = await finishEvent(broadcast, runtime, current.sequence, {
          status: "confirmed", reference: playlistReference ?? uploadReference, feedIndex: indexHex, payloadSha256: payloadHash,
        });
        if (finished) {
          if (options?.waitUntil) await reconcileAdmission(broadcast).catch(() => undefined);
          else queueAdmissionRecovery(broadcast, runtime);
        }
        return;
      } catch (error) {
        if (protectedSlot) throw error;
        const message = errorMessage(error);
        if (message === LEASE_LOST || runtime.slice?.signal.aborted || scheduledExhausted() ||
            (scheduled && error instanceof CommunityError && error.code === "live_paid_writer_invalid")) return;
        const latest = await event(broadcast, row.sequence);
        const failed = (latest?.attempts ?? RETRIES) >= RETRIES;
        await finishEvent(broadcast, runtime, current.sequence, { status: failed ? "failed" : "pending", error: message });
        if (failed || scheduledExhausted() || !(await hasLease(broadcast, runtime))) return;
        await sleep(250 * (latest?.attempts ?? 1));
      }
    }
  }
  /** Returns null when every media path in row is confirmed before row.sequence,
   * the first unconfirmed path when blocked, or "" when the playlist object is missing. */
  async function playlistBlocker(
    broadcast: LiveBroadcastView, runtime: Runtime, row: EventRow, rows: EventRow[],
    mediaByPath?: ReadonlyMap<string, EventRow>,
  ): Promise<string | null> {
    if (runtime.playablePlaylists.has(row.sequence)) return null;
    const object = await bucket.get(versionKey(broadcast.communityId, broadcast.id, row));
    if (!object) return "";
    const original = new TextDecoder().decode(await object.arrayBuffer());
    let stored = mediaByPath;
    if (!stored) {
      const latest = new Map<string, EventRow>();
      for (const candidate of rows) {
        if (candidate.kind === "media" && candidate.sequence < row.sequence) latest.set(candidate.path, candidate);
      }
      stored = latest;
    }
    for (const path of playlistMediaPaths(original)) {
      const media = stored.get(path);
      if (!(media?.status === "confirmed" && !!media.reference && media.sequence < row.sequence)) return path;
    }
    runtime.playablePlaylists.add(row.sequence);
    return null;
  }
  async function nextFeedPlaylist(
    broadcast: LiveBroadcastView, runtime: Runtime, rows: EventRow[], throughSequence?: number, observedConfirmed?: number,
  ) {
    const intent = unresolvedFeedIntent(rows);
    if (intent) return runtime.deferredSOC === intent.sequence ? null : intent;
    const playlists = rows.filter((row) =>
      (throughSequence === undefined || row.sequence <= throughSequence) &&
      row.kind === "playlist" && (row.status === "pending" || row.status === "uploading" || row.status === "confirmed"));
    // A paid playlist names everything the one before it names, and media paths
    // are immutable, so playability is monotonic across waiting playlists.
    if ("paidOwner" in config) {
      delete runtime.blockedPlaylistPath;
      const rememberBlocker = (path: string) => {
        if (path && (observedConfirmed === undefined || runtime.mediaConfirmedVersion === observedConfirmed))
          runtime.blockedPlaylistPath = path;
      };
      const lastConfirmed = playlists.findLastIndex((row) => row.status === "confirmed");
      const waiting = playlists.slice(lastConfirmed + 1);
      if (!waiting.length) return playlists[lastConfirmed] ?? null;
      const mediaByPath = new Map<string, EventRow>();
      let firstUnconfirmedMediaSeq = Number.POSITIVE_INFINITY;
      for (const row of rows) {
        if (row.kind !== "media") continue;
        mediaByPath.set(row.path, row);
        if (firstUnconfirmedMediaSeq === Number.POSITIVE_INFINITY && !(row.status === "confirmed" && !!row.reference))
          firstUnconfirmedMediaSeq = row.sequence;
      }
      const probed = new Map<number, string | null>();
      const probe = async (index: number): Promise<string | null> => {
        if (probed.has(index)) return probed.get(index)!;
        const result = await playlistBlocker(broadcast, runtime, waiting[index]!, rows, mediaByPath);
        probed.set(index, result);
        return result;
      };
      // Binary search [low, high) for the newest playable waiting playlist.
      // Missing media (blocker.length > 0) is monotonic; missing R2 objects (blocker === "") are not.
      let low = 0, high = waiting.length, bestPlayable = -1;
      const beforeGap = waiting.findIndex((row) => row.sequence > firstUnconfirmedMediaSeq);
      const split = beforeGap < 0 ? waiting.length : beforeGap;
      if (split < waiting.length) {
        const blocker = await probe(split);
        if (blocker === null) {
          bestPlayable = split;
          low = split + 1;
        } else if (blocker !== "") {
          rememberBlocker(blocker);
          high = split;
        }
      }
      if (high > low && split === high) {
        // Every media row before waiting[high - 1] is confirmed. Check it directly
        // before falling back to binary search (for example if its R2 object is missing).
        const lastBlocker = await probe(high - 1);
        if (lastBlocker === null) return waiting[high - 1]!;
        if (lastBlocker !== "" && !runtime.blockedPlaylistPath) rememberBlocker(lastBlocker);
        high = high - 1;
      }
      while (low < high) {
        const middle = (low + high) >> 1;
        const blocker = await probe(middle);
        if (blocker === null) {
          bestPlayable = Math.max(bestPlayable, middle);
          low = middle + 1;
        } else if (blocker !== "") {
          rememberBlocker(blocker);
          high = middle;
        } else {
          // Missing R2 object at middle: scan right for the first present object.
          let found = false;
          for (let right = middle + 1; right < high; right++) {
            const rightBlocker = await probe(right);
            if (rightBlocker === "") continue;
            found = true;
            if (rightBlocker === null) {
              bestPlayable = Math.max(bestPlayable, right);
              low = right + 1;
            } else {
              rememberBlocker(rightBlocker);
              high = middle;
            }
            break;
          }
          if (!found) high = middle;
        }
      }
      return (bestPlayable >= 0 ? waiting[bestPlayable] : undefined) ?? playlists[lastConfirmed] ?? null;
    }
    for (const row of [...playlists].reverse()) {
      if (row.status === "confirmed" || await playlistBlocker(broadcast, runtime, row, rows) === null) return row;
    }
    return null;
  }
  async function skipPlaylistsBefore(broadcast: LiveBroadcastView, runtime: Runtime, rows: EventRow[], sequence: number) {
    const hasSkippable = rows.some((row) =>
      row.kind === "playlist" && row.sequence < sequence && !row.feedIndex &&
      (row.status === "pending" || row.status === "uploading") && runtime.feedInFlight !== row.sequence);
    if (!hasSkippable) return;
    if (!(await hasLease(broadcast, runtime))) return;
    const fence = workerFence(broadcast, runtime);
    await db.prepare(
      `UPDATE live_swarm_publication_events SET status='skipped', confirmed_at_ms=?, error=NULL
       WHERE community_id=? AND broadcast_id=? AND kind='playlist' AND sequence<? AND feed_index IS NULL
       AND status IN ('pending','uploading') AND sequence<>?${fence.sql}`,
    ).bind(Date.now(), broadcast.communityId, broadcast.id, sequence, runtime.feedInFlight ?? -1, ...fence.args).run();
    if (!runtime.slice) await touchLease(broadcast, runtime).catch(() => undefined);
  }
  // A failed write blocks the feed while its slot is unresolved, so new work renews its bounded retries.
  async function reopenFeedIntent(broadcast: LiveBroadcastView, fence: string, args: readonly unknown[]) {
    await db.prepare(
      `UPDATE live_swarm_publication_events AS e SET status='pending', attempts=0, error=NULL
       WHERE e.community_id=? AND e.broadcast_id=? AND e.kind='playlist' AND e.status='failed' AND e.feed_index IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM live_swarm_publication_events later
         WHERE later.community_id=e.community_id AND later.broadcast_id=e.broadcast_id
         AND later.kind='playlist' AND later.status='confirmed' AND later.sequence>e.sequence)
       AND ${fence}`,
    ).bind(broadcast.communityId, broadcast.id, ...args).run();
  }
  async function actionableEvents(broadcast: LiveBroadcastView, runtime: Runtime, throughSequence?: number) {
    // Query non-playlist work separately so a long queue of waiting playlists
    // cannot push pending media past the page limit.
    const [nonPlaylists, nextPlaylist] = await Promise.all([
      db.prepare(
        `SELECT * FROM live_swarm_publication_events
         WHERE community_id=? AND broadcast_id=? AND kind<>'playlist' AND status IN ('pending','uploading')
         ORDER BY sequence LIMIT 100`,
      ).bind(broadcast.communityId, broadcast.id).all<Record<string, unknown>>(),
      db.prepare(
        `SELECT sequence FROM live_swarm_publication_events
         WHERE community_id=? AND broadcast_id=? AND kind='playlist' AND status IN ('pending','uploading')
         ORDER BY sequence LIMIT 1`,
      ).bind(broadcast.communityId, broadcast.id).first<{ sequence: number }>(),
    ]);
    const rows = nonPlaylists.results.map(eventRow).filter((row) =>
      (throughSequence === undefined || row.sequence <= throughSequence) &&
      !runtime.active.has(row.sequence));
    const hasPlaylist = nextPlaylist !== null &&
      (throughSequence === undefined || nextPlaylist.sequence <= throughSequence) &&
      runtime.feedInFlight !== nextPlaylist.sequence;
    return { rows, hasPlaylist };
  }
  // Workers outlive the pump's awaits, so their promises must never reject. The row stays
  // unfinished in the journal; the pump starts it again, or stops once its retries are spent.
  async function settleWorker(runtime: Runtime, row: EventRow, work: Promise<void>) {
    try {
      await work;
      runtime.workerFailures.delete(row.sequence);
    } catch (error) {
      const count = (runtime.workerFailures.get(row.sequence)?.count ?? 0) + 1;
      runtime.workerFailures.set(row.sequence, { count, error });
      if (!closed) await sleep(250 * count);
    }
  }
  function startMedia(broadcast: LiveBroadcastView, runtime: Runtime, row: EventRow) {
    const active = settleWorker(runtime, row, publishMedia(broadcast, runtime, row)).finally(() => {
      runtime.active.delete(row.sequence);
      runtime.workVersion++;
    });
    runtime.active.set(row.sequence, active);
  }
  function startPlaylist(broadcast: LiveBroadcastView, runtime: Runtime, row: EventRow) {
    runtime.feedInFlight = row.sequence;
    runtime.feedChain = settleWorker(runtime, row, publishPlaylist(broadcast, runtime, row)).finally(() => {
      delete runtime.feedInFlight;
      delete runtime.blockedPlaylistPath;
      runtime.workVersion++;
    });
  }
  // The dispatch budget starts at wake, never again at handoff. Leave time
  // after Bee cancellation to record results and release by the exact token.
  const DISPATCH_MS = 26_000, SLICE_MS = 22_000, INTAKE_MS = 6_000;
  const SETTLE_MS = 2_000;
  // Preserve the last safe start of a fresh turn even on a clipped
  // reacquisition. A client abort cannot cancel an accepted remote SOC.
  // Reserve 14 s of I/O and 2 s to settle; never extend the request.
  const MIN_TURN_MS = SLICE_MS - INTAKE_MS;
  function intakeClosed(runtime: Runtime) {
    return runtime.slice !== undefined && (Date.now() >= runtime.slice.stop ||
      runtime.slice.signal.aborted || (scheduled !== undefined && !!route && !route.current()));
  }
  function requestIO(runtime: Runtime) {
    const slice = runtime.slice;
    if (!slice) return undefined;
    // Recheck immediately before dispatch. R2, D1 or index lookup
    // can consume the remaining intake time after selection.
    if (closed || slice.signal.aborted || Date.now() >= slice.stop)
      throw new Error(LEASE_LOST);
    return { signal: slice.signal };
  }
  // Only watch committed rows. next_sequence can advance before R2 or the
  // INSERT, including out of order. Never delegate a wake to another isolate.
  async function claimPartition(broadcast: LiveBroadcastView, runtime: Runtime, deadline: number) {
    let backoff = 125;
    const minTurn = scheduled ? SCHEDULED_RESERVE_MS : MIN_TURN_MS;
    const pendingFilter = (scheduled || "paidOwner" in config)
      ? `(e.status IN ('pending','uploading') OR (e.kind='media' AND e.status='failed' AND e.attempts<${MEDIA_ATTEMPT_LIMIT} AND e.error LIKE '% [retry_after=%]'))`
      : "e.status IN ('pending','uploading')";
    while (!closed && !scheduledSignal?.aborted && Date.now() + minTurn < deadline) {
      await settleAbandonedMediaUploads(broadcast);
      const state = await db.prepare(
        `SELECT p.lease_expires_at_ms AS expires FROM live_swarm_publications p
         WHERE p.community_id=? AND p.broadcast_id=? AND p.final_sequence IS NULL
         AND EXISTS (SELECT 1 FROM live_swarm_publication_events e
           WHERE e.community_id=p.community_id AND e.broadcast_id=p.broadcast_id
           AND ${pendingFilter})`,
      ).bind(broadcast.communityId, broadcast.id).first<{ expires: number }>();
      if (!state) {
        await reconcileAdmission(broadcast).catch(() => undefined);
        return false;
      }
      if (state.expires < Date.now()) {
        // A new owner token on every turn prevents a late release from
        // clearing the next partition, even within the same request.
        runtime.leaseOwner = crypto.randomUUID();
        if (await acquireLease(broadcast, runtime, deadline)) return true;
      }
      await sleep(Math.min(backoff, Math.max(0, deadline - Date.now() - minTurn)));
      backoff = Math.min(1_000, backoff * 2);
    }
    return false;
  }
  async function pump(broadcast: LiveBroadcastView, runtime: Runtime, throughSequence?: number, deadline?: number) {
    if (closed || runtime.pumping) return;
    runtime.pumping = true;
    try {
      if (deadline === undefined) {
        await pumpTurn(broadcast, runtime, throughSequence);
        return;
      }
      // Never queue another waitUntil to extend this request's lifetime.
      const minTurn = scheduled ? SCHEDULED_RESERVE_MS : MIN_TURN_MS;
      do {
        runtime.rewakeAfterPump = false;
        const yielded = await pumpTurn(broadcast, runtime, undefined, deadline);
        if (!yielded && !runtime.rewakeAfterPump) break;
      } while (!closed && !scheduledSignal?.aborted && !(scheduled && route && !route.current()) && Date.now() + minTurn < deadline);
    } finally {
      runtime.pumping = false;
      if (runtime.rewakeAfterPump) {
        runtime.rewakeAfterPump = false;
        if (deadline === undefined) wake(broadcast, runtime);
      }
    }
  }
  async function pumpTurn(broadcast: LiveBroadcastView, runtime: Runtime, throughSequence?: number, deadline?: number) {
    let acquired = false;
    try {
      if (deadline !== undefined) {
        acquired = await claimPartition(broadcast, runtime, deadline);
      } else for (let leaseAttempt = 0; leaseAttempt < 8 && !closed; leaseAttempt++) {
        if (await acquireLease(broadcast, runtime)) { acquired = true; break; }
        await sleep(Math.min(1_000, 100 * (leaseAttempt + 1)));
      }
      if (!acquired) return;
      runtime.workerFailures.clear();
      delete runtime.deferredSOC;
      delete runtime.blockedPlaylistPath;
      await reopenMedia(broadcast, runtime);
      let reopenedAtConfirmed = runtime.mediaConfirmedVersion;
      for (;;) {
        if (closed || !(await hasLease(broadcast, runtime))) return;
        for (const [sequence, failure] of runtime.workerFailures) {
          if (failure.count < RETRIES) continue;
          console.error(JSON.stringify({
            level: "error", event: "live_publication_worker_failed", broadcastId: broadcast.id,
            sequence, attempts: failure.count, error: errorMessage(failure.error),
          }));
          throw failure.error;
        }
        if (intakeClosed(runtime)) return true;
        if (throughSequence === undefined) runtime.rewakeAfterPump = false;
        // Observe before reading, so a worker that settles during the read is not missed.
        const observedWork = runtime.workVersion;
        // A new PUT can replace the wake promise while these reads are pending.
        const observedWake = runtime.wakePromise;
        const { rows, hasPlaylist } = await actionableEvents(broadcast, runtime, throughSequence);
        let startedMedia = false;
        for (const row of rows) {
          if (intakeClosed(runtime)) return true;
          if (row.kind === "master") {
            await finishEvent(broadcast, runtime, row.sequence, { status: "skipped" });
            continue;
          }
          if (row.kind === "media" && runtime.active.size < PARALLEL_MEDIA_UPLOADS) {
            startMedia(broadcast, runtime, row);
            startedMedia = true;
          }
        }
        if (!startedMedia && !rows.length && runtime.active.size < PARALLEL_MEDIA_UPLOADS &&
            runtime.mediaConfirmedVersion > reopenedAtConfirmed) {
          reopenedAtConfirmed = runtime.mediaConfirmedVersion;
          if (await reopenMedia(broadcast, runtime)) continue;
        }
        // Feed writes take several seconds. Pick the newest playable prefix
        // after each write settles, while media can continue in parallel.
        // The init and first media requests usually precede any playlist.
        // Select and retire snapshots from the same read. A concurrent
        // commit will be considered on the next wake.
        const checkPlaylists = runtime.feedInFlight === undefined && hasPlaylist &&
          (!("paidOwner" in config) || runtime.blockedPlaylistPath === undefined);
        const observedConfirmed = runtime.mediaConfirmedVersion;
        const snapshots = checkPlaylists ? await events(broadcast) : undefined;
        const playlist = snapshots && await nextFeedPlaylist(broadcast, runtime, snapshots, throughSequence, observedConfirmed);
        let startedPlaylist = false;
        if (playlist && snapshots) {
          if (intakeClosed(runtime)) return true;
          await skipPlaylistsBefore(broadcast, runtime, snapshots, playlist.sequence);
          if (intakeClosed(runtime)) return true;
          if (playlist.status === "pending" || playlist.status === "uploading") {
            startPlaylist(broadcast, runtime, playlist);
            startedPlaylist = true;
          }
        }
        if (startedMedia || startedPlaylist || observedWork !== runtime.workVersion) continue;
        if (runtime.active.size || runtime.feedInFlight !== undefined) {
          const waiting = [...runtime.active.values(), observedWake];
          if (runtime.feedInFlight !== undefined) waiting.push(runtime.feedChain);
          if (runtime.slice && runtime.active.size < PARALLEL_MEDIA_UPLOADS) {
            // While every observed candidate is blocked, poll only the
            // indexed unfinished set. Allocated sequence numbers are not commits.
            const same = rows.map(row => row.sequence);
            const tick = Symbol();
            while (!closed && !intakeClosed(runtime) && observedWork === runtime.workVersion) {
              if (await Promise.race([...waiting, sleep(500).then(() => tick)]) !== tick) break;
              const [probe, nextPlaylist] = await Promise.all([
                db.prepare(
                  `SELECT sequence FROM live_swarm_publication_events
                   WHERE community_id=? AND broadcast_id=? AND kind<>'playlist' AND status IN ('pending','uploading')
                   ORDER BY sequence LIMIT 100`,
                ).bind(broadcast.communityId, broadcast.id).all<{ sequence: number }>(),
                !hasPlaylist && runtime.feedInFlight === undefined ? db.prepare(
                  `SELECT sequence FROM live_swarm_publication_events
                   WHERE community_id=? AND broadcast_id=? AND kind='playlist' AND status IN ('pending','uploading')
                   ORDER BY sequence LIMIT 1`,
                ).bind(broadcast.communityId, broadcast.id).first<{ sequence: number }>() : Promise.resolve(null),
              ]);
              if (nextPlaylist !== null) break;
              const seen = probe.results.map(r => r.sequence)
                .filter(n => !runtime.active.has(n));
              if (seen.length !== same.length || seen.some((n, i) => n !== same[i])) break;
            }
            continue;
          }
          // Another request owns a different runtime and cannot signal this
          // promise. Recheck the shared journal while a media lane is free.
          if (options?.waitUntil && runtime.active.size < PARALLEL_MEDIA_UPLOADS)
            waiting.push(sleep(500).then(() => {}));
          await Promise.race(waiting);
          continue;
        }
        // Also covers a playlist whose confirmation committed but lost its reply.
        if (options?.waitUntil) await reconcileAdmission(broadcast).catch(() => undefined);
        else queueAdmissionRecovery(broadcast, runtime);
        return;
      }
    } catch (error) {
      // Work already started still needs the lease to record its result. Nothing new starts here,
      // and each worker keeps checking for a lease that really expired.
      await Promise.all([...runtime.active.values(), runtime.feedChain]);
      throw error;
    } finally {
      // No race against a release timer. In-flight POSTs own their lanes
      // until settled, including cancellation or shutdown during a scan.
      if (runtime.slice) await Promise.all([...runtime.active.values(), runtime.feedChain]);
      try {
        if ((acquired && !closed || runtime.slice) && runtime.leaseOwner) {
          const token = runtime.leaseOwner;
          const release = () => db.prepare(
            `UPDATE live_swarm_publications SET lease_owner=NULL, lease_expires_at_ms=0, updated_at_ms=?
             WHERE community_id=? AND broadcast_id=? AND lease_owner=?`,
          ).bind(Date.now(), broadcast.communityId, broadcast.id, token).run();
          try { await release(); }
          catch {
            if (runtime.slice && !scheduledExhausted(0)) await release().catch(() => undefined);
          }
        }
      } finally {
        if (runtime.slice) {
          delete runtime.slice;
          delete runtime.leaseOwner;
        }
      }
    }
  }
  async function waitForRuntime(runtime: Runtime) {
    while (runtime.pumping || runtime.active.size || runtime.feedInFlight !== undefined) {
      await Promise.race([...runtime.active.values(), sleep(25)]);
    }
    await runtime.feedChain;
  }
  function summarize(rows: EventRow[], state?: PublicationRow): LivePublicationView {
    const failed = rows.filter((row) => row.status === "failed");
    const confirmed = rows.filter((row) => row.status === "confirmed");
    return {
      mode: "swarm",
      playback: "direct-gateway",
      pendingFiles: rows.filter((row) => row.kind === "media" && row.status === "pending").length,
      activeUploads: rows.filter((row) => row.kind === "media" && row.status === "uploading").length,
      pendingPlaylistUpdates: rows.filter((row) => row.kind === "playlist" && (row.status === "pending" || row.status === "uploading")).length,
      confirmedFiles: rows.filter((row) => row.kind === "media" && row.status === "confirmed").length,
      confirmedPlaylistUpdates: rows.filter((row) => row.kind === "playlist" && row.status === "confirmed").length,
      confirmedBytes: confirmed.reduce((sum, row) => sum + row.byteLength, 0),
      failedFiles: failed.length,
      ...(state ? {
        feedOwner: state.feedOwner,
        feedTopic: state.feedTopic,
        ...(state.finalSequence !== undefined ? { finalSequence: state.finalSequence } : {}),
        ...(state.finalFeedIndex ? { finalFeedIndex: state.finalFeedIndex } : {}),
        ...(state.finalPayloadSha256 ? { finalPayloadSha256: state.finalPayloadSha256 } : {}),
        ...(state.finalConfirmedAtMs !== undefined ? { finalConfirmedAtMs: state.finalConfirmedAtMs } : {}),
      } : {}),
      ...(failed.at(-1)?.error ? { lastError: failed.at(-1)!.error!.replace(RETRY_AFTER, "") } : {}),
    };
  }
  function wake(broadcast: LiveBroadcastView, runtime: Runtime, throughSequence?: number) {
    if (closed) return;
    const resolve = runtime.wakeResolve;
    runtime.wakePromise = new Promise<void>((next) => { runtime.wakeResolve = next; });
    resolve();
    if (!runtime.pumping) {
      if (options?.waitUntil && "paidOwner" in config && throughSequence === undefined) {
        // Register before starting any lease I/O. If registration throws,
        // fail the request and leave its committed row available on retry.
        const deadline = Date.now() + DISPATCH_MS;
        let done!: () => void;
        const held = new Promise<void>(resolve => { done = resolve; });
        options.waitUntil(held);
        const running = pump(broadcast, runtime, undefined, deadline);
        runtime.pumpPromise = running;
        void running.then(done, done);
        return running;
      }
      const running = pump(broadcast, runtime, throughSequence);
      runtime.pumpPromise = running;
      const settled = running.catch(() => undefined);
      if (options?.waitUntil) options.waitUntil(settled);
      else void settled;
    } else {
      runtime.rewakeAfterPump = true;
    }
    return runtime.pumpPromise;
  }
  function feedReader(state: PublicationRow, signal: AbortSignal) {
    if (local) return local.feed(new Topic(state.feedTopic), signal);
    return bee.feed.makeReader(new Topic(state.feedTopic), key.publicKey().address(), { signal });
  }
  /** The playlist in a feed payload, or in the file it names. The signed feed authenticates the
   * pointer, not the bytes returned by the gateway. */
  async function payloadPlaylist(payload: Uint8Array, signal: () => AbortSignal) {
    const text = new TextDecoder().decode(payload);
    if (text.startsWith("#EXTM3U")) return payload;
    const decoded = JSON.parse(text);
    if (decoded?.schema !== PLAYLIST_REFERENCE_SCHEMA || typeof decoded.reference !== "string") return null;
    const reference = validHex(decoded.reference, 64, "invalid_swarm_playlist_reference");
    const response = await readObject(reference, signal());
    if (response.status !== 200 || response.redirected) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    return new Uint8Array(await response.arrayBuffer());
  }
  async function readPayloadPlaylist(payload: Uint8Array) {
    try {
      const limit = scheduled ? Math.min(20_000, scheduledRemainingMs()!) : 20_000;
      return await within(limit, async signal => payloadPlaylist(payload, () => signal), scheduledSignal);
    } catch {
      return null;
    }
  }
  /** Read back the playlist at one confirmed row's own slot. A feed search can miss a new slot, or
   * outlast End. Returns nothing if a read fails or finds nothing, since a later read may succeed. */
  async function slotPlaylist(state: PublicationRow, row: EventRow, until: number) {
    if (!row.feedIndex || !row.payloadSha256) return "conflict" as const;
    const index = new FeedIndex(row.feedIndex);
    const limit = () => Math.min(FEED_CALL_MS, until - Date.now());
    try {
      let limitMs = limit();
      if (limitMs <= 0) return undefined;
      const { payload } = await within(limitMs, signal => feedReader(state, signal).downloadPayload({ index }));
      const bytes = payload.toUint8Array();
      if (await sha256Hex(bytes) !== row.payloadSha256) return "conflict" as const;
      limitMs = limit();
      if (limitMs <= 0) return undefined;
      return await within(limitMs, signal => payloadPlaylist(bytes, () => signal)) ?? undefined;
    } catch {
      return undefined;
    }
  }
  async function confirmedSlot(broadcast: LiveBroadcastView) {
    const row = await db.prepare(
      `SELECT feed_index AS "index", payload_sha256 AS hash FROM live_swarm_publication_events
       WHERE community_id=? AND broadcast_id=? AND kind='playlist' AND status='confirmed'
         AND feed_index IS NOT NULL AND payload_sha256 IS NOT NULL ORDER BY sequence DESC LIMIT 1`,
    ).bind(broadcast.communityId, broadcast.id).first<{ index: string; hash: string }>();
    return row ?? undefined;
  }
  // Cache one immutable reconstruction only. Always fetch and hash fresh remote bytes.
  let verifiedVersion: { key: string; digest: string } | undefined;
  async function downloadPlaylist(broadcast: LiveBroadcastView, viewer?: ViewerRead) {
    try {
      const state = await ensurePublication(broadcast, viewer !== undefined);
      // A feed search can take longer than a viewer waits, and the journal already names the slot.
      // A sealed replay has only that slot. It never falls back to a search.
      const sealed = state.finalSequence !== undefined;
      if (viewer && sealed && (!state.finalFeedIndex || !state.finalPayloadSha256)) return null;
      const slot = !viewer ? undefined
        : sealed ? { index: state.finalFeedIndex!, hash: state.finalPayloadSha256! }
        : viewer.search ? undefined : await confirmedSlot(broadcast);
      // A feed lookup can outlast the retry threshold. Keep it in flight
      // until a verified result wins or the shared viewer budget expires.
      const onSlowFeed = viewer?.onSlowFeed;
      if (!viewer && scheduled) {
        return await within(Math.min(20_000, scheduledRemainingMs()!), async signal => {
          const result = await feedReader(state, signal).downloadPayload();
          const payload = result.payload.toUint8Array();
          return await payloadPlaylist(payload, () => signal);
        }, scheduledSignal);
      }
      const signal = viewer
        ? viewerSignal(viewer, PLAYLIST_READ_BUDGET_MS)
        : AbortSignal.timeout(20_000);
      const reader = feedReader(state, signal);
      const timer = onSlowFeed && setTimeout(onSlowFeed, VIEWER_READ_TIMEOUT_MS);
      const result = await reader.downloadPayload(slot && { index: new FeedIndex(slot.index) }).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
      });
      if (viewer) viewerRemaining(viewer);
      const payload = result.payload.toUint8Array();
      const index = result.feedIndex.toHex();
      if (slot && (index !== slot.index || await sha256Hex(payload) !== slot.hash)) return null;
      const playlist = await payloadPlaylist(payload, () => viewer ? viewerSignal(viewer) : signal);
      // The slot's hash covers a playlist held in the feed itself. One found by a search still has
      // to match a journaled version below.
      if (!playlist || (playlist === payload && (slot || !viewer))) return playlist;
      // Recovery and sealing compare against their own pending version before committing it.
      if (viewer) {
        viewerRemaining(viewer);
        const hash = await sha256Hex(payload);
        const cacheKey = JSON.stringify([broadcast.communityId, broadcast.id, index, hash, state.finalSequence]);
        const actual = await sha256Hex(playlist);
        viewerRemaining(viewer);
        if (verifiedVersion?.key === cacheKey) return actual === verifiedVersion.digest ? playlist : null;
        const rows = await events(broadcast);
        // A signed update can become visible before its acknowledgement reaches the writer.
        const version = rows.find(row => row.kind === "playlist" && row.feedIndex === index &&
          row.payloadSha256 === hash && (state.finalSequence === undefined
            ? row.status === "confirmed" || row.status === "uploading" || row.status === "pending"
            : row.status === "confirmed" && row.sequence === state.finalSequence));
        if (!version) return null;
        // Database and bucket reads do not take an AbortSignal. Check again
        // between operations so a losing attempt cannot populate the cache.
        viewerRemaining(viewer);
        const expected = await rewrittenVersion(broadcast, version, rows, state, false, viewer);
        if (actual !== await sha256Hex(expected)) return null;
        viewerRemaining(viewer);
        if (version.status === "confirmed") verifiedVersion = { key: cacheKey, digest: actual };
      }
      return playlist;
    } catch {
      return null;
    }
  }
  async function rewrittenVersion(
    broadcast: LiveBroadcastView, version: EventRow, rows: EventRow[], state: PublicationRow, requireEnd = false,
    viewer?: ViewerRead, requireAllMedia = false,
  ) {
    const object = await bucket.get(versionKey(broadcast.communityId, broadcast.id, version));
    if (!object) throw new Error("swarm_versioned_playlist_missing");
    if (viewer) viewerRemaining(viewer);
    const original = new TextDecoder().decode(await object.arrayBuffer());
    if (viewer) viewerRemaining(viewer);
    if (requireEnd && !original.includes("#EXT-X-ENDLIST")) throw new CommunityError("live_closing_playlist_unconfirmed", 503);
    if (requireAllMedia) {
      const included = new Set(playlistMediaPaths(original));
      const media = rows.filter(row => row.kind === "media");
      if (media.some((row, i) => !unusedInit(media, i) && (row.sequence >= version.sequence ||
          !included.has(row.path) || row.status !== "confirmed" || !row.reference)))
        throw new CommunityError("live_final_playlist_unconfirmed", 503);
    }
    const references = new Map<string, string>();
    for (const row of rows) {
      if (row.sequence < version.sequence && row.kind === "media" && row.reference) references.set(row.path, row.reference);
    }
    return new TextEncoder().encode(rewritePlaylist(original, path => references.get(path), state.gatewayUrl));
  }
  async function latestPlaylist(broadcast: LiveBroadcastView) {
    const row = await db.prepare(
      `SELECT * FROM live_swarm_publication_events
       WHERE community_id=? AND broadcast_id=? AND kind='playlist' ORDER BY sequence DESC LIMIT 1`,
    ).bind(broadcast.communityId, broadcast.id).first<Record<string, unknown>>();
    return row ? eventRow(row) : null;
  }
  async function playlistReceipt(row: EventRow, runtime: Runtime): Promise<LivePublicationJournalEvent["playlist"]> {
    const cached = runtime.playlistReceipts.get(row.sequence);
    if (cached) return cached;
    const object = await bucket.get(versionKey(row.communityId, row.broadcastId, row));
    if (!object) return undefined;
    const text = new TextDecoder().decode(await object.arrayBuffer());
    const numbers = playlistMediaPaths(text)
      .map((path) => /^segment-(\d+)\.m4s$/.exec(path)?.[1])
      .filter((value): value is string => !!value)
      .map(Number)
      .sort((a, b) => a - b);
    const segmentDurations: { segment: number; durationSeconds: number }[] = [];
    let durationSeconds: number | undefined;
    for (const line of text.split(/\r?\n/)) {
      const duration = /^#EXTINF:([0-9.]+)/.exec(line.trim())?.[1];
      if (duration !== undefined) durationSeconds = Number(duration);
      const segment = /^segment-(\d+)\.m4s$/.exec(line.trim())?.[1];
      if (segment && durationSeconds !== undefined && Number.isFinite(durationSeconds)) {
        segmentDurations.push({ segment: Number(segment), durationSeconds });
        durationSeconds = undefined;
      }
    }
    let highest = 0;
    for (const value of numbers) {
      if (value !== highest + 1) break;
      highest = value;
    }
    const receipt = {
      mediaSegmentCount: numbers.length,
      highestContiguousMediaSegment: highest,
      closing: text.includes("#EXT-X-ENDLIST"),
      segmentDurations,
    };
    runtime.playlistReceipts.set(row.sequence, receipt);
    return receipt;
  }
  async function playlistAdmissionReady(broadcast: LiveBroadcastView) {
    const runtime = runtimeFor(broadcast);
    const rows = await events(broadcast);
    const confirmedMedia = (path: string, beforeSequence: number) => rows.some((candidate) =>
      candidate.kind === "media" && candidate.path === path && candidate.sequence < beforeSequence &&
      candidate.status === "confirmed" && !!candidate.reference);
    for (const row of [...rows].reverse()) {
      if (row.kind !== "playlist" || row.status !== "confirmed") continue;
      const receipt = await playlistReceipt(row, runtime);
      if (!receipt || receipt.highestContiguousMediaSegment < 1) continue;
      const object = await bucket.get(versionKey(broadcast.communityId, broadcast.id, row));
      if (!object) continue;
      const paths = playlistMediaPaths(new TextDecoder().decode(await object.arrayBuffer()));
      if (paths.includes("init.m4s") && paths.includes("segment-1.m4s") &&
        confirmedMedia("init.m4s", row.sequence) && confirmedMedia("segment-1.m4s", row.sequence))
        return true;
    }
    return false;
  }
  let admissionTablePresent = false;
  async function hasAdmissionTable() {
    if (admissionTablePresent) return true;
    const table = await db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='live_broadcasts'`,
    ).first<Record<string, unknown>>();
    if (table) admissionTablePresent = true;
    return admissionTablePresent;
  }
  async function admissionAuthorityPreparing(broadcast: LiveBroadcastView) {
    if (!(await hasAdmissionTable())) return false;
    const row = await db.prepare(
      `SELECT admission_state FROM live_broadcasts WHERE community_id=? AND broadcast_id=?`,
    ).bind(broadcast.communityId, broadcast.id).first<Record<string, unknown>>();
    return row?.admission_state === "preparing";
  }
  async function reconcileAdmission(broadcast: LiveBroadcastView) {
    if (!(await admissionAuthorityPreparing(broadcast))) return;
    if (!(await playlistAdmissionReady(broadcast))) return;
    await checkPublication(broadcast);
    const now = Date.now();
    await db.prepare(
      `UPDATE live_broadcasts SET admission_state='live', admitted_at_ms=?, revision=revision+1, updated_at_ms=?
       WHERE community_id=? AND broadcast_id=? AND admission_state='preparing'`,
    ).bind(now, now, broadcast.communityId, broadcast.id).run();
  }
  function queueAdmissionRecovery(broadcast: LiveBroadcastView, runtime: Runtime) {
    runtime.admissionRetryNeeded = true;
    if (runtime.admissionRecoveryRunning) return;
    runtime.admissionRecoveryRunning = true;
    void (async () => {
      let retryDelayMs = 250;
      try {
        for (;;) {
          if (closed) return;
          runtime.admissionRetryNeeded = false;
          try {
            await reconcileAdmission(broadcast);
            if (!runtime.admissionRetryNeeded) return;
            retryDelayMs = 250;
          } catch (error) {
            if (error instanceof CommunityError && error.code === "live_paid_writer_invalid") return;
            await recoverySleep(retryDelayMs);
            if (closed) return;
            retryDelayMs = Math.min(2_000, retryDelayMs * 2);
          }
        }
      } finally {
        runtime.admissionRecoveryRunning = false;
      }
    })().catch(() => {
      runtime.admissionRecoveryRunning = false;
    });
  }
  type ClosingIntent = {
    index: string; hash: string; reference?: string; sentAtMs?: number;
    // Resends so far, when sending stopped, and the earliest time for the next
    // resend or, once stopped, for the next read.
    resends?: number; nextAtMs?: number; stoppedAtMs?: number;
  };
  type Recoverable = LiveBroadcastView & {
    hostCapture?: HostCapture;
    recovery?: { source: number; closing: number; intent?: ClosingIntent };
  };
  const invalidDeadline = "live_replay_deadline_invalid";
  function recoveredBroadcast(value: unknown): Recoverable | null {
    if (!value || typeof value !== "object") return null;
    const broadcast = value as LiveBroadcastView;
    if (
      broadcast.schema !== LIVE_BROADCAST_VERSION ||
      typeof broadcast.id !== "string" ||
      typeof broadcast.communityId !== "string" ||
      typeof broadcast.postId !== "string" ||
      broadcast.mediaTransport !== "swarm"
    )
      return null;
    if (!Number.isSafeInteger(broadcast.replayUntilMs) || broadcast.replayUntilMs <= 0 ||
        broadcast.replayUntilMs > 8_640_000_000_000_000) throw new CommunityError(invalidDeadline, 503);
    return broadcast;
  }
  // A paid writer works only while a request keeps it alive, so pieces that were
  // accepted just before the host's page was lost can still wait to be stored. Try
  // them once more, within one request's time. Playlists without a slot are settled
  // as the close does it: the closing playlist names every piece that is stored.
  async function storeLastMedia(broadcast: Recoverable, capture: HostCapture) {
    await settleAbandonedMediaUploads(broadcast);
    const now = Date.now();
    await db.prepare(
      `UPDATE live_swarm_publication_events SET attempts=0,
         status=CASE kind WHEN 'media' THEN 'pending' ELSE 'skipped' END,
         error=CASE kind WHEN 'media' THEN NULL ELSE 'live_grace_expired' END
       WHERE community_id=? AND broadcast_id=?
         AND ((kind='media' AND status='failed')
           OR (kind='playlist' AND feed_index IS NULL AND status IN ('pending','uploading','failed')))
         AND EXISTS (SELECT 1 FROM live_swarm_publications p WHERE p.community_id=? AND p.broadcast_id=?
           AND p.final_sequence IS NULL AND p.lease_expires_at_ms<=?)
         AND EXISTS (SELECT 1 FROM live_broadcasts b WHERE b.community_id=? AND b.broadcast_id=?
           AND b.admission_state='live' AND json_extract(b.broadcast_json,'$.hostCapture.id')=?)`,
    ).bind(broadcast.communityId, broadcast.id, broadcast.communityId, broadcast.id, now,
      broadcast.communityId, broadcast.id, capture.id).run();
    // Whatever this turn leaves behind, the Live is closed after it.
    await pump(broadcast, runtimeFor(broadcast), undefined, now + DISPATCH_MS).catch(() => undefined);
  }
  // Record the immutable replay boundary before any recovery write. The one
  // active slot is freed by this commit, even when the gateway is unavailable.
  async function expireCapture(broadcast: Recoverable, revision: number, admitted: boolean) {
    const capture = broadcast.hostCapture;
    if (!capture || !captureExpired(capture, Date.now())) return false;
    await settleAbandonedMediaUploads(broadcast);
    let state = await publication(broadcast);
    let rows = await events(broadcast);
    let triedMedia = false;
    if (!scheduled && admitted && "paidOwner" in config && state.leaseExpiresAtMs <= Date.now() &&
        rows.some(row => row.kind === "media" && row.status !== "confirmed" && row.status !== "skipped")) {
      triedMedia = true;
      await storeLastMedia(broadcast, capture);
      // A process that is stopping leaves the try and the close to the next one.
      if (closed) return true;
      state = await publication(broadcast);
      rows = await events(broadcast);
    }
    // A newer playlist without a receipt cannot be a replay source. If it holds
    // a feed slot, recordingBoundary still refuses to write past it.
    const latest = rows.findLast(row => row.kind === "playlist" && row.status === "confirmed");
    const now = Date.now();
    if (state.leaseExpiresAtMs > now) return true;
    if (!admitted && latest && await playlistAdmissionReady(broadcast)) {
      await reconcileAdmission(broadcast);
      return true;
    }
    const ended: Recoverable = {
      ...broadcast, state: "ended", endReason: "grace_expired", endedAtMs: now, updatedAtMs: now,
      ...(admitted ? { replayPending: true, recovery: { source: latest?.sequence ?? 0, closing: state.nextSequence } } : {}),
    };
    const expiredFence = scheduled ? ` AND ${expiredCaptureSql.replaceAll("b.", "")}` : "";
    const expiredArgs = scheduled ? [now, now] : [];
    const commit = db.prepare(
      `UPDATE live_broadcasts SET admission_state=?, broadcast_json=?, revision=revision+1, updated_at_ms=?
       WHERE community_id=? AND broadcast_id=? AND revision=? AND admission_state=?${expiredFence}
       AND EXISTS (SELECT 1 FROM live_swarm_publications p WHERE p.community_id=? AND p.broadcast_id=?
         AND p.next_sequence=? AND p.lease_expires_at_ms<=?)
       AND NOT EXISTS (SELECT 1 FROM live_swarm_publication_events e WHERE e.community_id=? AND e.broadcast_id=?
         AND e.sequence>?)`,
    ).bind(admitted ? "ended" : "unpublished", JSON.stringify(ended), now,
      broadcast.communityId, broadcast.id, revision, admitted ? "live" : "preparing", ...expiredArgs,
      broadcast.communityId, broadcast.id, state.nextSequence, now,
      broadcast.communityId, broadcast.id, rows.at(-1)?.sequence ?? 0);
    // Reserve the replay object key before a delayed PUT can allocate it.
    // Work still waiting for missing media must not keep a dead host active.
    // Keep a playlist that holds a feed slot: its write may already be public,
    // so finishExpired settles that exact slot before it closes the replay.
    const terminal = `EXISTS (SELECT 1 FROM live_broadcasts WHERE community_id=? AND broadcast_id=?
      AND admission_state IN ('ended','unpublished') AND revision=? AND broadcast_json=?)`;
    const args = [broadcast.communityId, broadcast.id];
    const cleanupEvents = admitted && (scheduled || "paidOwner" in config)
      ? [
          db.prepare(`UPDATE live_swarm_publication_events SET status='skipped', error='live_grace_expired'
            WHERE community_id=? AND broadcast_id=? AND kind IN ('playlist','master') AND feed_index IS NULL
              AND status IN ('pending','uploading','failed') AND ${terminal}`)
            .bind(...args, ...args, revision + 1, JSON.stringify(ended)),
          ...(scheduled
            ? [db.prepare(`UPDATE live_swarm_publication_events SET status='pending', attempts=0, error=NULL
                WHERE community_id=? AND broadcast_id=? AND kind='media' AND status='failed' AND ${terminal}`)
                .bind(...args, ...args, revision + 1, JSON.stringify(ended))]
            : []),
        ]
      : [
          db.prepare(`UPDATE live_swarm_publication_events SET status='skipped',error='live_grace_expired'
            WHERE community_id=? AND broadcast_id=? AND feed_index IS NULL
              AND (status IN ('pending','uploading') OR (kind='media' AND status='failed')) AND ${terminal}`)
            .bind(...args, ...args, revision + 1, JSON.stringify(ended)),
        ];
    const [result] = await db.batch([
      commit,
      db.prepare(`UPDATE live_swarm_publications SET next_sequence=next_sequence+1
        WHERE community_id=? AND broadcast_id=? AND next_sequence=? AND ${terminal}`)
        .bind(...args, state.nextSequence, ...args, revision + 1, JSON.stringify(ended)),
      ...cleanupEvents,
    ]);
    if (result.meta.changes) closeLiveChat(rawDb, ended);
    if (result.meta.changes && admitted && !scheduledExhausted()) await finishExpired(ended, revision + 1, { triedMedia });
    return true;
  }

  async function recordingBoundary(broadcast: Recoverable, source?: number) {
    const state = await publication(broadcast);
    const rows = await events(broadcast);
    const prior = source === undefined ? rows.findLast(row => row.kind === "playlist")
      : rows.find(row => row.sequence === source);
    if (!prior || prior.kind !== "playlist" || prior.status !== "confirmed" || !prior.feedIndex || !prior.payloadSha256) return;
    if (rows.some(row => row.kind === "playlist" && row.status !== "confirmed" && row.feedIndex)) return;
    const object = await bucket.get(versionKey(broadcast.communityId, broadcast.id, prior));
    if (!object) return;
    const original = new TextDecoder().decode(await object.arrayBuffer());
    const segments = original.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#"));
    if (!segments.length || segments.some((name, i) => name !== `segment-${i + 1}.m4s`) ||
        !playlistMediaPaths(original).includes("init.m4s")) return;
    const media = rows.filter(row => row.kind === "media" && row.status === "confirmed");
    const included = new Set(playlistMediaPaths(original));
    // A later segment may commit before an older cumulative playlist arrives.
    // Recover only a unique, ordered, service-marked extension of its prefix.
    // Never reorder journal entries or reinterpret legacy omissions.
    const crossed = media.filter(row => row.sequence < prior.sequence &&
      !included.has(row.path) && !/^init-r\d+\.m4s$/.test(row.path));
    if (crossed.length) {
      const last = media.findLast(row => row.sequence < prior.sequence && included.has(row.path));
      const all = rows.filter(row => row.kind === "media");
      if (!last || last.path !== segments.at(-1) || crossed[0]!.sequence <= last.sequence ||
          media.some(row => !row.reference) ||
          new Set(all.map(row => row.path)).size !== all.length ||
          all.some((row, i) => row.sequence < prior.sequence && /^init-r\d+\.m4s$/.test(row.path) &&
            !included.has(row.path) && !unusedInit(all, i)))
        return;
      const references = new Set(media.filter(row => row.sequence < prior.sequence).map(row => row.path));
      if ([...included].some(path => !references.has(path))) return;
    }
    const priorRefs = new Map(media.filter(row => row.sequence < prior.sequence && row.reference).map(row => [row.path, row.reference!]));
    const referenceFor = (path: string) => priorRefs.get(path);
    const rewritten = rewritePlaylist(original, referenceFor, state.gatewayUrl);
    const alreadyClosed = original.split(/\r?\n/).some(line => line.trim() === "#EXT-X-ENDLIST");
    // Only append an unbroken suffix. A replacement init, duplicate path,
    // missing timing or unexplained gap must leave the replay unavailable.
    // A file the journal received but never delivered ends the suffix there.
    const allMedia = new Set(rows.filter(row => row.kind === "media").map(row => row.path));
    const confirmedMedia = new Set(media.map(row => row.path));
    const undelivered = (path: string) => allMedia.has(path) && !confirmedMedia.has(path);
    let appended = 0;
    let suffix = "";
    const later = crossed.concat(media.filter(row => row.sequence > prior.sequence));
    const part = broadcast.hostCapture?.continuation;
    const tail = later.filter(row => !/^init-r\d+\.m4s$/.test(row.path));
    const target = Number(/^#EXT-X-TARGETDURATION:(\d+)\r?$/m.exec(original)?.[1]);
    if (tail.length && (alreadyClosed || !Number.isSafeInteger(target) || target < 1)) return;
    const inits = rows.filter(candidate => candidate.sequence > prior.sequence && /^init-r\d+\.m4s$/.test(candidate.path));
    let initCursor = 0;
    const HEAD_BATCH = scheduled ? 64 : 1;
    for (let start = 0; start < tail.length; start += HEAD_BATCH) {
      if (scheduledExhausted()) return;
      const batch: { offset: number; row: EventRow; initPath?: string }[] = [];
      let stopped = false;
      for (let offset = start; offset < Math.min(tail.length, start + HEAD_BATCH); offset++) {
        const row = tail[offset]!;
        const expected = `segment-${segments.length + offset + 1}.m4s`;
        if (row.path !== expected && undelivered(expected)) { stopped = true; break; }
        if (row.path !== expected || !row.reference) return;
        while (initCursor < inits.length && inits[initCursor]!.sequence < row.sequence) initCursor++;
        const init = inits[initCursor - 1];
        if (part && prior.sequence < part.firstSequence && row.sequence >= part.firstSequence &&
            init?.path !== `init-r${part.revision}.m4s`) return;
        let initPath: string | undefined;
        if (init && init.sequence > (tail[offset - 1]?.sequence ?? prior.sequence)) {
          if (undelivered(init.path)) { stopped = true; break; }
          if (init.status !== "confirmed" || !init.reference) return;
          initPath = init.path;
        }
        batch.push({ offset, row, initPath });
      }
      if (!batch.length) break;
      const metas = await Promise.all(batch.map(({ row }) =>
        bucket.head(versionKey(broadcast.communityId, broadcast.id, row))));
      for (let i = 0; i < batch.length; i++) {
        const { row, initPath } = batch[i]!;
        const meta = metas[i];
        if (row.sequence < prior.sequence && meta?.customMetadata?.orderedsegment !== "1") return;
        const timing = segmentTiming(meta?.customMetadata?.segmenttiming ?? "");
        if (!timing) return;
        if (initPath) suffix += `#EXT-X-DISCONTINUITY\n#EXT-X-MAP:URI="${initPath}"\n`;
        suffix += `#EXTINF:${timing.duration},\n#EXT-X-PROGRAM-DATE-TIME:${timing.date}\n${row.path}\n`;
        appended++;
      }
      if (stopped) break;
    }
    return { state, rows, prior, original, rewritten, alreadyClosed, suffix, later, offset: segments.length + appended };
  }

  async function resume(broadcast: Recoverable, revision: number, captureId: string) {
    const until = Date.now() + DISPATCH_MS;
    const capture = broadcast.hostCapture;
    for (;;) {
      const refusal = await resumeOnce(broadcast, revision, captureId, until);
      if (!refusal) return;
      // A paid writer works only while a request keeps it alive, so what the page
      // before had sent may arrive or finish now, and a request that was cut off
      // may leave its lease behind. That passes. It is no other host's live.
      if (!capture || !("paidOwner" in config) || refusal === "final")
        throw new CommunityError("live_resume_unavailable", 409);
      const now = Date.now();
      if (captureExpired(capture, now)) throw new CommunityError("live_capture_expired", 409);
      // No new turn of the pump can start any more. The page asks again in a
      // second and gets a full one, while the grace period still runs.
      if (now + MIN_TURN_MS >= until) throw new CommunityError("live_resume_pending", 503);
      await sleep(500);
    }
  }
  /** One attempt. "unsettled" may pass by itself, "final" does not. */
  async function resumeOnce(broadcast: Recoverable, revision: number, captureId: string, until: number) {
    await checkPublication(broadcast);
    const capture = broadcast.hostCapture;
    if (capture && "paidOwner" in config) {
      // The page that went away may have left its last files unfinished, and
      // scheduled recovery can come after the grace period. Finish them here,
      // within one request.
      const held = `EXISTS (SELECT 1 FROM live_broadcasts b WHERE b.community_id=? AND b.broadcast_id=?
        AND b.admission_state='live' AND json_extract(b.broadcast_json,'$.hostCapture.id')=?)`;
      const args = [broadcast.communityId, broadcast.id, capture.id];
      await settleAbandonedMediaUploads(broadcast);
      await reopenFeedIntent(broadcast, held, args);
      // A playlist without a slot was never written to the feed. Only the newest one
      // is sent again. An older one is settled here, in the same step: a recovery turn
      // that does not see the later ones could otherwise publish it after them.
      await db.prepare(
        `UPDATE live_swarm_publication_events AS e SET attempts=0, error=NULL,
           status=CASE WHEN e.kind='playlist' AND EXISTS (SELECT 1 FROM live_swarm_publication_events later
             WHERE later.community_id=e.community_id AND later.broadcast_id=e.broadcast_id
             AND later.kind='playlist' AND later.sequence>e.sequence) THEN 'skipped' ELSE 'pending' END
         WHERE e.community_id=? AND e.broadcast_id=? AND e.status='failed'
           AND (e.kind='media' OR (e.kind='playlist' AND e.feed_index IS NULL)) AND ${held}`,
      ).bind(broadcast.communityId, broadcast.id, ...args).run();
      // The checks below decide what a failed or incomplete turn left behind.
      await pump(broadcast, runtimeFor(broadcast), undefined, until).catch(() => undefined);
    }
    const snapshot = await recordingBoundary(broadcast);
    if ((snapshot?.rows ?? await events(broadcast)).some(row => row.status === "pending" || row.status === "uploading"))
      return "unsettled" as const;
    if (!capture || !snapshot || snapshot.alreadyClosed || snapshot.state.finalSequence !== undefined ||
        snapshot.rows.some(row => row.status !== "confirmed" && !(row.status === "skipped" &&
          (row.kind === "master" || (row.kind === "playlist" && !row.feedIndex && row.sequence < snapshot.prior.sequence)))))
      return "final" as const;
    const { state, rows, prior, suffix, offset, rewritten } = snapshot;
    // The journal names the slot. A search for the newest one is slow, can miss
    // it or fail, and says nothing more. A read that fails refuses nothing.
    const actual = await slotPlaylist(state, prior, Math.min(until, Date.now() + RESUME_READ_MS));
    if (!actual) return "unsettled" as const;
    if (actual === "conflict" || new TextDecoder().decode(actual) !== rewritten) return "final" as const;
    const now = Date.now();
    if (captureExpired(capture, now)) throw new CommunityError("live_capture_expired", 409);
    const next: HostCapture = {
      id: captureId, lastAtMs: now,
      continuation: { revision, source: prior.sequence, firstSequence: state.nextSequence, offset, suffix },
    };
    // Check both allocation and insertion. A delayed version write can insert
    // an already allocated sequence without changing the sequence counter.
    // Recheck grace at execution time, even if the service clock is behind.
    // The capture names the one Resume that wins. The revision is not compared
    // here: under the same capture only a late pulse of the page that went away
    // moves it, and that must not refuse the host who came back.
    const dbNow = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
    const changed = await db.prepare(
      `UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.hostCapture',json(?)),
         updated_at_ms=?,revision=revision+1
       WHERE community_id=? AND broadcast_id=? AND admission_state='live'
         AND json_extract(broadcast_json,'$.hostCapture.id')=?
         AND json_extract(broadcast_json,'$.hostCapture.lastAtMs') + ${LIVE_SILENCE_MS + LIVE_GRACE_MS} > ${dbNow}
         AND COALESCE(json_extract(broadcast_json,'$.hostCapture.failedAtMs'), ${dbNow}) + ${LIVE_GRACE_MS} > ${dbNow}
         AND EXISTS (SELECT 1 FROM live_swarm_publications p WHERE p.community_id=? AND p.broadcast_id=?
           AND p.next_sequence=? AND p.final_sequence IS NULL AND p.lease_expires_at_ms<=?)
         AND (SELECT COUNT(*) FROM live_swarm_publication_events WHERE community_id=? AND broadcast_id=?)=?`,
    ).bind(JSON.stringify(next), now, broadcast.communityId, broadcast.id, capture.id,
      broadcast.communityId, broadcast.id, state.nextSequence, now, broadcast.communityId, broadcast.id, rows.length).run();
    if (changed.meta.changes === 1) return undefined;
    // Only a file or a lease in the way passes by itself. Another capture or
    // state is a winner or the end, and the caller tells them apart.
    const same = "paidOwner" in config && await db.prepare(
      `SELECT 1 FROM live_broadcasts WHERE community_id=? AND broadcast_id=? AND admission_state='live'
         AND json_extract(broadcast_json,'$.hostCapture.id')=?`,
    ).bind(broadcast.communityId, broadcast.id, capture.id).first();
    if (same) return "unsettled" as const;
    throw new CommunityError("live_capture_changed", 409);
  }

  // The encoder starts from one on each page. Only the service assigns paths
  // in the durable recording and joins the previous camera's playlist.
  async function continueUpload(input: LiveTransportUpload): Promise<LiveTransportUpload> {
    const part = input.continuation;
    if (!part) {
      if (!input.captureId || input.path !== "live.m3u8") return input;
      const text = new TextDecoder().decode(input.bytes);
      for (const line of text.split(/\r?\n/)) if (line.startsWith("#EXTINF:")) checkPieceLength(line);
      return { ...input, bytes: new TextEncoder().encode(coverPieces(text)) };
    }
    const init = `init-r${part.revision}.m4s`;
    const segment = (index: number) => `segment-${part.offset + index}.m4s`;
    if (input.path === "init.m4s") return { ...input, path: init };
    const match = /^segment-([1-9]\d{0,8})\.m4s$/.exec(input.path);
    if (match) return { ...input, path: segment(Number(match[1])) };
    if (input.path === "master.m3u8") return input;
    if (input.path !== "live.m3u8") throw new CommunityError("invalid_live_media", 400);
    const object = await bucket.get(versionKey(input.broadcast.communityId, input.broadcast.id,
      { path: input.path, sequence: part.source }));
    if (!object) throw new CommunityError("live_resume_unavailable", 409);
    const prefix = new TextDecoder().decode(await object.arrayBuffer());
    const lines = new TextDecoder().decode(input.bytes).trimEnd().split(/\r?\n/);
    const map = lines.indexOf('#EXT-X-MAP:URI="init.m4s"');
    if (map < 0) throw new CommunityError("invalid_live_media", 400);
    let count = 0;
    const joined = [prefix.trimEnd(), ...(part.suffix ? [part.suffix.trimEnd()] : []),
      "#EXT-X-DISCONTINUITY", `#EXT-X-MAP:URI="${init}"`];
    for (const line of lines.slice(map + 1)) {
      if (!line) continue;
      if (line.startsWith("#EXTINF:")) {
        if (!line.endsWith(",")) throw new CommunityError("invalid_live_media", 400);
        checkPieceLength(line);
      } else if (line === `segment-${count + 1}.m4s`) {
        joined.push(segment(++count));
        continue;
      } else if (!line.startsWith("#EXT-X-PROGRAM-DATE-TIME:") && line !== "#EXT-X-ENDLIST")
        throw new CommunityError("invalid_live_media", 400);
      joined.push(line);
    }
    if (!count) throw new CommunityError("invalid_live_media", 400);
    return { ...input, bytes: new TextEncoder().encode(coverPieces(joined.join("\n") + "\n")) };
  }

  // A committed intent does not say whether its request ever left. Follow the
  // same rule as resolveDispatched: one 404 is not proof, so send only after the
  // quiet period, repeated 404s for the exact slot and a feed still at the
  // source. Each resend doubles the next wait. After the last one, the same
  // proof of absence stops sending for good. See claimStoppedRead for what follows.
  // Returns the revision to finish with, or undefined to stop here.
  async function resendClosing(broadcast: Recoverable, revision: number, intent: ClosingIntent, expected: string,
    state: PublicationRow, prior: EventRow) {
    const writer = writerFor(state), resends = intent.resends ?? 0;
    const due = intent.sentAtMs === undefined ? 0 : Math.max(intent.nextAtMs ?? 0, intent.sentAtMs + SOC_QUIET_MS);
    let latestLookup: ReturnType<LiveFeedWriter["downloadPayload"]> | undefined;
    for (let attempt = 0; attempt < RETRIES; attempt++) {
      if (attempt) {
        if (scheduled && Date.now() + 500 * attempt >= scheduled.deadlineMs - SETTLE_MS) return;
        await sleep(500 * attempt);
      }
      if (closed || scheduledExhausted()) return;
      const slot = await payloadState(writer, intent.index, intent.hash);
      if (slot === "match") return { revision, matched: true as const, latest: latestLookup };
      if (slot !== "absent") return;
      if (Date.now() < due) return;
      if (scheduled && !latestLookup && state.finalSequence === undefined) {
        latestLookup = writer.downloadPayload();
        latestLookup.catch(() => undefined);
      }
    }
    if (state.finalSequence !== undefined || scheduledExhausted()) return;
    const latest = await (latestLookup ?? writer.downloadPayload());
    if (latest.feedIndex.toHex() !== prior.feedIndex ||
        await sha256Hex(latest.payload.toUint8Array()) !== prior.payloadSha256) return;
    const payload = intent.reference
      ? JSON.stringify({ schema: PLAYLIST_REFERENCE_SCHEMA, reference: intent.reference }) : expected;
    if (await sha256Hex(new TextEncoder().encode(payload)) !== intent.hash) return;
    if (scheduledExhausted()) return;
    const batch = await postageFor(broadcast);
    const now = Date.now(), stop = resends >= CLOSING_RESENDS;
    if (now >= broadcast.replayUntilMs || scheduledExhausted()) return;
    // An intent from an older release has no send time. Start its delay now.
    const send = !stop && intent.sentAtMs !== undefined;
    const next: ClosingIntent = stop
      ? { ...intent, stoppedAtMs: now, nextAtMs: now + STOPPED_READ_MS } : send
      ? { ...intent, sentAtMs: now, resends: resends + 1, nextAtMs: now + closingWait(resends + 1) }
      : { ...intent, sentAtMs: now, nextAtMs: now + SOC_QUIET_MS };
    // The revision admits one sender. Count the resend before the handoff, so
    // a crash can use up an attempt but never add one.
    const claim = await db.prepare(
      `UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.recovery.intent',json(?)),
         revision=revision+1, updated_at_ms=?
       WHERE community_id=? AND broadcast_id=? AND revision=? AND admission_state='ended'
       AND json_extract(broadcast_json,'$.recovery.intent.index')=?
       AND json_extract(broadcast_json,'$.recovery.intent.hash')=?`,
    ).bind(JSON.stringify(next), now, broadcast.communityId, broadcast.id, revision, intent.index, intent.hash).run();
    if (stop && claim.meta.changes) console.error(JSON.stringify({
      level: "error", event: "live_replay_resend_stopped", broadcastId: broadcast.id, resends,
    }));
    if (!claim.meta.changes || !send || closed || Date.now() >= broadcast.replayUntilMs) return;
    try {
      await writer.uploadPayload(batch, payload, { index: new FeedIndex(intent.index) });
    } catch {
      // Only verified readback can turn an uncertain send into a replay.
    }
    return { revision: revision + 1 };
  }

  // Nothing is sent once a close has stopped, but its last request may still
  // land. Claim each read before it starts, so workers share one schedule.
  // Returns the revision to read with, or undefined to stop here.
  async function claimStoppedRead(broadcast: Recoverable, revision: number, intent: ClosingIntent) {
    const now = Date.now();
    if (now < (intent.nextAtMs ?? 0)) return;
    const claim = await db.prepare(
      `UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.recovery.intent.nextAtMs',?),
         revision=revision+1, updated_at_ms=?
       WHERE community_id=? AND broadcast_id=? AND revision=? AND admission_state='ended'`,
    ).bind(now + STOPPED_READ_MS, now, broadcast.communityId, broadcast.id, revision).run();
    return claim.meta.changes ? revision + 1 : undefined;
  }

  // Viewers already see an expired replay at its deadline, whatever kept it
  // from closing. Record it as lost, so it cannot hold back upgrades or the
  // removal of its stored files. This needs only the clock: an unreadable node,
  // a conflicting slot or an unusable recording must not keep it pending. The
  // recovery record stays as evidence; without replayPending nothing acts on it.
  // Match the JS check in recoveredBroadcast. SQLite extracts false and true
  // as 0 and 1, so a range check alone would accept a boolean deadline.
  const deadline = "json_extract(broadcast_json,'$.replayUntilMs')";
  const validDeadline = `COALESCE(json_type(broadcast_json,'$.replayUntilMs') IN ('integer','real')
    AND ${deadline} BETWEEN 1 AND 8640000000000000 AND ${deadline}=CAST(${deadline} AS INTEGER),0)`;
  async function settleExpiredReplays() {
    const now = Date.now();
    const due = `admission_state='ended' AND json_valid(broadcast_json) AND json_extract(broadcast_json,'$.replayPending')=1
         AND ${validDeadline} AND ${deadline}<=?`;
    // Nothing settles a feed write after this. Close it together with its replay.
    const [, lost] = await db.batch<Record<string, unknown>>([db.prepare(
      `UPDATE live_swarm_publication_events SET status='skipped', error='live_replay_lost'
       WHERE status IN ('pending','uploading') AND (community_id,broadcast_id) IN
         (SELECT community_id,broadcast_id FROM live_broadcasts WHERE ${due})`,
    ).bind(now), db.prepare(
      `UPDATE live_broadcasts SET broadcast_json=json_set(json_remove(broadcast_json,'$.replayPending'),'$.replayLostAtMs',?),
         revision=revision+1, updated_at_ms=?
       WHERE ${due}
       RETURNING broadcast_id AS broadcastId, json_extract(broadcast_json,'$.replayUntilMs') AS replayUntilMs,
         json_extract(broadcast_json,'$.recovery.intent.resends') AS resends,
         json_extract(broadcast_json,'$.recovery.intent.stoppedAtMs') AS stoppedAtMs`,
    ).bind(now, now, now)]);
    for (const row of lost!.results) console.error(JSON.stringify({ level: "error", event: "live_replay_lost", ...row }));
  }

  async function finishExpired(broadcast: Recoverable, revision: number, opts?: { triedMedia?: boolean }) {
    const boundary = broadcast.recovery;
    if (!boundary || !broadcast.replayPending || broadcast.endReason !== "grace_expired") return;
    // Check again right before each send: the deadline can pass during a turn.
    const expired = () => Date.now() >= broadcast.replayUntilMs;
    if (expired() || scheduledExhausted()) return;
    const stopped = boundary.intent?.stoppedAtMs !== undefined;
    if (stopped) {
      const current = await claimStoppedRead(broadcast, revision, boundary.intent!);
      if (current === undefined) return;
      revision = current;
    }
    await settleAbandonedMediaUploads(broadcast);
    let rows = await events(broadcast);
    const retainPaidMedia = scheduled || "paidOwner" in config;
    const pumpPaidMedia = retainPaidMedia && !opts?.triedMedia && rows.some(mediaRecoverable);
    if (!boundary.intent && (unresolvedFeedIntent(rows) || pumpPaidMedia)) {
      // The usual feed rules apply: read the exact slot first, and repeat only
      // the same bytes after the quiet period. Nothing else is left to publish.
      if (unresolvedFeedIntent(rows)) {
        await reopenFeedIntent(broadcast, `EXISTS (SELECT 1 FROM live_swarm_publications p
          WHERE p.community_id=? AND p.broadcast_id=? AND p.final_sequence IS NULL)${
          scheduled ? ` AND EXISTS (SELECT 1 FROM live_broadcasts b WHERE b.community_id=? AND b.broadcast_id=? AND ${owedReplaySql})` : ""
        }`, scheduled ? [broadcast.communityId, broadcast.id, broadcast.communityId, broadcast.id] : [broadcast.communityId, broadcast.id]);
      }
      const runtime = runtimeFor(broadcast);
      await pump(broadcast, runtime, undefined, scheduled ? scheduled.deadlineMs : "paidOwner" in config ? Date.now() + DISPATCH_MS : undefined);
      await waitForRuntime(runtime);
    }
    await settleAbandonedMediaUploads(broadcast);
    rows = await events(broadcast);
    if (!boundary.intent && (unresolvedFeedIntent(rows) || (retainPaidMedia && rows.some(mediaRecoverable)) || expired() || scheduledExhausted())) return;
    if (scheduledExhausted()) return;
    // A write settled after expiry is the newest recording. It is settled before
    // the closing intent is saved, so later turns select the same source.
    const source = rows.findLast(row => row.kind === "playlist" && row.status === "confirmed" &&
      row.sequence < boundary.closing)?.sequence ?? boundary.source;
    let state: PublicationRow, prior: EventRow, alreadyClosed = false, body: Uint8Array, expected: string,
      sequence: number, digest: string, offset: number, snapshotRows = rows, rewritten = "";
    let reusedSavedClose = false;
    if (scheduled && boundary.intent) {
      const candidateState = await publication(broadcast);
      const candidatePrior = rows.find(row => row.sequence === source);
      if (candidatePrior && candidatePrior.kind === "playlist" && candidatePrior.status === "confirmed" &&
          candidatePrior.feedIndex && candidatePrior.payloadSha256 &&
          !rows.some(row => row.kind === "playlist" && row.status !== "confirmed" && row.feedIndex)) {
        const savedObj = await bucket.get(
          versionKey(broadcast.communityId, broadcast.id, { sequence: boundary.closing, path: candidatePrior.path }),
        );
        if (savedObj?.customMetadata?.ingestsha256) {
          const savedBody = new Uint8Array(await savedObj.arrayBuffer());
          const savedDigest = await sha256Hex(savedBody);
          if (savedDigest === savedObj.customMetadata.ingestsha256) {
            const bodyText = new TextDecoder().decode(savedBody);
            const allRefs = new Map(
              rows.filter(row => row.kind === "media" && row.status === "confirmed" && row.reference)
                .map(row => [row.path, row.reference!]),
            );
            const candidateExpected = rewritePlaylist(bodyText, path => allRefs.get(path), candidateState.gatewayUrl);
            const directOk = boundary.intent.reference !== undefined ||
              await sha256Hex(new TextEncoder().encode(candidateExpected)) === boundary.intent.hash;
            if (directOk) {
              state = candidateState;
              prior = candidatePrior;
              body = savedBody;
              expected = candidateExpected;
              sequence = boundary.closing;
              digest = savedDigest;
              offset = bodyText.split(/\r?\n/).filter(line => /^segment-\d+\.m4s$/.test(line.trim())).length;
              reusedSavedClose = true;
            }
          }
        }
      }
    }
    if (!reusedSavedClose) {
      const snapshot = await recordingBoundary(broadcast, source);
      if (!snapshot) {
        if (scheduledExhausted()) return;
        // Every recovery turn comes back here. One line for each process is enough.
        if (!cannotClose.has(broadcast.id)) {
          cannotClose.add(broadcast.id);
          console.error(JSON.stringify({ level: "error", event: "live_replay_cannot_close", broadcastId: broadcast.id, source }));
        }
        return;
      }
      if (scheduledExhausted()) return;
      state = snapshot.state;
      prior = snapshot.prior;
      alreadyClosed = snapshot.alreadyClosed;
      rewritten = snapshot.rewritten;
      snapshotRows = snapshot.rows;
      offset = snapshot.offset;
      const close = (text: string, extra: string) =>
        // Only the appended pieces count: a close saved by an older release keeps its bytes.
        alreadyClosed ? text : coverPieces(text.trimEnd() + "\n" + extra + "#EXT-X-ENDLIST\n", extra);
      const laterRefs = new Map(snapshot.later.filter(row => row.reference).map(row => [row.path, row.reference!]));
      const gatewaySuffix = rewritePlaylist(snapshot.suffix, path => laterRefs.get(path), state.gatewayUrl);
      body = new TextEncoder().encode(close(snapshot.original, snapshot.suffix));
      expected = close(rewritten, gatewaySuffix);
      sequence = alreadyClosed ? prior.sequence : boundary.closing;
      digest = await sha256Hex(body);
    }
    if (scheduledExhausted()) return;
    const writer = writerFor(state!);
    const args = [broadcast.communityId, broadcast.id];
    let intent = boundary.intent;
    let verifiedAlreadyClosed = false;
    let verifiedSlot = false;
    let overlappedLatest: ReturnType<LiveFeedWriter["downloadPayload"]> | undefined;
    if (!intent) {
      const latest = await writer.downloadPayload();
      const latestPayload = latest.payload.toUint8Array();
      if (latest.feedIndex.toHex() !== prior!.feedIndex ||
          await sha256Hex(latestPayload) !== prior!.payloadSha256) return;
      if (scheduledExhausted()) return;
      const actual = scheduled ? await readPayloadPlaylist(latestPayload) : await downloadPlaylist(broadcast);
      if (!actual || new TextDecoder().decode(actual) !== rewritten) return;
      if (alreadyClosed) {
        intent = { index: prior!.feedIndex, hash: prior!.payloadSha256 };
        verifiedAlreadyClosed = !!scheduled && new TextDecoder().decode(actual) === expected!;
      } else {
        if (state!.finalSequence !== undefined || scheduledExhausted()) return;
        const next = latest.feedIndexNext ?? latest.feedIndex.next();
        await bucket.put(versionKey(broadcast.communityId, broadcast.id, { sequence: sequence!, path: prior!.path }), body!, {
          httpMetadata: { contentType: "application/vnd.apple.mpegurl" }, customMetadata: { ingestsha256: digest! },
        });
        const bytes = new TextEncoder().encode(expected!);
        const batch = await postageFor(broadcast);
        let payload = expected!, reference: string | undefined;
        if (expired() || scheduledExhausted()) return;
        if (bytes.byteLength > MAX_DIRECT_FEED_PLAYLIST_BYTES) {
          reference = referenceHex(await uploadFile(FEED_CALL_MS, batch, bytes, `playlist-${sequence!}.m3u8`,
            "application/vnd.apple.mpegurl"));
          payload = JSON.stringify({ schema: PLAYLIST_REFERENCE_SCHEMA, reference });
        }
        if (expired() || scheduledExhausted()) return;
        intent = { index: next.toHex(), hash: await sha256Hex(new TextEncoder().encode(payload)),
          ...(reference ? { reference } : {}), sentAtMs: Date.now() };
        // Only the winner can send. After a crash or lost reply, recovery reads
        // this exact index first. See resendClosing for when it may send again.
        const claim = await db.prepare(
          `UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.recovery.intent',json(?)),
             revision=revision+1, updated_at_ms=?
           WHERE community_id=? AND broadcast_id=? AND revision=? AND admission_state='ended'
           AND json_extract(broadcast_json,'$.recovery.intent') IS NULL`,
        ).bind(JSON.stringify(intent), Date.now(), ...args, revision).run();
        if (!claim.meta.changes || expired() || scheduledExhausted()) return;
        revision++;
        try {
          await writer.uploadPayload(batch, payload, { index: next });
        } catch {
          // Only verified readback below can turn an uncertain send into a replay.
        }
      }
    } else if ("paidOwner" in config && !stopped) {
      const current = await resendClosing(broadcast, revision, intent, expected!, state!, prior!);
      if (current === undefined) return;
      verifiedSlot = !!scheduled && !!current.matched;
      overlappedLatest = scheduled ? current.latest : undefined;
      revision = current.revision;
    }
    if (scheduledExhausted() || (!verifiedSlot && !(await payloadMatches(writer, intent.index, intent.hash)))) return;
    if (!verifiedAlreadyClosed) {
      if (scheduledExhausted()) return;
      let latest = overlappedLatest ? await overlappedLatest.catch(() => undefined) : undefined;
      let latestPayload = latest?.payload.toUint8Array();
      if (!latest || !latestPayload || latest.feedIndex.toHex() !== intent.index ||
          await sha256Hex(latestPayload) !== intent.hash) {
        if (scheduledExhausted()) return;
        latest = await writer.downloadPayload();
        latestPayload = latest.payload.toUint8Array();
        if (latest.feedIndex.toHex() !== intent.index || await sha256Hex(latestPayload) !== intent.hash) return;
      }
      if (scheduledExhausted()) return;
      const actual = scheduled ? await readPayloadPlaylist(latestPayload) : await downloadPlaylist(broadcast);
      if (!actual || new TextDecoder().decode(actual) !== expected!) return;
    }
    const now = Date.now();
    // Accepted pieces that the replay does not hold: one was never stored, and
    // those after it cannot follow a gap.
    const lost = snapshotRows.filter(row => row.kind === "media" &&
      Number(/^segment-(\d+)\.m4s$/.exec(row.path)?.[1]) > offset!).length;
    const journal = db.prepare(
      `INSERT INTO live_swarm_publication_events
       (community_id,broadcast_id,sequence,path,kind,status,byte_length,received_at_ms,confirmed_at_ms,attempts,
        ingest_sha256,feed_index,payload_sha256)
       SELECT ?,?,?,'live.m3u8','playlist','confirmed',?,?,?,1,?,?,?
       WHERE EXISTS (SELECT 1 FROM live_broadcasts WHERE community_id=? AND broadcast_id=? AND revision=?)`,
    ).bind(...args, sequence!, body!.byteLength, broadcast.endedAtMs!, now, digest!, intent.index, intent.hash, ...args, revision);
    const settled = await db.batch([
      ...(alreadyClosed ? [] : [journal]),
      db.prepare(
        `UPDATE live_swarm_publications SET final_sequence=?, final_feed_index=?, final_payload_sha256=?,
           final_confirmed_at_ms=?, next_sequence=MAX(next_sequence,?), final_error=NULL, updated_at_ms=?
         WHERE community_id=? AND broadcast_id=? AND final_sequence IS NULL
           AND EXISTS (SELECT 1 FROM live_broadcasts WHERE community_id=? AND broadcast_id=? AND revision=?)`,
      ).bind(sequence!, intent.index, intent.hash, now, sequence! + 1, now, ...args, ...args, revision),
      db.prepare(
        `UPDATE live_broadcasts SET broadcast_json=json_remove(broadcast_json,'$.replayPending','$.recovery'),
           revision=revision+1, updated_at_ms=? WHERE community_id=? AND broadcast_id=? AND revision=?
         AND EXISTS (SELECT 1 FROM live_swarm_publications WHERE community_id=? AND broadcast_id=?
           AND final_sequence=? AND final_feed_index=? AND final_payload_sha256=?)`,
      ).bind(now, ...args, revision, ...args, sequence!, intent.index, intent.hash),
    ]);
    if (lost && settled.at(-1)!.meta.changes) console.error(JSON.stringify({
      level: "error", event: "live_replay_ends_at_gap", broadcastId: broadcast.id, segments: offset!, lost,
    }));
  }

  // Recovery mutates ordering and can remove completed replays. Seek by the
  // last fetched key rather than offset, and count only eligible broadcasts.
  // A stopped close is eligible when its next read is due.
  async function* recoveryCandidates() {
    const selected = new Set<string>();
    let rejected: CommunityError | undefined;
    let cursor: [number, number, string, string] = [-1, 0, "", ""];
    const activeFilter = scheduled
      ? `(admission_state IN ('preparing','live') AND ${expiredCaptureSql.replaceAll("b.", "")})`
      : "admission_state IN ('preparing','live')";
    while (!closed && !scheduledExhausted() && selected.size < 25) {
      const now = Date.now();
      const page = await db.prepare(
        `SELECT broadcast_json,revision,admission_state,admission_state='ended' AS ended,
                updated_at_ms,community_id,broadcast_id FROM live_broadcasts
         WHERE (${activeFilter}
            OR (admission_state='ended' AND json_valid(broadcast_json) AND json_extract(broadcast_json,'$.replayPending')=1
              AND (NOT ${validDeadline} OR json_extract(broadcast_json,'$.recovery.intent.stoppedAtMs') IS NULL
                OR COALESCE(json_extract(broadcast_json,'$.recovery.intent.nextAtMs'),0)<=?)))
           AND ((admission_state='ended'),updated_at_ms,community_id,broadcast_id) > (?,?,?,?)
         ORDER BY ended,updated_at_ms,community_id,broadcast_id LIMIT 25`,
      ).bind(...(scheduled ? [now, now] : []), now, ...cursor).all<{
        broadcast_json: string; revision: number; admission_state: string; ended: number;
        updated_at_ms: number; community_id: string; broadcast_id: string;
      }>();
      for (const row of page.results) {
        if (closed || scheduledExhausted()) return;
        cursor = [row.ended, row.updated_at_ms, row.community_id, row.broadcast_id];
        const key = JSON.stringify([row.community_id, row.broadcast_id]);
        if (selected.has(key)) continue;
        let broadcast: Recoverable | null;
        try {
          broadcast = recoveredBroadcast(JSON.parse(row.broadcast_json));
        } catch (error) {
          if (error instanceof CommunityError && error.code === invalidDeadline) rejected ??= error;
          continue;
        }
        if (!broadcast || ("paidAdmission" in broadcast) !== ("paidOwner" in config)) continue;
        try {
          // Validate the row we selected, never a different broadcast named by stale JSON.
          if ("paidOwner" in config &&
              (broadcast.communityId !== row.community_id || broadcast.id !== row.broadcast_id)) invalidPaidWriter();
          await checkPublication(broadcast);
        } catch (error) {
          if (!(error instanceof CommunityError && error.code === "live_paid_writer_invalid")) throw error;
          rejected ??= error;
          continue;
        }
        selected.add(key);
        yield { broadcast, row };
        if (selected.size === 25) break;
      }
      if (page.results.length < 25) break;
    }
    // Preserve the caller's failure signal after other eligible work ran.
    if (rejected) throw rejected;
  }

  type RecoveryCandidate = { broadcast: Recoverable; row: { revision: number; admission_state: string } };
  async function recoverBroadcast({ broadcast, row }: RecoveryCandidate) {
    if (scheduled) {
      if (scheduledExhausted()) return;
      if (broadcast.replayPending) {
        await finishExpired(broadcast, Number(row.revision)).catch(() => undefined);
      } else if (broadcast.hostCapture && captureExpired(broadcast.hostCapture, Date.now())) {
        await ensurePublication(broadcast);
        await expireCapture(broadcast, Number(row.revision), row.admission_state === "live").catch(() => undefined);
      }
      // Move any still-pending replay behind older ones so no replay starves
      // behind a multi-round backlog, hanging storage, or closing backoff.
      await db.prepare(
        `UPDATE live_broadcasts SET updated_at_ms=MAX(updated_at_ms + 1, ?)
         WHERE community_id=? AND broadcast_id=? AND admission_state='ended'
           AND json_valid(broadcast_json) AND json_extract(broadcast_json,'$.replayPending')=1`,
      ).bind(Date.now(), broadcast.communityId, broadcast.id).run().catch(() => undefined);
      return;
    }
    if (broadcast.replayPending) {
      await finishExpired(broadcast, Number(row.revision)).catch(() => undefined);
      return;
    }
    const state = await ensurePublication(broadcast);
    if (broadcast.hostCapture && captureExpired(broadcast.hostCapture, Date.now())) {
      if (await expireCapture(broadcast, Number(row.revision), row.admission_state === "live").catch(() => true)) return;
    }
    const unfinished = await db.prepare(
      `SELECT MIN(received_at_ms) AS received_at_ms, COUNT(*) AS count FROM live_swarm_publication_events
       WHERE community_id=? AND broadcast_id=? AND status IN ('pending','uploading')`,
    ).bind(broadcast.communityId, broadcast.id).first<Record<string, unknown>>();
    const receivedAtMs = Number(unfinished?.received_at_ms ?? 0);
    if (!Number(unfinished?.count ?? 0)) {
      if (!closed) await reconcileAdmission(broadcast);
      return;
    }
    if (!state.leaseOwner && state.leaseExpiresAtMs === 0 && Date.now() - receivedAtMs < UNCLAIMED_RECOVERY_DELAY_MS) return;
    const runtime = runtimeFor(broadcast);
    queueAdmissionRecovery(broadcast, runtime);
    const args = [broadcast.communityId, broadcast.id];
    await reopenFeedIntent(broadcast, `EXISTS (SELECT 1 FROM live_swarm_publications p
      WHERE p.community_id=? AND p.broadcast_id=? AND p.final_sequence IS NULL)
      AND EXISTS (SELECT 1 FROM live_broadcasts b WHERE b.community_id=? AND b.broadcast_id=?
      AND b.admission_state IN ('preparing','live'))`, [...args, ...args]);
    const through = await db.prepare(
      `SELECT COALESCE(MAX(sequence),0) AS sequence FROM live_swarm_publication_events
       WHERE community_id=? AND broadcast_id=?`,
    ).bind(broadcast.communityId, broadcast.id).first<Record<string, unknown>>();
    const throughSequence = Number(through?.sequence ?? 0);
    const running = wake(broadcast, runtime, Number.isSafeInteger(throughSequence) ? throughSequence : 0);
    if (running) await running;
    if (!closed) await reconcileAdmission(broadcast);
    if (options?.releaseRecoveredLease && runtime.leaseOwner && !closed)
      await db.prepare(
        `UPDATE live_swarm_publications SET lease_owner=NULL, lease_expires_at_ms=0, updated_at_ms=?
         WHERE community_id=? AND broadcast_id=? AND lease_owner=?`,
      ).bind(Date.now(), broadcast.communityId, broadcast.id, runtime.leaseOwner).run();
  }
  async function recoverActiveBroadcasts() {
    if (closed) return;
    const table = await db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='live_broadcasts'`,
    ).first<Record<string, unknown>>();
    if (!table) return;
    await settleExpiredReplays();
    if (scheduled) {
      for await (const candidate of recoveryCandidates()) {
        if (closed || scheduledExhausted()) return;
        await recoverBroadcast(candidate);
      }
      return;
    }
    // A broadcast that outlasts its turn keeps running while the next ones
    // start. Wait for all of them before the caller can close this transport.
    const unfinished: Promise<void>[] = [];
    try {
      for await (const candidate of recoveryCandidates()) {
        if (closed) return;
        const work = recoverBroadcast(candidate);
        if (await settlesWithin(work, RECOVERY_TURN_MS)) continue;
        work.catch(() => undefined);
        unfinished.push(work);
      }
    } finally {
      await Promise.allSettled(unfinished);
    }
    await Promise.all(unfinished);
  }
  if (options?.recoverOnStart !== false)
    void (async () => {
      let retryDelayMs = 250;
      while (!closed) {
        try {
          await recoverActiveBroadcasts();
          return;
        } catch (error) {
          // Retrying cannot repair a stored binding or deadline. The scan has
          // already offered the other eligible recordings a recovery turn.
          if (error instanceof CommunityError &&
              (error.code === "live_paid_writer_invalid" || error.code === invalidDeadline)) return;
          await recoverySleep(retryDelayMs);
          retryDelayMs = Math.min(2_000, retryDelayMs * 2);
        }
      }
    })().catch(() => undefined);
  const transport: LiveMediaTransport = {
    mode: "swarm",
    playback: "direct-gateway",
    resume,
    async accept(raw) {
      await checkPublication(raw.broadcast);
      const input = await continueUpload(raw);
      const runtime = runtimeFor(input.broadcast);
      const state = await ensurePublication(input.broadcast);
      if (state.finalSequence !== undefined) throw new CommunityError("live_broadcast_ended", 409);
      // The version write can outlive End. Check both the replay seal and unpublished
      // cancellation inside each journal mutation. Older installs lack admission rows.
      const open = `EXISTS (SELECT 1 FROM live_swarm_publications p
        WHERE p.community_id=? AND p.broadcast_id=? AND p.final_sequence IS NULL
        ${input.captureId ? `AND EXISTS (SELECT 1 FROM live_broadcasts b
          WHERE b.community_id=p.community_id AND b.broadcast_id=p.broadcast_id
          AND b.admission_state IN ('preparing','live')
          AND json_extract(b.broadcast_json,'$.hostCapture.id')=?
          AND json_extract(b.broadcast_json,'$.hostCapture.lastAtMs')>?
          AND COALESCE(json_extract(b.broadcast_json,'$.hostCapture.failedAtMs'),?)>?)` :
          await hasAdmissionTable() ? `AND NOT EXISTS (SELECT 1 FROM live_broadcasts b
          WHERE b.community_id=p.community_id AND b.broadcast_id=p.broadcast_id
          AND b.admission_state IN ('ended','unpublished'))` : ""})`;
      const openArgs = () => {
        const now = Date.now();
        return [state.communityId, state.broadcastId, ...(input.captureId
          ? [input.captureId, now - LIVE_SILENCE_MS - LIVE_GRACE_MS, now, now - LIVE_GRACE_MS] : [])];
      };
      const requireOpen = async () => {
        if (!(await db.prepare(`SELECT 1 WHERE ${open}`).bind(...openArgs()).first()))
          throw new CommunityError("live_broadcast_ended", 409);
      };
      const ingestSha256 = await sha256Hex(input.bytes);
      const part = input.continuation;
      // Legacy fixed-batch encoders could send a speculative playlist or
      // an incomplete segment set. Paid writers always enforce the order.
      const contiguous = !!input.captureId && ("paidOwner" in config || input.orderedCapture === true);
      const segmentMatch = contiguous && /^segment-([1-9]\d{0,8})\.m4s$/.exec(raw.path);
      if (contiguous && ((!segmentMatch && raw.path.startsWith("segment-")) || /^init-r\d+\.m4s$/.test(raw.path)))
        throw new CommunityError("invalid_live_media", 400);
      const immutable = contiguous && (!!segmentMatch || raw.path === "init.m4s");
      const playlist = contiguous && raw.path === "live.m3u8";
      const ordered = immutable || playlist || (contiguous && raw.path === "master.m3u8");
      const pathArgs = [input.broadcast.communityId, input.broadcast.id, input.path, part?.firstSequence ?? 0];
      const latest = ordered || input.captureCompletedAtMs ? await db.prepare(
        `SELECT * FROM live_swarm_publication_events
         WHERE community_id=? AND broadcast_id=? AND path=? AND sequence>=? ORDER BY sequence DESC LIMIT 1`,
      ).bind(...pathArgs).first<Record<string, unknown>>() : null;
      const latestCapture = Number(latest?.capture_completed_at_ms ?? 0);
      if (immutable && latest && latest.ingest_sha256 !== ingestSha256)
        throw new CommunityError("live_media_conflict", 409);
      // Two revisions can complete in one millisecond. Only the content
      // digest proves an old request was committed before its ACK was lost.
      if (ordered && !immutable && latest && latest.ingest_sha256 !== ingestSha256 &&
          input.captureCompletedAtMs && input.captureCompletedAtMs <= latestCapture) {
        const seen = await db.prepare(
          `SELECT 1 FROM live_swarm_publication_events
           WHERE community_id=? AND broadcast_id=? AND path=? AND sequence>=? AND ingest_sha256=?`,
        ).bind(...pathArgs, ingestSha256).first();
        if (seen) return requireOpen();
        if (input.captureCompletedAtMs && latestCapture > input.captureCompletedAtMs)
          throw new CommunityError("live_media_order", 409);
      }
      if (!ordered && input.captureCompletedAtMs && latestCapture > input.captureCompletedAtMs)
        return requireOpen();
      const duplicate = async (existing: Record<string, unknown>) => {
        await requireOpen();
        if (playlist) await reopenFeedIntent(input.broadcast, open, openArgs()).catch(() => undefined);
        let prior = eventRow(existing);
        if (prior.kind === "media" && prior.status === "uploading") {
          await settleAbandonedMediaUploads(input.broadcast);
          prior = (await event(input.broadcast, prior.sequence)) ?? prior;
        }
        if (prior.status === "failed") {
          const reset = await db.prepare(
            `UPDATE live_swarm_publication_events SET status='pending', attempts=0, error=NULL
             WHERE community_id=? AND broadcast_id=? AND sequence=? AND status='failed' AND ${open}`,
          ).bind(prior.communityId, prior.broadcastId, prior.sequence, ...openArgs()).run();
          if (!reset.meta.changes) await requireOpen();
        }
        wake(input.broadcast, runtime);
      };
      if (ordered && latest && latest.ingest_sha256 === ingestSha256) return duplicate(latest);
      if (segmentMatch) await awaitMediaTurn(input, Number(segmentMatch[1]), requireOpen);
      const closingCount = playlist ? await checkCapturePlaylist(input, latest ? eventRow(latest) : null) : undefined;
      let preceding = immutable ? await latestPlaylist(input.broadcast) : undefined;
      if (preceding) await openPlaylist(preceding);
      // Reserve the version key in one statement. Concurrent PUTs can
      // advance the counter between any two calls to D1. The later INSERT
      // checks the capture again after the object write.
      const allocated = await db.prepare(
        `UPDATE live_swarm_publications SET next_sequence=next_sequence+1, updated_at_ms=?
         WHERE community_id=? AND broadcast_id=? AND feed_owner=? AND feed_topic=? AND gateway_url=?
           AND ${open}
         RETURNING next_sequence-1 AS sequence`,
      ).bind(Date.now(), state.communityId, state.broadcastId, state.feedOwner, state.feedTopic,
        state.gatewayUrl, ...openArgs()).first<{ sequence: number }>();
      if (!allocated) {
        await requireOpen();
        throw new Error("swarm_transport_configuration_changed");
      }
      const { sequence } = allocated;
      // Another writer may win while the version is being stored. Fence the
      // exact previous revision in the same statement as the existing seal,
      // capture and grace predicates. Lost races can ACK only identical bytes.
      let unchanged = ordered ? ` AND COALESCE((SELECT MAX(e.sequence) FROM live_swarm_publication_events e
        WHERE e.community_id=? AND e.broadcast_id=? AND e.path=? AND e.sequence>=?),0)=?` : "";
      const priorArgs = ordered ? [...pathArgs, Number(latest?.sequence ?? 0)] : [];
      // ENDLIST and new media fence one another. If the other side wins
      // during the object write, the stale version cannot enter the feed.
      if (immutable) {
        unchanged += ` AND COALESCE((SELECT MAX(sequence) FROM live_swarm_publication_events
          WHERE community_id=? AND broadcast_id=? AND kind='playlist'),0)=?`;
        priorArgs.push(state.communityId, state.broadcastId, preceding?.sequence ?? 0);
      } else if (closingCount !== undefined) {
        unchanged += ` AND (SELECT COUNT(*) FROM live_swarm_publication_events
          WHERE community_id=? AND broadcast_id=? AND kind='media' AND status!='skipped')=?`;
        priorArgs.push(state.communityId, state.broadcastId, closingCount);
      }
      const row: EventRow = {
        communityId: input.broadcast.communityId,
        broadcastId: input.broadcast.id,
        sequence,
        path: input.path,
        kind: kindOf(input.path),
        status: "pending",
        byteLength: input.bytes.byteLength,
        receivedAtMs: Date.now(),
        attempts: 0,
      };
      await bucket.put(versionKey(input.broadcast.communityId, input.broadcast.id, row), input.bytes, {
        httpMetadata: { contentType: input.contentType },
        customMetadata: {
          ingestsha256: ingestSha256,
          ...(segmentMatch ? { orderedsegment: "1" } : {}),
          ...(input.segmentTiming ? { segmenttiming: input.segmentTiming } : {}),
          ...(input.captureCompletedAtMs ? { capturecompletedatms: String(input.captureCompletedAtMs) } : {}),
        },
      });
      const insert = () => db.prepare(
        `INSERT OR IGNORE INTO live_swarm_publication_events
         (community_id,broadcast_id,sequence,path,kind,status,byte_length,received_at_ms,attempts,ingest_sha256,capture_completed_at_ms)
         SELECT ?,?,?,?,?,?,?,?,0,?,? WHERE ${open}${unchanged}`,
      ).bind(
        row.communityId, row.broadcastId, row.sequence, row.path, row.kind, row.status,
        row.byteLength, row.receivedAtMs, ingestSha256, input.captureCompletedAtMs ?? null, ...openArgs(), ...priorArgs,
      ).run();
      while (!(await insert()).meta.changes) {
        await requireOpen();
        const existing = await db.prepare(
          `SELECT * FROM live_swarm_publication_events
           WHERE community_id=? AND broadcast_id=? AND path=? AND sequence>=? AND ingest_sha256=?
           ORDER BY sequence DESC LIMIT 1`,
        ).bind(...pathArgs, ingestSha256).first<Record<string, unknown>>();
        if (existing) return duplicate(existing);
        if (immutable) {
          const current = await latestPlaylist(input.broadcast);
          if (current && current.sequence > (preceding?.sequence ?? 0)) {
            // An earlier, non-closing snapshot can arrive during the file
            // write. Retry only the conditional insert using the same bytes.
            await openPlaylist(current);
            preceding = current;
            priorArgs[priorArgs.length - 1] = current.sequence;
            continue;
          }
        }
        if (ordered) throw new CommunityError("live_media_conflict", 409);
        wake(input.broadcast, runtime);
        return;
      }
      if (row.kind === "playlist") await reopenFeedIntent(input.broadcast, open, openArgs()).catch(() => undefined);
      if (input.captureCompletedAtMs) runtime.captureCompletedAtMs.set(sequence, input.captureCompletedAtMs);
      runtime.ingestSha256.set(sequence, ingestSha256);
      wake(input.broadcast, runtime);
    },
    async readPlaylist(broadcast, withinMs = PLAYLIST_READ_BUDGET_MS, relative = false) {
      const budgetMs = Math.min(withinMs, PLAYLIST_READ_BUDGET_MS);
      const deadline = performance.now() + budgetMs;
      const controller = new AbortController();
      const viewer = { deadline, signal: controller.signal };
      let timer!: ReturnType<typeof setTimeout>;
      const expired = new Promise<null>(resolve => {
        timer = setTimeout(() => resolve(null), budgetMs);
      });
      let onSlowFeed!: () => void;
      const slow = new Promise<void>(resolve => { onSlowFeed = resolve; });
      const first = downloadPlaylist(broadcast, { ...viewer, onSlowFeed });
      async function retry() {
        // A slow feed and a failed attempt share the same single retry. For a live broadcast it
        // searches the feed, in case the confirmed slot cannot be read.
        if (await Promise.race([first, slow])) return null;
        if (performance.now() + PLAYLIST_RETRY_DELAY_MS >= deadline) return null;
        await sleep(PLAYLIST_RETRY_DELAY_MS);
        if (viewer.signal.aborted) return null;
        return downloadPlaylist(broadcast, { ...viewer, search: true });
      }
      try {
        const second = retry();
        // A failed read must not outrun a still-pending verified result.
        const verified = Promise.race([
          first.then(result => result ?? second),
          second.then(result => result ?? first),
        ]);
        const bytes = await Promise.race([
          relative ? verified.then(async playlist => playlist &&
            relativeLivePlaylist(playlist, config.gatewayUrl.replace(/\/+$/, ""), await events(broadcast))) : verified,
          expired,
        ]);
        if (!bytes || performance.now() >= deadline) throw new CommunityError("live_playlist_unavailable", 503);
        return bytes;
      } finally {
        clearTimeout(timer);
        controller.abort();
      }
    },
    async readMedia(broadcast, path, share) {
      checkSite(broadcast);
      const rows = await events(broadcast);
      const row = [...rows].reverse().find((event) => event.kind === "media" && event.path === path && event.reference);
      const reference = row?.reference;
      if (!reference) return null;
      const read = async () => {
        try {
          const response = await readObject(reference, AbortSignal.timeout(VIEWER_READ_TIMEOUT_MS));
          if (response.status === 200 && !response.redirected) return new Uint8Array(await response.arrayBuffer());
        } catch {
          // A transport or body timeout does not invalidate a published reference.
        }
        throw new CommunityError("live_media_unavailable", 503);
      };
      return share ? share(reference, read) : read();
    },
    async status(broadcast) {
      await checkPublication(broadcast);
      const state = await ensurePublication(broadcast);
      return summarize(await events(broadcast), state);
    },
    async admissionReady(broadcast) {
      await checkPublication(broadcast);
      return playlistAdmissionReady(broadcast);
    },
    async journal(broadcast) {
      await checkPublication(broadcast);
      const runtime = runtimeFor(broadcast);
      const state = await ensurePublication(broadcast);
      const rows = await events(broadcast);
      const storedMetadata = async (row: EventRow) => {
        const memoryCapture = runtime.captureCompletedAtMs.get(row.sequence), memoryDigest = runtime.ingestSha256.get(row.sequence);
        if (memoryCapture && memoryDigest) return { captureCompletedAtMs: memoryCapture, ingestSha256: memoryDigest };
        const object = await bucket.head(versionKey(row.communityId, row.broadcastId, row)).catch(() => null);
        const entries = Object.entries(object?.customMetadata ?? {}).map(([key, value]) => [key.toLowerCase(), value]);
        const meta = Object.fromEntries(entries) as Record<string, string>;
        const capture = Number(meta.capturecompletedatms);
        return {
          captureCompletedAtMs: memoryCapture ?? (Number.isSafeInteger(capture) && capture > 0 ? capture : undefined),
          ingestSha256: memoryDigest ?? (meta.ingestsha256 || undefined),
        };
      };
      return {
        mode: "swarm" as const,
        playback: "direct-gateway" as const,
        gatewayUrl: state.gatewayUrl,
        feedOwner: state.feedOwner,
        feedTopic: state.feedTopic,
        events: await Promise.all(rows.map(async (row) => ({
          sequence: row.sequence,
          path: row.path,
          kind: row.kind,
          status: row.status,
          byteLength: row.byteLength,
          ...await storedMetadata(row),
          receivedAtMs: row.receivedAtMs,
          serviceReceivedAtMs: row.receivedAtMs,
          ...(row.confirmedAtMs ? { confirmedAtMs: row.confirmedAtMs, nodeAcknowledgedAtMs: row.confirmedAtMs } : {}),
          attempts: row.attempts,
          ...(row.reference ? { reference: row.reference } : {}),
          ...(row.feedIndex ? { feedIndex: row.feedIndex } : {}),
          ...(row.payloadSha256 ? { payloadSha256: row.payloadSha256 } : {}),
          ...(row.error ? { error: row.error } : {}),
          ...(row.kind === "playlist" ? { playlist: await playlistReceipt(row, runtime) } : {}),
        }))),
      };
    },
    async drain(broadcast) {
      const runtime = runtimeFor(broadcast);
      await pump(broadcast, runtime);
      await waitForRuntime(runtime);
    },
    async finalize(broadcast, captureId) {
      await checkPublication(broadcast);
      const fence = captureId ? `AND EXISTS (SELECT 1 FROM live_broadcasts
        WHERE community_id=? AND broadcast_id=? AND json_extract(broadcast_json,'$.hostCapture.id')=?)` : "";
      const args = captureId ? [broadcast.communityId, broadcast.id, captureId] : [];
      const runtime = runtimeFor(broadcast);
      const startedAt = Date.now();
      let deadline = startedAt + FINALIZE_TIMEOUT_MS;
      // A slow last file can be followed by the playlist object and the
      // feed update. Allow at most three windows, only while the journal
      // confirms new work. Heartbeats and retries do not extend End.
      const absoluteDeadline = startedAt + 3 * FINALIZE_TIMEOUT_MS;
      const unsealed = `EXISTS (SELECT 1 FROM live_swarm_publications p WHERE p.community_id=? AND p.broadcast_id=? AND p.final_sequence IS NULL
        ${await hasAdmissionTable() ? `AND NOT EXISTS (SELECT 1 FROM live_broadcasts b
          WHERE b.community_id=p.community_id AND b.broadcast_id=p.broadcast_id
          AND b.admission_state IN ('ended','unpublished'))` : ""})`;
      // Every End gives failed media a fresh set of attempts, without a delay.
      await settleAbandonedMediaUploads(broadcast);
      await db.prepare(
        `UPDATE live_swarm_publication_events SET status='pending', attempts=0, error=NULL
         WHERE community_id=? AND broadcast_id=? AND kind='media' AND status='failed' ${fence} AND ${unsealed}`,
      ).bind(broadcast.communityId, broadcast.id, ...args, broadcast.communityId, broadcast.id).run();
      let retried = false;
      for (;;) {
        // End runs in the foreground. Keep its remaining window available
        // for lease takeover, reserving the last write's settlement time
        // within the overall bound. Background request budgets are unchanged.
        const workerDeadline = options?.waitUntil && "paidOwner" in config
          ? Math.min(deadline + MIN_TURN_MS, absoluteDeadline) : undefined;
        await pump(broadcast, runtime, undefined, workerDeadline);
        await waitForRuntime(runtime);
        const final = await latestPlaylist(broadcast);
        if (!final) throw new CommunityError("live_final_playlist_unconfirmed", 503);
        const state = await publication(broadcast);
        if (final.status === "confirmed") {
          // The confirmation counts as progress, so the reads after it get a full window too.
          deadline = Math.min(absoluteDeadline, Math.max(deadline, (final.confirmedAtMs ?? 0) + FINALIZE_TIMEOUT_MS));
          const actualPlaylist = Date.now() < absoluteDeadline
            ? await slotPlaylist(state, final, absoluteDeadline) : undefined;
          if (!actualPlaylist && Date.now() < deadline) {
            // Repeat only the reads. The next pass starts from the newest playlist in the journal.
            await sleep(500);
            continue;
          }
          if (!actualPlaylist || actualPlaylist === "conflict")
            throw new CommunityError("live_final_playlist_unconfirmed", 503);
          const settled = await events(broadcast);
          const expectedPlaylist = await rewrittenVersion(broadcast, final, settled, state, true, undefined, !!captureId);
          if ((await sha256Hex(actualPlaylist)) !== (await sha256Hex(expectedPlaylist)))
            throw new CommunityError("live_final_playlist_unconfirmed", 503);
          // Verification used external reads. Seal only the same, settled playlist.
          const sealed = await db.prepare(
            `UPDATE live_swarm_publications SET final_sequence=?, final_feed_index=?, final_payload_sha256=?, final_confirmed_at_ms=?, final_error=NULL, updated_at_ms=?
             WHERE community_id=? AND broadcast_id=? AND final_sequence IS NULL
             AND NOT EXISTS (SELECT 1 FROM live_swarm_publication_events
               WHERE community_id=? AND broadcast_id=?
               AND ((kind='playlist' AND sequence>?) OR status IN ('pending','uploading')))
             AND (SELECT COUNT(*) FROM live_swarm_publication_events WHERE community_id=? AND broadcast_id=?)=? ${fence}`,
          ).bind(final.sequence, final.feedIndex ?? null, final.payloadSha256 ?? null, Date.now(), Date.now(),
            broadcast.communityId, broadcast.id, broadcast.communityId, broadcast.id, final.sequence,
            broadcast.communityId, broadcast.id, settled.length, ...args).run();
          if (!sealed.meta.changes) {
            const winner = await publication(broadcast);
            if (winner.finalSequence !== final.sequence || winner.finalFeedIndex !== final.feedIndex ||
                winner.finalPayloadSha256 !== final.payloadSha256)
              throw new CommunityError("live_final_playlist_unconfirmed", 503);
          }
          return;
        }
        // The final playlist cannot be written while an earlier failed write holds the feed.
        const progress = await events(broadcast);
        if ("paidOwner" in config) {
          for (const row of progress) {
            if (row.status !== "confirmed" || row.kind === "master" || row.sequence > final.sequence ||
                !row.confirmedAtMs || row.confirmedAtMs > deadline) continue;
            deadline = Math.min(absoluteDeadline, Math.max(deadline, row.confirmedAtMs + FINALIZE_TIMEOUT_MS));
          }
        }
        const intent = unresolvedFeedIntent(progress);
        // An unanswered feed write can be sent again only after its quiet
        // period. Leave this End enough time to do that and finish.
        const sentAt = intent && handedOffAt(intent);
        if (sentAt)
          deadline = Math.min(absoluteDeadline, Math.max(deadline, sentAt + SOC_QUIET_MS + FINALIZE_TIMEOUT_MS));
        const blocked = final.status === "failed" ? final : intent;
        if (blocked?.status === "failed") {
          if (!retried) {
            retried = true;
            await db.prepare(
              `UPDATE live_swarm_publication_events SET status='pending', attempts=0, error=NULL
               WHERE community_id=? AND broadcast_id=? AND sequence=? AND status='failed' ${fence}
               AND ${unsealed}`,
            ).bind(broadcast.communityId, broadcast.id, blocked.sequence, ...args, broadcast.communityId, broadcast.id).run();
          } else {
            await db.prepare(
              `UPDATE live_swarm_publications SET final_error=?, updated_at_ms=?
               WHERE community_id=? AND broadcast_id=? AND final_sequence IS NULL ${fence}`,
            ).bind(blocked.error ?? "failed", Date.now(), broadcast.communityId, broadcast.id, ...args).run();
            throw new CommunityError("live_final_playlist_unconfirmed", 503);
          }
        }
        if (Date.now() >= deadline) throw new CommunityError("live_final_playlist_unconfirmed", 503);
        await sleep(250);
      }
    },
    recover: recoverActiveBroadcasts,
    close() {
      paidWriters.delete(transport);
      closed = true;
      closeController.abort(new Error(LEASE_LOST));
      for (const runtime of runtimes.values()) runtime.wakeResolve();
    },
  };
  if ("paidOwner" in config) paidWriters.set(transport, { db: rawDb, bucket: rawBucket, config });
  return transport;
}

type SwarmEnvironment = LiveConfigEnvironment & {
  DB: D1Database;
  MEDIA: R2Bucket;
  /** Worker ExecutionContext.waitUntil hook for request-scoped background Swarm publication. */
  LIVE_WAIT_UNTIL?: (promise: Promise<unknown>) => void;
};
const transports = new WeakMap<D1Database, { key: string; transport: LiveMediaTransport }>();
/** Select the configured Swarm transport once per service isolate. Missing
 * settings intentionally preserve the local service-object regression mode. */
export function configuredSwarmLiveTransport(env: SwarmEnvironment) {
  const config = swarmConfiguration(env);
  if (!config) return null;
  if (env.LIVE_WAIT_UNTIL) {
    return createSwarmLiveTransport(env.DB, env.MEDIA, config, {
      recoverOnStart: false,
      waitUntil: env.LIVE_WAIT_UNTIL,
    });
  }
  const key = JSON.stringify(config);
  const existing = transports.get(env.DB);
  if (existing?.key === key) return existing.transport;
  existing?.transport.close();
  const transport = createSwarmLiveTransport(env.DB, env.MEDIA, config);
  const close = transport.close.bind(transport);
  transport.close = () => {
    if (transports.get(env.DB)?.transport === transport) transports.delete(env.DB);
    close();
  };
  transports.set(env.DB, { key, transport });
  return transport;
}
