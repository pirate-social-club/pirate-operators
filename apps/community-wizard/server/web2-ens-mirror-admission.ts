import { phoneAddressFrom } from "../../../deploy/linux/phone-address.ts";
import type { Hex } from "viem";
import { normalize } from "viem/ens";
import {
  bytes32,
  CommunityError,
  exact,
  insist,
  object,
  text,
} from "../../../packages/community/common.ts";
import { httpsOrigin, ipfsUri } from "../../../packages/community/manifest-core.ts";
import {
  parseCanonicalIpns,
  validateKeyLabel,
  validateRpcUrl,
} from "./ens-contenthash.ts";

/** Provider contract implemented by apps/community-wizard/server/ens-listener.ts.
 * ipns is always a canonical bare k51... CIDv1 libp2p-key (never ipns://...).
 * Outages throw sanitized errors rather than returning "missing". */
export interface EnsListenerProvider {
  publishEnsListener(input: {
    token: string;
    car: Uint8Array;
    carSha256: string;
    rootCid: string;
    keyLabel: string;
    expectedIpns?: string;
    allowCreate: boolean;
    allowLostPublishRecovery?: boolean;
    onKeyCreated?: (ipns: string) => Promise<void> | void;
    fetcher?: typeof fetch;
  }): Promise<{ ipns: string; rootCid: string }>;
  republishEnsListener?(input: {
    token: string;
    rootCid: string;
    keyLabel: string;
    expectedIpns: string;
    fetcher?: typeof fetch;
  }): Promise<{ ipns: string; rootCid: string }>;
  checkEnsContent(input: {
    ens: string;
    ipns: string;
    rpcUrl: string;
    fetcher?: typeof fetch;
  }): Promise<"found" | "missing" | "elsewhere">;
}

export interface CheckedListenerReceipt {
  schema: "pirate.listener-offline-check/1";
  canonicalOrigin: string;
  expectedCommunityId: Hex;
  sourceCommit: string;
  rootCid: string;
  carSha256: string;
  releaseManifestSha256: string;
}

export interface Web2EnsMirrorConfig {
  rpcUrl: string;
  keyLabel: string;
  expectedIpns?: string;
  allowCreate: boolean;
  /** The name that host setup fixed. Without it the owner enters one. */
  ens?: string;
}

export type MirrorAdmissionState = "admitted" | "pending" | "unavailable";
export type EnsCheckOutcome = "found" | "missing" | "elsewhere" | "unavailable";
export type EnsPublishOutageCode =
  | "ens_mirror_ipns_key_missing"
  | "ens_mirror_ipns_key_custody_conflict"
  | "ens_mirror_ipns_quota_exceeded"
  | "ens_mirror_storage_auth_failed"
  | "ens_mirror_publish_unavailable";

export interface MirrorAdmissionResult {
  state: MirrorAdmissionState;
  activeMirrors?: readonly string[];
  nextMirrors?: readonly string[];
}

export interface MirrorAdmissionVerifier {
  checkAdmission(input: {
    origin: string;
    communityId: Hex;
    rootCid: string;
  }): Promise<MirrorAdmissionResult>;
}

export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
export const COMMIT_HEX_RE = /^[0-9a-f]{40}$/;
const MAX_CLIENT_CONFIG_BYTES = 65_536;
const CLIENT_CONFIG_TIMEOUT_MS = 10_000;
export const MAX_MIRRORS = 16;

export function canonicalBareCid(
  value: unknown,
  code = "ens_mirror_cid_invalid",
): string {
  insist(
    typeof value === "string" && value.length > 0 && !value.startsWith("ipfs://"),
    code,
    400,
  );
  try {
    const bare = ipfsUri("ipfs://" + value).slice(7);
    insist(bare === value, code, 400);
    return bare;
  } catch {
    throw new CommunityError(code, 400);
  }
}

export function canonicalBareIpnsKey(
  value: unknown,
  code = "ens_mirror_ipns_invalid",
): string {
  insist(typeof value === "string", code, 400);
  try {
    return parseCanonicalIpns(value).ipns;
  } catch {
    throw new CommunityError(code, 400);
  }
}

