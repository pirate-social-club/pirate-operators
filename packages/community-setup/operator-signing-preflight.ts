import { sha256 } from "viem";
import {
  bytes32,
  canonical,
  CommunityError,
  exact,
  hashJson,
  insist,
  object,
} from "../community/common.ts";

/** Canonical sorted list of MOSS operator-signing purposes supported by the
 * current signing helper and Wizard window protocol. */
export const SUPPORTED_SIGNING_PURPOSES = [
  "community-activation",
  "connect",
  "enrollment",
  "installation-plan",
  "owner-authorization",
  "site-login",
] as const;

export type SigningPurpose = (typeof SUPPORTED_SIGNING_PURPOSES)[number];

export const OPERATOR_SIGNING_CLOSURE_SCHEMA =
  "pirate.operator-signing-closure/1" as const;
export const OPERATOR_SIGNING_CONTENT_SECURITY_POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' https://*.megaeth.com; frame-src https://*.megaeth.com; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" as const;
export const OPERATOR_SIGNING_MANIFEST_SCHEMA =
  "pirate.operator-signing-manifest/1" as const;
export const OPERATOR_SIGNING_MANIFEST_PATH =
  "/operator-signing/manifest.json" as const;
export const OPERATOR_SIGNING_ASSET_MAX_BYTES = 2 * 1024 * 1024;
export const OPERATOR_SIGNING_MANIFEST_MAX_BYTES = 64 * 1024;

const ALLOWED_SIGNING_PURPOSES: ReadonlySet<string> = new Set(
  SUPPORTED_SIGNING_PURPOSES,
);
const ALLOWED_ASSET_CONTENT_TYPES: ReadonlySet<string> = new Set([
  "text/html",
  "text/javascript",
  "text/css",
  "image/png",
  "image/svg+xml",
  "font/woff2",
]);

export interface OperatorSigningManifestFile {
  path: string;
  sha256: string;
  contentType: string;
}

export interface OperatorSigningManifest {
  schema: typeof OPERATOR_SIGNING_MANIFEST_SCHEMA;
  origin: string;
  closureSha256: string;
  supportedPurposes: SigningPurpose[];
  files: OperatorSigningManifestFile[];
}

export interface OperatorSigningPreflightInput {
  /** HTTPS origin of the signing-helper Worker. */
  signingOrigin: string;
  /** Expected closure SHA-256 digest (`0x` + 64 lowercase hex). */
  expectedClosureSha256: string;
  /** Required signing purposes; defaults to all SUPPORTED_SIGNING_PURPOSES. */
  requiredPurposes?: readonly SigningPurpose[];
  /** Loopback openerOrigin for read-only `/operator-signing` HTML verification. */
  openerOrigin?: string;
  /** Read-only HTTP fetch implementation; defaults to globalThis.fetch. */
  fetch?: typeof fetch;
  /** Per-request timeout in milliseconds; defaults to 10_000. */
  timeoutMs?: number;
}

export interface OperatorSigningPreflightResult {
  origin: string;
  closureSha256: string;
  supportedPurposes: SigningPurpose[];
  htmlSha256: string;
  manifest: OperatorSigningManifest;
}

function checkedHttpsOrigin(value: unknown, code: string, status: number): string {
  insist(typeof value === "string" && value.length > 0, code, status);
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new CommunityError(code, status);
  }
  insist(
    parsed.protocol === "https:" &&
      parsed.origin === value &&
      !parsed.username &&
      !parsed.password,
    code,
    status,
  );
  return parsed.origin;
}

function checkedLoopbackOpener(value: unknown): string {
  insist(typeof value === "string" && value.length > 0, "operator_signing_opener_invalid", 400);
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new CommunityError("operator_signing_opener_invalid", 400);
  }
  insist(
    parsed.origin === value &&
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") &&
      /^[1-9][0-9]{0,4}$/.test(parsed.port) &&
      Number(parsed.port) <= 65535,
    "operator_signing_opener_invalid",
    400,
  );
  return parsed.origin;
}

function checkedDigestHex(value: unknown, code: string, status: number): string {
  insist(typeof value === "string" && value.length === 66, code, status);
  try {
    return bytes32(value);
  } catch {
    throw new CommunityError(code, status);
  }
}

