// Versioned contracts and strict validators for per-community native app scaffolding.
// Pure Node 24 TypeScript with zero external dependencies so it runs offline anywhere.
import { inflateSync } from "node:zlib";

export const COMMUNITY_APP_INPUT_SCHEMA = "pirate.community-app-input/1" as const;
export const MOBILE_APP_CONFIG_SCHEMA = "pirate.mobile-app-config/1" as const;
export const MOBILE_SCAFFOLD_RECEIPT_SCHEMA = "pirate.mobile-scaffold-receipt/1" as const;
export const MOBILE_LISTENER_VECTORS_SCHEMA = "pirate.mobile-listener-vectors/1" as const;

export const MIN_ICON_PX = 1024;
export const MAX_ICON_PX = 4096;
export const MAX_ICON_BYTES = 4 * 1024 * 1024;

export type MobileAuthScope = "session:read" | "study:private";

export interface MobileAuthConfig {
  readonly callbackPath: "/mobile/callback";
  readonly scopes:
    | readonly ["session:read"]
    | readonly ["session:read", "study:private"];
}

export interface CommunityAppInput {
  readonly schema: typeof COMMUNITY_APP_INPUT_SCHEMA;
  readonly communityId: string;
  readonly canonicalOrigin: string;
  readonly sourceCommit: string;
  readonly displayName: string;
  readonly shortName: string;
  readonly ios: {
    readonly bundleId: string;
    readonly marketingVersion: string;
    readonly buildNumber: number;
    readonly teamId?: string;
  };
  readonly android: {
    readonly applicationId: string;
    readonly versionName: string;
    readonly versionCode: number;
    readonly downloadUrl?: string;
  };
  readonly branding: {
    readonly accentHex: string;
    readonly backgroundHex: string;
    readonly surfaceHex: string;
    readonly foregroundHex: string;
    readonly iconPath: string;
    readonly adaptiveForegroundPath?: string;
    readonly adaptiveBackgroundHex?: string;
  };
  readonly legal: {
    readonly supportUrl: string;
    readonly privacyPolicyUrl: string;
    readonly termsUrl?: string;
  };
  readonly features: {
    readonly songsListener: true;
    readonly signIn?: boolean;
    readonly publicVideo: false;
    readonly live: false;
    readonly study: boolean;
    readonly karaoke: false;
    readonly dance: false;
    readonly wallet: false;
    readonly rewards: false;
  };
  readonly mobileAuth?: MobileAuthConfig;
}

export interface MobileAppRuntimeConfig {
  readonly schema: typeof MOBILE_APP_CONFIG_SCHEMA;
  readonly communityId: string;
  readonly canonicalOrigin: string;
  readonly sourceCommit: string;
  readonly templateDigest: string;
  readonly displayName: string;
  readonly shortName: string;
  readonly platform: "ios" | "android";
  readonly appIdentifier: string;
  readonly downloadUrl?: string;
  readonly version: {
    readonly name: string;
    readonly code: number;
  };
  readonly theme: {
    readonly accentHex: string;
    readonly backgroundHex: string;
    readonly surfaceHex: string;
    readonly foregroundHex: string;
  };
  readonly legal: {
    readonly supportUrl: string;
    readonly privacyPolicyUrl: string;
    readonly termsUrl?: string;
  };
  readonly features: {
    readonly songsListener: true;
    readonly signIn?: true;
    readonly study?: true;
  };
  readonly mobileAuth?: MobileAuthConfig;
}