export function canonicalEnsName(value: unknown): string {
  insist(typeof value === "string", "ens_mirror_name_invalid", 400);
  const raw = value.trim();
  insist(
    raw.length > 0 &&
      raw.length <= 63 &&
      !/[\s/:?#\\@\x00-\x1f]/.test(raw),
    "ens_mirror_name_invalid",
    400,
  );
  try {
    const normalized = normalize(raw);
    insist(
      normalized.endsWith(".eth") &&
        normalized.length > 4 &&
        normalized.length <= 63 &&
        !normalized.startsWith(".") &&
        !normalized.includes(".."),
      "ens_mirror_name_invalid",
      400,
    );
    return normalized;
  } catch {
    throw new CommunityError("ens_mirror_name_invalid", 400);
  }
}

/** The host approves these public inputs together, before running a packer.
 * A gateway is optional and must be named explicitly, never inferred. */
export function parseMemberInstall(value: unknown) {
  const row = object(value);
  exact(row, ["schema", "installationId", "canonicalOrigin", "expectedCommunityId", "ens", "phone",
    "generation", "sourceCommit", "version", "inventorySha256", "packerSha256"]);
  const code = "ens_member_install_invalid";
  const { sourceCommit, version, inventorySha256, packerSha256 } = row;
  const phone = phoneAddressFrom(row.phone);
  const ens = canonicalEnsName(row.ens);
  const canonicalOrigin = httpsOrigin(row.canonicalOrigin);
  const installationId = text(row.installationId, 256);
  const expectedCommunityId = bytes32(row.expectedCommunityId);
  insist(row.schema === "pirate.member-install/1" && installationId && row.generation === 2 &&
    phone.revision >= 2 && row.ens === ens &&
    phone.origins.every(page => page !== canonicalOrigin &&
      (page === "https://" + ens || page === "https://" + ens + ".limo")) &&
    typeof sourceCommit === "string" && COMMIT_HEX_RE.test(sourceCommit) &&
    typeof version === "string" && version.endsWith("+" + sourceCommit.slice(0, 8)) &&
    typeof inventorySha256 === "string" && SHA256_HEX_RE.test(inventorySha256) &&
    typeof packerSha256 === "string" && SHA256_HEX_RE.test(packerSha256), code);
  return { schema: "pirate.member-install/1" as const, installationId, canonicalOrigin, expectedCommunityId,
    ens, phone, generation: 2 as const, sourceCommit, version, inventorySha256, packerSha256 };
}

export type CheckedMemberReceipt = Omit<CheckedListenerReceipt, "schema"> & {
  schema: "pirate.member-offline-check/1";
  member: ReturnType<typeof parseMemberInstall>;
};

/** The installation that a member page names. A listener page names none. */
export const receiptMember = (receipt: CheckedListenerReceipt | CheckedMemberReceipt) =>
  receipt.schema === "pirate.member-offline-check/1" ? receipt.member : undefined;

const receiptFields = ["schema", "canonicalOrigin", "expectedCommunityId", "sourceCommit",
  "rootCid", "carSha256", "releaseManifestSha256"];

export function parseCheckedListenerReceipt(value: unknown): CheckedListenerReceipt {
  const row = object(value);
  exact(row, receiptFields);
  insist(row.schema === "pirate.listener-offline-check/1", "ens_mirror_receipt_invalid", 400);
  return { schema: row.schema, ...checkedFields(row) };
}

export function parseCheckedPageReceipt(value: unknown): CheckedListenerReceipt | CheckedMemberReceipt {
  const row = object(value);
  if (row.schema !== "pirate.member-offline-check/1") return parseCheckedListenerReceipt(row);
  exact(row, [...receiptFields, "member"]);
  const member = parseMemberInstall(row.member);
  const fields = checkedFields(row);
  insist(member.canonicalOrigin === fields.canonicalOrigin && member.expectedCommunityId === fields.expectedCommunityId &&
    member.sourceCommit === fields.sourceCommit, "ens_mirror_receipt_invalid", 400);
  return { schema: row.schema, member, ...fields };
}

function checkedFields(row: Record<string, unknown>) {
  const canonicalOrigin = httpsOrigin(row.canonicalOrigin);
  const expectedCommunityId = bytes32(row.expectedCommunityId);
  insist(
    typeof row.sourceCommit === "string" && COMMIT_HEX_RE.test(row.sourceCommit),
    "ens_mirror_receipt_invalid",
    400,
  );
  const rootCid = canonicalBareCid(row.rootCid, "ens_mirror_receipt_invalid");
  insist(
    typeof row.carSha256 === "string" && SHA256_HEX_RE.test(row.carSha256),
    "ens_mirror_receipt_invalid",
    400,
  );
  insist(
    typeof row.releaseManifestSha256 === "string" &&
      SHA256_HEX_RE.test(row.releaseManifestSha256),
    "ens_mirror_receipt_invalid",
    400,
  );
  return {
    canonicalOrigin,
    expectedCommunityId,
    sourceCommit: row.sourceCommit,
    rootCid,
    carSha256: row.carSha256,
    releaseManifestSha256: row.releaseManifestSha256,
  };
}

export function validateEnsMirrorConfig(value: unknown): Web2EnsMirrorConfig {
  const row = object(value);
  exact(row, [
    "rpcUrl",
    "keyLabel",
    ...(Object.hasOwn(row, "expectedIpns") && row.expectedIpns !== undefined
      ? ["expectedIpns"]
      : []),
    "allowCreate",
    ...(Object.hasOwn(row, "ens") && row.ens !== undefined ? ["ens"] : []),
  ]);
  let rpcUrl: string;
  try {
    const rawRpcUrl = text(row.rpcUrl, 512);
    rpcUrl = validateRpcUrl(rawRpcUrl);
    const url = new URL(rpcUrl);
    insist(!url.username && !url.password, "ens_mirror_config_invalid", 400);
  } catch {
    throw new CommunityError("ens_mirror_config_invalid", 400);
  }
  let keyLabel: string;
  try {
    keyLabel = validateKeyLabel(text(row.keyLabel, 128));
  } catch {
    throw new CommunityError("ens_mirror_config_invalid", 400);
  }
  insist(typeof row.allowCreate === "boolean", "ens_mirror_config_invalid", 400);
  const expectedIpns =
    row.expectedIpns === undefined
      ? undefined
      : canonicalBareIpnsKey(row.expectedIpns, "ens_mirror_config_invalid");
  insist(
    row.allowCreate || expectedIpns !== undefined,
    "ens_mirror_config_invalid",
    400,
  );
  const ens = row.ens === undefined ? undefined : canonicalEnsName(row.ens);
  // The signed text is the name itself, never another spelling of it.
  insist(ens === row.ens, "ens_mirror_config_invalid", 400);
  return {
    rpcUrl,
    keyLabel,
    ...(expectedIpns !== undefined ? { expectedIpns } : {}),
    allowCreate: row.allowCreate,
    ...(ens !== undefined ? { ens } : {}),
  };
}

/** Merge every preserved mirror CID (from configured release binding and/or
 * active runtime readback) with the new checked immutable rootCid, preserving
 * order without dropping any active or configured mirror. */
export function mergePreservedMirrors(
  sources: ReadonlyArray<readonly string[]>,
  rootCid: string,
): string[] {
  const canonicalRoot = canonicalBareCid(rootCid, "ens_mirror_cid_invalid");
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const list of sources) {
    for (const entry of list) {
      const cid = canonicalBareCid(entry, "invalid_community_mirrors");
      if (!seen.has(cid)) {
        insist(merged.length < MAX_MIRRORS, "invalid_community_mirrors", 400);
        seen.add(cid);
        merged.push(cid);
      }
    }
  }
  if (!seen.has(canonicalRoot)) {
    insist(merged.length < MAX_MIRRORS, "invalid_community_mirrors", 400);
    merged.push(canonicalRoot);
  }
  return merged;
}