export function validateSupportedSigningPurposes(
  value: unknown,
  code = "operator_signing_purposes_invalid",
  status = 503,
): SigningPurpose[] {
  insist(
    Array.isArray(value) &&
      value.length > 0 &&
      value.length <= SUPPORTED_SIGNING_PURPOSES.length,
    code,
    status,
  );
  const purposes: SigningPurpose[] = [];
  for (const item of value) {
    insist(
      typeof item === "string" && ALLOWED_SIGNING_PURPOSES.has(item),
      code,
      status,
    );
    purposes.push(item as SigningPurpose);
  }
  insist(new Set(purposes).size === purposes.length, code, status);
  const sorted = [...purposes].sort();
  insist(canonical(sorted) === canonical(purposes), code, status);
  return purposes;
}

export function parseOperatorSigningManifest(
  value: unknown,
): OperatorSigningManifest {
  let row: Record<string, unknown>;
  try {
    row = object(value);
    exact(row, [
      "schema",
      "origin",
      "closureSha256",
      "supportedPurposes",
      "files",
    ]);
  } catch {
    throw new CommunityError("operator_signing_manifest_invalid", 503);
  }
  insist(
    row.schema === OPERATOR_SIGNING_MANIFEST_SCHEMA,
    "operator_signing_manifest_invalid",
    503,
  );
  const origin = checkedHttpsOrigin(
    row.origin,
    "operator_signing_manifest_invalid",
    503,
  );
  const closureSha256 = checkedDigestHex(
    row.closureSha256,
    "operator_signing_manifest_invalid",
    503,
  );
  const supportedPurposes = validateSupportedSigningPurposes(
    row.supportedPurposes,
    "operator_signing_manifest_invalid",
    503,
  );
  insist(
    Array.isArray(row.files) && row.files.length > 0 && row.files.length <= 64,
    "operator_signing_manifest_invalid",
    503,
  );
  const files: OperatorSigningManifestFile[] = [];
  const seenPaths = new Set<string>();
  for (const rawFile of row.files) {
    let file: Record<string, unknown>;
    try {
      file = object(rawFile);
      exact(file, ["path", "sha256", "contentType"]);
    } catch {
      throw new CommunityError("operator_signing_manifest_invalid", 503);
    }
    insist(
      typeof file.path === "string" &&
        (file.path === "/operator-signing" ||
          /^\/assets\/[A-Za-z0-9_-]+\.[A-Za-z0-9]+(?![\s\S])/.test(file.path)),
      "operator_signing_manifest_invalid",
      503,
    );
    const fileSha256 = checkedDigestHex(
      file.sha256,
      "operator_signing_manifest_invalid",
      503,
    );
    insist(
      typeof file.contentType === "string" &&
        ALLOWED_ASSET_CONTENT_TYPES.has(file.contentType) &&
        (file.path === "/operator-signing"
          ? file.contentType === "text/html"
          : file.contentType !== "text/html"),
      "operator_signing_manifest_invalid",
      503,
    );
    insist(!seenPaths.has(file.path), "operator_signing_manifest_invalid", 503);
    seenPaths.add(file.path);
    files.push({
      path: file.path,
      sha256: fileSha256,
      contentType: file.contentType,
    });
  }
  insist(
    seenPaths.has("/operator-signing"),
    "operator_signing_manifest_invalid",
    503,
  );
  return {
    schema: OPERATOR_SIGNING_MANIFEST_SCHEMA,
    origin,
    closureSha256,
    supportedPurposes,
    files,
  };
}