export interface ScaffoldFileEntry {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface MobileScaffoldReceipt {
  readonly schema: typeof MOBILE_SCAFFOLD_RECEIPT_SCHEMA;
  readonly sourceCommit: string;
  readonly inputDigest: string;
  readonly iosTemplateDigest: string;
  readonly androidTemplateDigest: string;
  readonly wireVectorsDigest: string;
  readonly communityId: string;
  readonly canonicalOrigin: string;
  readonly iosBundleId: string;
  readonly androidApplicationId: string;
  readonly displayName: string;
  readonly files: readonly ScaffoldFileEntry[];
}

export class MobileContractError extends Error {
  readonly code: string;
  constructor(code: string, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "MobileContractError";
    this.code = code;
  }
}

const BYTES32 = /^0x[0-9a-f]{64}$/;
const ZERO_BYTES32 = /^0x0{64}$/;
const GIT_SHA = /^[0-9a-f]{40}$/;
const SEMVER = /^(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})$/;
const HEX_COLOR = /^#[0-9A-Fa-f]{6}$/;
const IOS_BUNDLE_ID = /^[A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z][A-Za-z0-9-]*){2,}$/;
const IOS_TEAM_ID = /^[A-Z0-9]{10}$/;
const ANDROID_APP_ID = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*){2,}$/;
const IPV4_LITERAL = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const CONTROL_OR_LINEBREAK = /[\u0000-\u001f\u007f\u2028\u2029]/;
const XCCONFIG_UNSAFE = /[\r\n`$\\/"<>]/;

const JAVA_KOTLIN_RESERVED = new Set([
  "abstract", "assert", "boolean", "break", "byte", "case", "catch", "char",
  "class", "const", "continue", "default", "do", "double", "else", "enum",
  "extends", "false", "final", "finally", "float", "for", "goto", "if",
  "implements", "import", "instanceof", "int", "interface", "long", "native",
  "new", "null", "package", "private", "protected", "public", "return",
  "short", "static", "strictfp", "super", "switch", "synchronized", "this",
  "throw", "throws", "transient", "true", "try", "void", "volatile", "while",
  "as", "fun", "in", "is", "object", "typealias", "typeof", "val", "var", "when",
]);

function fail(code: string, detail?: string): never {
  throw new MobileContractError(code, detail);
}

function asPlainObject(value: unknown, code: string): Record<string, unknown> {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    fail(code);
  }
  return value as Record<string, unknown>;
}

function assertExactKeys(
  record: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  code: string,
): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) fail(code, `unexpected key ${key}`);
  }
  for (const key of required) {
    if (!Object.hasOwn(record, key)) fail(code, `missing key ${key}`);
  }
}

export function requirePublicHttpsOrigin(value: unknown): string {
  if (typeof value !== "string" || !value || /[\s\\]/.test(value)) {
    fail("invalid_canonical_origin");
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    fail("invalid_canonical_origin");
  }
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.origin !== value ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.startsWith("[") ||
    IPV4_LITERAL.test(host) ||
    !host.includes(".")
  ) {
    fail("invalid_canonical_origin");
  }
  return parsed.origin;
}

export function requireHttpsUrl(value: unknown, code = "invalid_legal_url"): string {
  if (typeof value !== "string" || value.length < 12 || value.length > 2048) {
    fail(code);
  }
  if (/[\s\\]/.test(value) || CONTROL_OR_LINEBREAK.test(value)) {
    fail(code);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    fail(code);
  }
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.startsWith("[") ||
    IPV4_LITERAL.test(host) ||
    !host.includes(".")
  ) {
    fail(code);
  }
  return parsed.href;
}

export function requireDownloadUrl(value: unknown): string {
  const reason = "Use --download-url with a public HTTPS directory ending in / and no query or fragment.";
  const url = requireHttpsUrl(value, reason);
  const parsed = new URL(url);
  if (url !== value || !url.endsWith("/") || url.includes("?") || url.includes("#") ||
      parsed.hostname.endsWith(".local")) fail(reason);
  return url;
}

function requireName(value: unknown, max: number, code: string): string {
  if (typeof value !== "string") fail(code);
  const trimmed = value.trim();
  if (
    trimmed !== value ||
    trimmed.length < 1 ||
    trimmed.length > max ||
    CONTROL_OR_LINEBREAK.test(trimmed) ||
    XCCONFIG_UNSAFE.test(trimmed)
  ) {
    fail(code);
  }
  return trimmed;
}

function requireColor(value: unknown): string {
  if (typeof value !== "string" || !HEX_COLOR.test(value)) {
    fail("invalid_theme_color");
  }
  return value.toUpperCase();
}

function requireRelativeAssetPath(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length < 5 ||
    value.length > 256 ||
    value.startsWith("/") ||
    value.includes("\\") ||
    CONTROL_OR_LINEBREAK.test(value) ||
    !value.toLowerCase().endsWith(".png")
  ) {
    fail("invalid_icon_asset");
  }
  const segments = value.split("/");
  if (segments.some((part) => !part || part === "." || part === "..")) {
    fail("invalid_icon_asset");
  }
  return value;
}

function requirePositiveInt32(value: unknown, code: string): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > 2_147_483_647
  ) {
    fail(code);
  }
  return value;
}

export function validateCommunityAppInput(raw: unknown): CommunityAppInput {
  const root = asPlainObject(raw, "invalid_community_app_input");
  assertExactKeys(
    root,
    [
      "schema",
      "communityId",
      "canonicalOrigin",
      "sourceCommit",
      "displayName",
      "shortName",
      "ios",
      "android",
      "branding",
      "legal",
      "features",
    ],
    ["mobileAuth"],
    "invalid_community_app_input",
  );
  if (root.schema !== COMMUNITY_APP_INPUT_SCHEMA) {
    fail("invalid_schema");
  }
  if (
    typeof root.communityId !== "string" ||
    !BYTES32.test(root.communityId) ||
    ZERO_BYTES32.test(root.communityId)
  ) {
    fail("invalid_community_id");
  }
  const canonicalOrigin = requirePublicHttpsOrigin(root.canonicalOrigin);
  if (typeof root.sourceCommit !== "string" || !GIT_SHA.test(root.sourceCommit)) {
    fail("invalid_source_commit");
  }
  const displayName = requireName(root.displayName, 40, "invalid_display_name");
  const shortName = requireName(root.shortName, 16, "invalid_short_name");

  const iosRaw = asPlainObject(root.ios, "invalid_ios_config");
  assertExactKeys(
    iosRaw,
    ["bundleId", "marketingVersion", "buildNumber"],
    ["teamId"],
    "invalid_ios_config",
  );
  if (
    typeof iosRaw.bundleId !== "string" ||
    iosRaw.bundleId.length > 128 ||
    !IOS_BUNDLE_ID.test(iosRaw.bundleId) ||
    iosRaw.bundleId.toLowerCase().startsWith("com.apple.")
  ) {
    fail("invalid_ios_bundle_id");
  }
  if (typeof iosRaw.marketingVersion !== "string" || !SEMVER.test(iosRaw.marketingVersion)) {
    fail("invalid_ios_version");
  }
  const buildNumber = requirePositiveInt32(iosRaw.buildNumber, "invalid_ios_build_number");
  let teamId: string | undefined;
  if (iosRaw.teamId !== undefined) {
    if (typeof iosRaw.teamId !== "string") fail("invalid_ios_team_id");
    if (iosRaw.teamId !== "") {
      if (!IOS_TEAM_ID.test(iosRaw.teamId)) fail("invalid_ios_team_id");
      teamId = iosRaw.teamId;
    }
  }

  const androidRaw = asPlainObject(root.android, "invalid_android_config");
  assertExactKeys(
    androidRaw,
    ["applicationId", "versionName", "versionCode"],
    ["downloadUrl"],
    "invalid_android_config",
  );
  if (
    typeof androidRaw.applicationId !== "string" ||
    androidRaw.applicationId.length > 128 ||
    !ANDROID_APP_ID.test(androidRaw.applicationId) ||
    androidRaw.applicationId.split(".").some((seg) => JAVA_KOTLIN_RESERVED.has(seg))
  ) {
    fail("invalid_android_application_id");
  }
  if (typeof androidRaw.versionName !== "string" || !SEMVER.test(androidRaw.versionName)) {
    fail("invalid_android_version");
  }
  const versionCode = requirePositiveInt32(androidRaw.versionCode, "invalid_android_version_code");

  const brandingRaw = asPlainObject(root.branding, "invalid_branding_config");
  assertExactKeys(
    brandingRaw,
    ["accentHex", "backgroundHex", "surfaceHex", "foregroundHex", "iconPath"],
    ["adaptiveForegroundPath", "adaptiveBackgroundHex"],
    "invalid_branding_config",
  );
  const accentHex = requireColor(brandingRaw.accentHex);
  const backgroundHex = requireColor(brandingRaw.backgroundHex);
  const surfaceHex = requireColor(brandingRaw.surfaceHex);
  const foregroundHex = requireColor(brandingRaw.foregroundHex);
  const iconPath = requireRelativeAssetPath(brandingRaw.iconPath);
  const adaptiveForegroundPath =
    brandingRaw.adaptiveForegroundPath === undefined
      ? undefined
      : requireRelativeAssetPath(brandingRaw.adaptiveForegroundPath);
  const adaptiveBackgroundHex =
    brandingRaw.adaptiveBackgroundHex === undefined
      ? undefined
      : requireColor(brandingRaw.adaptiveBackgroundHex);

  const legalRaw = asPlainObject(root.legal, "invalid_legal_config");
  assertExactKeys(
    legalRaw,
    ["supportUrl", "privacyPolicyUrl"],
    ["termsUrl"],
    "invalid_legal_config",
  );
  const supportUrl = requireHttpsUrl(legalRaw.supportUrl);
  const privacyPolicyUrl = requireHttpsUrl(legalRaw.privacyPolicyUrl);
  const termsUrl =
    legalRaw.termsUrl === undefined ? undefined : requireHttpsUrl(legalRaw.termsUrl);

  const featuresRaw = asPlainObject(root.features, "invalid_features_config");
  assertExactKeys(
    featuresRaw,
    [
      "songsListener",
      "publicVideo",
      "live",
      "study",
      "karaoke",
      "dance",
      "wallet",
      "rewards",
    ],
    ["signIn"],
    "invalid_features_config",
  );
  if (
    featuresRaw.songsListener !== true ||
    featuresRaw.publicVideo !== false ||
    featuresRaw.live !== false ||
    typeof featuresRaw.study !== "boolean" ||
    featuresRaw.karaoke !== false ||
    featuresRaw.dance !== false ||
    featuresRaw.wallet !== false ||
    featuresRaw.rewards !== false ||
    (featuresRaw.signIn !== undefined && typeof featuresRaw.signIn !== "boolean")
  ) {
    fail("unsupported_feature_enabled");
  }
  const signInEnabled = featuresRaw.signIn === true;
  const studyEnabled = featuresRaw.study === true;
  if (studyEnabled && !signInEnabled) {
    fail("invalid_mobile_auth_config", "study requires signIn");
  }
  let mobileAuth: MobileAuthConfig | undefined;
  if (!signInEnabled) {
    if (root.mobileAuth !== undefined) {
      fail("unexpected_mobile_auth");
    }
  } else {
    const authRaw = asPlainObject(root.mobileAuth, "invalid_mobile_auth_config");
    assertExactKeys(authRaw, ["callbackPath", "scopes"], [], "invalid_mobile_auth_config");
    const expectedScopes = studyEnabled
      ? (["session:read", "study:private"] as const)
      : (["session:read"] as const);
    if (
      authRaw.callbackPath !== "/mobile/callback" ||
      !Array.isArray(authRaw.scopes) ||
      authRaw.scopes.length !== expectedScopes.length ||
      authRaw.scopes.some((s, i) => s !== expectedScopes[i])
    ) {
      fail("invalid_mobile_auth_config");
    }
    mobileAuth = Object.freeze({
      callbackPath: "/mobile/callback" as const,
      scopes: Object.freeze(expectedScopes),
    });
  }

  return Object.freeze({
    schema: COMMUNITY_APP_INPUT_SCHEMA,
    communityId: root.communityId,
    canonicalOrigin,
    sourceCommit: root.sourceCommit,
    displayName,
    shortName,
    ios: Object.freeze({
      bundleId: iosRaw.bundleId,
      marketingVersion: iosRaw.marketingVersion,
      buildNumber,
      ...(teamId ? { teamId } : {}),
    }),
    android: Object.freeze({
      applicationId: androidRaw.applicationId,
      versionName: androidRaw.versionName,
      versionCode,
      ...(androidRaw.downloadUrl === undefined ? {} : { downloadUrl: requireDownloadUrl(androidRaw.downloadUrl) }),
    }),
    branding: Object.freeze({
      accentHex,
      backgroundHex,
      surfaceHex,
      foregroundHex,
      iconPath,
      ...(adaptiveForegroundPath ? { adaptiveForegroundPath } : {}),
      ...(adaptiveBackgroundHex ? { adaptiveBackgroundHex } : {}),
    }),
    legal: Object.freeze({
      supportUrl,
      privacyPolicyUrl,
      ...(termsUrl ? { termsUrl } : {}),
    }),
    features: Object.freeze({
      songsListener: true as const,
      ...(signInEnabled ? { signIn: true as const } : {}),
      publicVideo: false as const,
      live: false as const,
      study: studyEnabled,
      karaoke: false as const,
      dance: false as const,
      wallet: false as const,
      rewards: false as const,
    }),
    ...(mobileAuth ? { mobileAuth } : {}),
  });
}

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_DECOMPRESSED_PNG_BYTES = 64 * 1024 * 1024;

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i++) {
    c ^= bytes[i]!;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Validate PNG signature, chunk CRC-32 checksums, IHDR dimensions/format,
 * zlib IDAT decompression to exact scanline byte length, and IEND terminator.
 */
export function verifySquarePngIcon(bytes: Uint8Array): { width: number; height: number } {
  if (bytes.byteLength < 33 || bytes.byteLength > MAX_ICON_BYTES) {
    fail("invalid_icon_asset", "size out of bounds");
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) fail("invalid_icon_asset", "not a PNG");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = -1;
  let sawIhdr = false;
  let sawIend = false;
  const idatParts: Uint8Array[] = [];

  while (offset + 12 <= bytes.byteLength) {
    const length = view.getUint32(offset, false);
    const typeBytes = bytes.subarray(offset + 4, offset + 8);
    const type = String.fromCharCode(typeBytes[0]!, typeBytes[1]!, typeBytes[2]!, typeBytes[3]!);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.byteLength) {
      fail("invalid_icon_asset", "truncated PNG chunk");
    }
    const expectedCrc = view.getUint32(dataEnd, false);
    const actualCrc = crc32(bytes.subarray(offset + 4, dataEnd));
    if (actualCrc !== expectedCrc) {
      fail("invalid_icon_asset", `CRC mismatch in ${type}`);
    }
    const chunkData = bytes.subarray(dataStart, dataEnd);
    if (!sawIhdr) {
      if (type !== "IHDR" || length !== 13) {
        fail("invalid_icon_asset", "IHDR must be first chunk");
      }
      const ihdrView = new DataView(chunkData.buffer, chunkData.byteOffset, chunkData.byteLength);
      width = ihdrView.getUint32(0, false);
      height = ihdrView.getUint32(4, false);
      bitDepth = chunkData[8]!;
      colorType = chunkData[9]!;
      const compression = chunkData[10]!;
      const filter = chunkData[11]!;
      interlace = chunkData[12]!;
      if (
        width !== height ||
        width < MIN_ICON_PX ||
        width > MAX_ICON_PX ||
        compression !== 0 ||
        filter !== 0 ||
        (interlace !== 0 && interlace !== 1)
      ) {
        fail("invalid_icon_asset", `unsupported PNG IHDR (${width}x${height})`);
      }
      sawIhdr = true;
    } else if (type === "IDAT") {
      idatParts.push(chunkData);
    } else if (type === "IEND") {
      if (length !== 0) fail("invalid_icon_asset", "non-empty IEND");
      sawIend = true;
      offset = dataEnd + 4;
      break;
    }
    offset = dataEnd + 4;
  }

  if (!sawIhdr || !sawIend || idatParts.length === 0 || offset !== bytes.byteLength) {
    fail("invalid_icon_asset", "incomplete PNG stream");
  }
  const channelsByColorType: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const channels = channelsByColorType[colorType];
  if (!channels || ![1, 2, 4, 8, 16].includes(bitDepth)) {
    fail("invalid_icon_asset", "unsupported PNG color format");
  }
  const totalIdat = idatParts.reduce((sum, part) => sum + part.byteLength, 0);
  const compressed = new Uint8Array(totalIdat);
  let pos = 0;
  for (const part of idatParts) {
    compressed.set(part, pos);
    pos += part.byteLength;
  }
  let inflated: Uint8Array;
  try {
    inflated = inflateSync(compressed, { maxOutputLength: MAX_DECOMPRESSED_PNG_BYTES });
  } catch {
    fail("invalid_icon_asset", "corrupt PNG IDAT stream");
  }
  if (interlace === 0) {
    const rowBytes = Math.ceil((width * channels * bitDepth) / 8);
    const expectedRawBytes = height * (1 + rowBytes);
    if (inflated.byteLength !== expectedRawBytes) {
      fail("invalid_icon_asset", "decoded PNG byte length mismatch");
    }
  } else if (inflated.byteLength === 0) {
    fail("invalid_icon_asset", "empty interlaced PNG stream");
  }
  return { width, height };
}

/**
 * Android string-resource escaping for `res/values/*.xml`:
 * - Escapes XML characters (`&`, `<`, `>`, `"`, `'`)
 * - Escapes backslashes and apostrophes for aapt2
 * - Escapes leading `@` or `?` so aapt2 does not parse a resource reference
 */
export function escapeAndroidStringResource(value: string): string {
  let out = value
    .replace(/\\/g, "\\\\")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "\\\"")
    .replace(/'/g, "\\'");
  if (out.startsWith("@") || out.startsWith("?")) {
    out = "\\" + out;
  }
  return out;
}

export function androidProjectSlug(applicationId: string): string {
  return applicationId.replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase();
}