/** Classify provider publish failures into sanitized actionable categories
 * without leaking tokens, URLs, or upstream error details. */
export function classifyEnsPublishOutage(error: unknown): EnsPublishOutageCode {
  const candidate =
    error !== null && typeof error === "object"
      ? (error as { code?: unknown; status?: unknown; message?: unknown })
      : null;
  const code = typeof candidate?.code === "string" ? candidate.code.toLowerCase() : "";
  const status = typeof candidate?.status === "number" ? candidate.status : 0;
  const message =
    typeof candidate?.message === "string" ? candidate.message.toLowerCase() : "";

  if (
    message === "ens_key_mismatch" ||
    message === "ens_key_ambiguous" ||
    message === "ens_key_occupied" ||
    message === "ens_key_label_occupied" ||
    message === "ens_key_create_mismatch" ||
    code.includes("key_mismatch") ||
    code.includes("key_ambiguous") ||
    code.includes("key_occupied") ||
    code.includes("key_label_occupied")
  ) {
    return "ens_mirror_ipns_key_custody_conflict";
  }
  if (
    message === "ens_key_missing" ||
    message === "ens_key_create_not_allowed" ||
    code.includes("key_missing") ||
    code.includes("key_not_found") ||
    /ipns key.*(missing|not found)|missing.*ipns key|key_not_found|allowcreate/.test(
      message,
    )
  ) {
    return "ens_mirror_ipns_key_missing";
  }
  if (message === "ens_ipns_quota_exceeded") {
    return "ens_mirror_ipns_quota_exceeded";
  }
  if (
    message === "ens_filebase_auth_failed" ||
    status === 401 ||
    status === 403 ||
    code.includes("auth") ||
    code.includes("unauthorized") ||
    code.includes("forbidden") ||
    code.includes("declined") ||
    /\b(401|403|unauthorized|forbidden|invalid token|auth failed)\b/.test(message)
  ) {
    return "ens_mirror_storage_auth_failed";
  }
  return "ens_mirror_publish_unavailable";
}