async function readBoundedBytes(
  response: Response,
  maxBytes: number,
  limitCode: string,
): Promise<Uint8Array> {
  if (!response.body) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    insist(buffer.byteLength <= maxBytes, limitCode, 503);
    return buffer;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > maxBytes) {
        await reader.cancel();
        throw new CommunityError(limitCode, 503);
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

/** Read-only preflight check for a deployed operator signing-helper Worker.
 * Fetches `/operator-signing/manifest.json`, asserts all required purposes and
 * the exact pinned closure digest, and verifies the served `/operator-signing`
 * HTML SHA-256 matches the manifest entry. Rejects stale helpers even when
 * `/operator-signing` returns HTTP 200. */
export async function verifyOperatorSigningHelperPreflight(
  input: OperatorSigningPreflightInput,
): Promise<OperatorSigningPreflightResult> {
  const signingOrigin = checkedHttpsOrigin(
    input.signingOrigin,
    "operator_signing_origin_invalid",
    400,
  );
  const expectedClosureSha256 = checkedDigestHex(
    input.expectedClosureSha256,
    "operator_signing_closure_pin_invalid",
    400,
  );
  const rawRequired = input.requiredPurposes ?? SUPPORTED_SIGNING_PURPOSES;
  insist(
    Array.isArray(rawRequired) &&
      rawRequired.length > 0 &&
      rawRequired.every(
        (purpose) =>
          typeof purpose === "string" && ALLOWED_SIGNING_PURPOSES.has(purpose),
      ),
    "operator_signing_required_purposes_invalid",
    400,
  );
  const requiredPurposes = [...new Set(rawRequired)];
  const openerOrigin = checkedLoopbackOpener(
    input.openerOrigin ?? "http://127.0.0.1:1",
  );
  const timeoutMs = input.timeoutMs ?? 10_000;
  insist(
    Number.isInteger(timeoutMs) && timeoutMs >= 100 && timeoutMs <= 60_000,
    "operator_signing_preflight_timeout_invalid",
    400,
  );
  const send: typeof fetch =
    input.fetch ?? ((resource, init) => globalThis.fetch(resource, init));

  let manifestResponse: Response;
  try {
    manifestResponse = await send(
      signingOrigin + OPERATOR_SIGNING_MANIFEST_PATH,
      {
        method: "GET",
        redirect: "manual",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
  } catch {
    throw new CommunityError("operator_signing_manifest_unavailable", 503);
  }
  if (manifestResponse.status !== 200) {
    await manifestResponse.body?.cancel().catch(() => {});
    throw new CommunityError("operator_signing_manifest_unavailable", 503);
  }
  let manifestBytes: Uint8Array;
  try {
    manifestBytes = await readBoundedBytes(
      manifestResponse,
      OPERATOR_SIGNING_MANIFEST_MAX_BYTES,
      "operator_signing_manifest_invalid",
    );
  } catch (error) {
    if (error instanceof CommunityError) throw error;
    throw new CommunityError("operator_signing_manifest_unavailable", 503);
  }
  let parsedManifest: unknown;
  try {
    parsedManifest = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes),
    );
  } catch {
    throw new CommunityError("operator_signing_manifest_invalid", 503);
  }
  const manifest = parseOperatorSigningManifest(parsedManifest);
  insist(
    manifest.origin === signingOrigin,
    "operator_signing_manifest_origin_mismatch",
    503,
  );

  const supportedSet = new Set<string>(manifest.supportedPurposes);
  const missingPurposes = requiredPurposes.filter(
    (purpose) => !supportedSet.has(purpose),
  );
  insist(
    missingPurposes.length === 0,
    "operator_signing_purpose_unsupported",
    503,
  );
  const recomputedClosureSha256 = hashJson({
    schema: OPERATOR_SIGNING_CLOSURE_SCHEMA,
    origin: manifest.origin,
    contentSecurityPolicy: OPERATOR_SIGNING_CONTENT_SECURITY_POLICY,
    supportedPurposes: manifest.supportedPurposes,
    files: manifest.files,
  });
  insist(
    manifest.closureSha256 === recomputedClosureSha256 &&
      recomputedClosureSha256 === expectedClosureSha256,
    "operator_signing_closure_mismatch",
    503,
  );

  let htmlResponse: Response;
  try {
    htmlResponse = await send(
      `${signingOrigin}/operator-signing?openerOrigin=${encodeURIComponent(openerOrigin)}`,
      {
        method: "GET",
        redirect: "manual",
        headers: { accept: "text/html" },
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
  } catch {
    throw new CommunityError("operator_signing_html_unavailable", 503);
  }
  if (htmlResponse.status !== 200) {
    await htmlResponse.body?.cancel().catch(() => {});
    throw new CommunityError("operator_signing_html_unavailable", 503);
  }
  let htmlBytes: Uint8Array;
  try {
    htmlBytes = await readBoundedBytes(
      htmlResponse,
      OPERATOR_SIGNING_ASSET_MAX_BYTES,
      "operator_signing_asset_limit",
    );
  } catch (error) {
    if (error instanceof CommunityError) throw error;
    throw new CommunityError("operator_signing_html_unavailable", 503);
  }
  const htmlSha256 = sha256(htmlBytes);
  const htmlFile = manifest.files.find((file) => file.path === "/operator-signing");
  insist(
    htmlFile !== undefined && htmlSha256 === htmlFile.sha256,
    "operator_signing_html_digest_mismatch",
    503,
  );

  return {
    origin: manifest.origin,
    closureSha256: manifest.closureSha256,
    supportedPurposes: manifest.supportedPurposes,
    htmlSha256,
    manifest,
  };
}