async function readBoundedUtf8(
  response: Response,
  maxBytes: number,
): Promise<string | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(combined);
}

/** Read-only mirror admission check via the exact verified Web2 origin's
 * /.well-known/pirate-client.json endpoint (no redirects, bounded time and
 * body size), requiring communityId, canonicalOrigin, and mirrors containing
 * rootCid before treating the mirror as active. When pending, merges both
 * configured release-binding mirrors and active runtime mirrors so neither
 * set is ever dropped. */
export function createOriginMirrorAdmissionVerifier(input: {
  transport: (request: Request) => Promise<Response>;
  readConfiguredMirrors?: () => Promise<readonly string[]>;
  timeoutMs?: number;
}): MirrorAdmissionVerifier {
  const timeoutMs = input.timeoutMs ?? CLIENT_CONFIG_TIMEOUT_MS;
  return {
    async checkAdmission({ origin, communityId, rootCid }) {
      const expectedOrigin = httpsOrigin(origin);
      const expectedCommunityId = bytes32(communityId);
      const expectedRootCid = canonicalBareCid(rootCid);
      let configuredMirrors: readonly string[] = [];
      if (input.readConfiguredMirrors) {
        try {
          configuredMirrors = await input.readConfiguredMirrors();
        } catch {
          return { state: "unavailable" };
        }
      }
      try {
        const request = new Request(
          `${expectedOrigin}/.well-known/pirate-client.json`,
          {
            method: "GET",
            redirect: "manual",
            cache: "no-store",
            headers: {
              Accept: "application/json",
              "X-Pirate-Ens-Mirror": "1",
            },
            signal: AbortSignal.timeout(timeoutMs),
          },
        );
        const response = await input.transport(request);
        if (
          response.redirected ||
          (response.status >= 300 && response.status < 400) ||
          response.status !== 200
        ) {
          return { state: "unavailable" };
        }
        const raw = await readBoundedUtf8(response, MAX_CLIENT_CONFIG_BYTES);
        if (raw === null) return { state: "unavailable" };
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (
          parsed === null ||
          typeof parsed !== "object" ||
          Array.isArray(parsed) ||
          parsed.fixture === true ||
          parsed.schema !== "pirate.community-client-config/1" ||
          parsed.canonicalOrigin !== expectedOrigin ||
          typeof parsed.communityId !== "string" ||
          parsed.communityId.toLowerCase() !== expectedCommunityId.toLowerCase() ||
          !Array.isArray(parsed.mirrors) ||
          parsed.mirrors.length > MAX_MIRRORS
        ) {
          return { state: "unavailable" };
        }
        const activeMirrors: string[] = [];
        const seen = new Set<string>();
        for (const entry of parsed.mirrors) {
          const cid = canonicalBareCid(entry, "invalid_community_mirrors");
          if (seen.has(cid)) return { state: "unavailable" };
          seen.add(cid);
          activeMirrors.push(cid);
        }
        if (activeMirrors.includes(expectedRootCid)) {
          return { state: "admitted", activeMirrors };
        }
        return {
          state: "pending",
          activeMirrors,
          nextMirrors: mergePreservedMirrors(
            [configuredMirrors, activeMirrors],
            expectedRootCid,
          ),
        };
      } catch {
        return { state: "unavailable" };
      }
    },
  };
}
