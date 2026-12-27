// Operator bootstrap CLI and library: initializes a validated community-app.json
// plus 1024x1024 PNG app icons from a community's canonical HTTPS origin (or offline
// bootstrap/community JSON files), and optionally scaffolds + verifies both projects.
//
// Usage (Node 24, zero external dependencies):
//   node mobile/scripts/init-community-app.ts \
//     --origin https://my-community.example \
//     --out-dir ./my-community-input \
//     [--scaffold-out ./my-community-apps] \
//     [--android-app-id club.example.mycommunity.listener] \
//     [--ios-bundle-id club.example.mycommunity.listener] \
//     [--support-url https://my-community.example/support] \
//     [--privacy-url https://my-community.example/privacy]
//
// Offline mode:
//   node mobile/scripts/init-community-app.ts \
//     --bootstrap-file ./pirate-client.json \
//     --community-file ./community.json \
//     [--icon-file ./icon-512.png] \
//     --out-dir ./my-community-input

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  COMMUNITY_APP_INPUT_SCHEMA,
  MobileContractError,
  requireHttpsUrl,
  requirePublicHttpsOrigin,
  validateCommunityAppInput,
  verifySquarePngIcon,
  type CommunityAppInput,
  type MobileScaffoldReceipt,
} from "../contracts/community-app.contract.ts";
import {
  composeAdaptiveForegroundRgba,
  decodePngRgba,
  encodePngRgba,
  resizeSquareRgba,
  synthesizeBrandedIcons,
} from "./png-tools.ts";
import {
  scaffoldCommunityApp,
  verifyScaffoldOutput,
  type ScaffoldPlatform,
} from "./scaffold-community-app.ts";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..", "..");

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

export interface InitCommunityAppOptions {
  readonly origin?: string;
  readonly bootstrapFile?: string;
  readonly communityFile?: string;
  readonly iconFile?: string;
  readonly outDir: string;
  readonly scaffoldOutDir?: string;
  readonly platforms?: readonly ScaffoldPlatform[];
  readonly iosBundleId?: string;
  readonly androidApplicationId?: string;
  readonly iosTeamId?: string;
  readonly displayName?: string;
  readonly shortName?: string;
  readonly supportUrl?: string;
  readonly privacyPolicyUrl?: string;
  readonly termsUrl?: string;
  readonly accentHex?: string;
  readonly backgroundHex?: string;
  readonly surfaceHex?: string;
  readonly foregroundHex?: string;
  readonly sourceCommit?: string;
  readonly fetchImpl?: typeof fetch;
  readonly skipRemoteIcon?: boolean;
  readonly onProfile?: (community: Record<string, unknown>) => void;
}

export interface InitCommunityAppResult {
  readonly inputPath: string;
  readonly iconPath: string;
  readonly adaptiveForegroundPath: string;
  readonly iconSource: "fetched_png" | "local_png" | "synthesized";
  readonly input: CommunityAppInput;
  readonly receipt?: MobileScaffoldReceipt;
}

const BYTES32 = /^0x[0-9a-f]{64}$/;
const ZERO_BYTES32 = /^0x0{64}$/;
const GRAPHEME_SEGMENTER = new Intl.Segmenter("en", { granularity: "grapheme" });

function stripLoneSurrogates(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += input[i]! + input[i + 1]!;
        i++;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    out += input[i]!;
  }
  return out;
}

function truncateGraphemes(input: string, maxUtf16Length: number): string {
  let out = "";
  for (const { segment } of GRAPHEME_SEGMENTER.segment(input)) {
    if (out.length + segment.length > maxUtf16Length) break;
    out += segment;
  }
  return out.trim();
}

function sanitizeDisplayName(raw: string, fallback: string, max: number): string {
  const cleaned = stripLoneSurrogates(raw)
    .replace(/[\u0000-\u001f\u007f\u2028\u2029`$\\/"<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const base = cleaned || fallback;
  return truncateGraphemes(base, max) || truncateGraphemes(fallback, max) || "Community";
}

function sanitizeIdSegment(raw: string): string {
  // Lowercase ASCII letters and digits only so the derived default identifier is valid
  // for both iOS (no underscores) and Android (no hyphens) without manual overrides.
  let clean = raw.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!clean || !/^[a-z]/.test(clean)) clean = `c${clean}`;
  if (JAVA_KOTLIN_RESERVED.has(clean)) clean = `${clean}app`;
  return clean;
}

/** Deterministically derive a platform-compatible Android applicationId / iOS bundleId. */
export function deriveReverseDnsIdentifier(canonicalOrigin: string): string {
  const host = new URL(canonicalOrigin).hostname.toLowerCase();
  const labels = host
    .split(".")
    .reverse()
    .map((label) => sanitizeIdSegment(label));
  if (labels.length >= 2 && labels[0] === "com" && labels[1] === "apple") {
    labels[0] = "app";
  }
  const parts = [...labels, "listener"];
  while (parts.length < 3) parts.unshift("club");

  // Fit within 128 chars by preserving complete valid segments (never slicing mid-segment or leaving trailing dots).
  const suffix = parts.pop()!; // "listener"
  const prefix = parts.slice(0, 2); // at least two leading segments so total >= 3 segments
  const middle = parts.slice(2);
  const kept = [...prefix];
  for (const seg of middle) {
    const candidateLen = [...kept, seg, suffix].join(".").length;
    if (candidateLen <= 128) kept.push(seg);
  }
  let finalParts = [...kept, suffix];
  if (finalParts.join(".").length > 128) {
    const budget = Math.floor((128 - suffix.length - finalParts.length + 1) / kept.length);
    finalParts = [...kept.map((seg) => sanitizeIdSegment(seg.slice(0, Math.max(1, budget - 3)))), suffix];
    if (finalParts.length >= 2 && finalParts[0] === "com" && finalParts[1] === "apple") {
      finalParts[0] = "app";
    }
  }
  return finalParts.join(".");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateBootstrapPayload(
  raw: unknown,
  expectedOrigin?: string,
): { readonly canonicalOrigin: string; readonly communityId: string } {
  if (!isPlainRecord(raw)) {
    throw new MobileContractError("invalid_client_bootstrap", "bootstrap must be an object");
  }
  if (raw.schema !== "pirate.community-client-config/1") {
    throw new MobileContractError("invalid_client_bootstrap", `unexpected schema ${String(raw.schema ?? "")}`);
  }
  const canonicalOrigin = requirePublicHttpsOrigin(raw.canonicalOrigin);
  if (expectedOrigin && requirePublicHttpsOrigin(expectedOrigin) !== canonicalOrigin) {
    throw new MobileContractError(
      "bootstrap_origin_mismatch",
      `expected ${expectedOrigin}, got ${canonicalOrigin}`,
    );
  }
  const communityId = typeof raw.communityId === "string" ? raw.communityId : "";
  if (!BYTES32.test(communityId) || ZERO_BYTES32.test(communityId)) {
    throw new MobileContractError("invalid_community_id");
  }
  if (raw.apiBase !== "/api") {
    throw new MobileContractError("invalid_client_bootstrap", `invalid apiBase ${String(raw.apiBase ?? "")}`);
  }
  if (raw.fixture === true) {
    throw new MobileContractError("invalid_client_bootstrap", "fixture bootstrap cannot be scaffolded");
  }
  if (!Array.isArray(raw.protocolVersions) || !raw.protocolVersions.some((v) => v === 1)) {
    throw new MobileContractError("invalid_client_bootstrap", "protocolVersions must include 1");
  }
  if (typeof raw.defaultLanguage !== "string" || !raw.defaultLanguage.trim()) {
    throw new MobileContractError("invalid_client_bootstrap", "missing defaultLanguage");
  }
  if (
    !Array.isArray(raw.supportedLanguages) ||
    !raw.supportedLanguages.every((lang) => typeof lang === "string")
  ) {
    throw new MobileContractError("invalid_client_bootstrap", "invalid supportedLanguages");
  }
  if (!Array.isArray(raw.mirrors) || !raw.mirrors.every((mirror) => typeof mirror === "string")) {
    throw new MobileContractError("invalid_client_bootstrap", "invalid mirrors");
  }
  return { canonicalOrigin, communityId };
}

function validateCommunityPayload(
  raw: unknown,
  pinnedCommunityId: string,
  pinnedOrigin: string,
): { readonly name: string; readonly reportUrl?: string } {
  if (!isPlainRecord(raw)) {
    throw new MobileContractError("invalid_public_community", "community payload must be an object");
  }
  if (raw.communityId !== pinnedCommunityId) {
    throw new MobileContractError(
      "community_id_mismatch",
      `bootstrap=${pinnedCommunityId} community=${String(raw.communityId ?? "")}`,
    );
  }
  if (raw.canonicalOrigin !== undefined && raw.canonicalOrigin !== pinnedOrigin) {
    throw new MobileContractError(
      "invalid_public_community",
      `community canonicalOrigin mismatch: ${String(raw.canonicalOrigin)}`,
    );
  }
  if (typeof raw.name !== "string") {
    throw new MobileContractError("invalid_public_community", "missing community name");
  }
  if (typeof raw.description !== "string") {
    throw new MobileContractError("invalid_public_community", "missing community description");
  }
  if (Object.hasOwn(raw, "posts")) {
    if (!Array.isArray(raw.posts)) {
      throw new MobileContractError("invalid_public_feed", "inline posts must be an array");
    }
    if (raw.older !== undefined && raw.older !== null) {
      if (typeof raw.older !== "string" || !BYTES32.test(raw.older)) {
        throw new MobileContractError("invalid_public_feed", "invalid older cursor");
      }
    }
    for (const row of raw.posts) {
      if (!isPlainRecord(row)) continue;
      if (row.communityId !== undefined && row.communityId !== pinnedCommunityId) {
        throw new MobileContractError("invalid_public_feed", "mixed communityId in inline post");
      }
      if (row.canonicalOrigin !== undefined && row.canonicalOrigin !== pinnedOrigin) {
        throw new MobileContractError("invalid_public_feed", "mixed canonicalOrigin in inline post");
      }
      if (isPlainRecord(row.manifest)) {
        if (row.manifest.communityId !== undefined && row.manifest.communityId !== pinnedCommunityId) {
          throw new MobileContractError("invalid_public_feed", "mixed communityId in inline manifest");
        }
        if (row.manifest.canonicalOrigin !== undefined && row.manifest.canonicalOrigin !== pinnedOrigin) {
          throw new MobileContractError("invalid_public_feed", "mixed canonicalOrigin in inline manifest");
        }
      }
    }
  }
  const reportUrl =
    typeof raw.reportUrl === "string" && raw.reportUrl.startsWith("https://")
      ? raw.reportUrl
      : undefined;
  return { name: raw.name, ...(reportUrl ? { reportUrl } : {}) };
}

export function resolveDefaultSourceCommit(): string {
  const pinned = join(SCRIPT_DIR, "..", "SOURCE_COMMIT");
  if (existsSync(pinned)) {
    const sha = readFileSync(pinned, "utf8").trim();
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new MobileContractError("invalid_kit_source_commit");
    return sha;
  }
  try {
    const sha = execFileSync("git", ["-C", REPO_ROOT, "rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (/^[0-9a-f]{40}$/.test(sha)) return sha;
  } catch {
    // Caller must supply --source-commit when running outside a Git checkout.
  }
  throw new MobileContractError("missing_source_commit", "pass --source-commit <40-hex-sha>");
}

async function fetchJsonStrict(
  fetchFn: typeof fetch,
  url: string,
  errorCode: string,
): Promise<Record<string, unknown>> {
  const response = await fetchFn(url, {
    method: "GET",
    signal: AbortSignal.timeout(15000),
    redirect: "manual",
    headers: { accept: "application/json", "cache-control": "no-store" },
  });
  if (response.status !== 200) {
    const location = response.headers.get("location");
    const hint = response.status >= 300 && response.status < 400 && location
      ? " Use the final community origin " + new URL(location, url).origin : "";
    throw new MobileContractError(errorCode, `HTTP ${response.status} from ${url}.${hint}`);
  }
  const body = (await response.json()) as unknown;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new MobileContractError(errorCode, `non-object JSON from ${url}`);
  }
  return body as Record<string, unknown>;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

async function fetchOptionalIcon(
  fetchFn: typeof fetch,
  canonicalOrigin: string,
): Promise<Uint8Array | null> {
  try {
    const res = await fetchFn(`${canonicalOrigin}/api/public/community/icon-512.png`, {
      method: "GET",
      signal: AbortSignal.timeout(15000),
      redirect: "manual",
      headers: { accept: "image/png" },
    });
    if (res.status !== 200) return null;
    const contentType = res.headers.get("content-type")?.toLowerCase() ?? "";
    if (contentType && !contentType.startsWith("image/png")) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength < 33 || bytes.byteLength > 4 * 1024 * 1024) return null;
    for (let i = 0; i < PNG_SIGNATURE.length; i++) {
      if (bytes[i] !== PNG_SIGNATURE[i]) return null;
    }
    return bytes;
  } catch {
    return null;
  }
}

export async function initCommunityApp(
  options: InitCommunityAppOptions,
): Promise<InitCommunityAppResult> {
  if (options.origin?.endsWith("/")) {
    const trimmed = requirePublicHttpsOrigin(options.origin.slice(0, -1));
    options = { ...options, origin: trimmed };
  }
  const offline = Boolean(options.bootstrapFile || options.communityFile);
  // For local files an optional origin pins the expected host without fetching it.
  if (options.scaffoldOutDir && existsSync(resolve(options.scaffoldOutDir))) {
    throw new MobileContractError("output_directory_exists", options.scaffoldOutDir);
  }
  if (offline && (!options.bootstrapFile || !options.communityFile)) {
    throw new MobileContractError(
      "invalid_init_mode",
      "offline mode requires both --bootstrap-file and --community-file",
    );
  }
  if (!offline && !options.origin) {
    throw new MobileContractError(
      "invalid_init_mode",
      "provide either --origin or both --bootstrap-file and --community-file",
    );
  }

  const outDir = resolve(options.outDir);
  if (existsSync(outDir)) {
    throw new MobileContractError("output_directory_exists", outDir);
  }

  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  let bootstrap: Record<string, unknown>;
  let community: Record<string, unknown>;
  let rawIconBytes: Uint8Array | null = null;
  let iconSource: InitCommunityAppResult["iconSource"] = "synthesized";

  if (offline) {
    bootstrap = JSON.parse(readFileSync(resolve(options.bootstrapFile!), "utf8")) as Record<string, unknown>;
    community = JSON.parse(readFileSync(resolve(options.communityFile!), "utf8")) as Record<string, unknown>;
    if (options.iconFile) {
      rawIconBytes = readFileSync(resolve(options.iconFile));
      iconSource = "local_png";
    }
  } else {
    const requestedOrigin = requirePublicHttpsOrigin(options.origin);
    bootstrap = await fetchJsonStrict(
      fetchFn,
      `${requestedOrigin}/.well-known/pirate-client.json`,
      "bootstrap_fetch_failed",
    );
    if (bootstrap.canonicalOrigin !== requestedOrigin) {
      throw new MobileContractError(
        "bootstrap_origin_mismatch",
        `expected ${requestedOrigin}, got ${String(bootstrap.canonicalOrigin ?? "")}`,
      );
    }
    community = await fetchJsonStrict(
      fetchFn,
      `${requestedOrigin}/api/public/community`,
      "community_fetch_failed",
    );
    if (options.iconFile) {
      rawIconBytes = readFileSync(resolve(options.iconFile));
      iconSource = "local_png";
    } else if (!options.skipRemoteIcon) {
      const fetched = await fetchOptionalIcon(fetchFn, requestedOrigin);
      if (fetched) {
        rawIconBytes = fetched;
        iconSource = "fetched_png";
      }
    }
  }

  const { canonicalOrigin, communityId } = validateBootstrapPayload(bootstrap, options.origin);
  const validatedCommunity = validateCommunityPayload(community, communityId, canonicalOrigin);

  options.onProfile?.(community);
  const hostFallback = new URL(canonicalOrigin).hostname.split(".")[0] ?? "Community";
  const displayName = sanitizeDisplayName(
    options.displayName ?? validatedCommunity.name,
    hostFallback,
    40,
  );
  const shortName = sanitizeDisplayName(options.shortName ?? displayName, hostFallback, 16);

  const defaultId = deriveReverseDnsIdentifier(canonicalOrigin);
  const iosBundleId = options.iosBundleId ?? defaultId;
  const androidApplicationId = options.androidApplicationId ?? defaultId;
  const sourceCommit = options.sourceCommit ?? resolveDefaultSourceCommit();

  const accentHex = (options.accentHex ?? "#F97316").toUpperCase();
  const backgroundHex = (options.backgroundHex ?? "#0A0A0A").toUpperCase();
  const surfaceHex = (options.surfaceHex ?? "#16181F").toUpperCase();
  const foregroundHex = (options.foregroundHex ?? "#F5F5F7").toUpperCase();

  const supportUrl = requireHttpsUrl(
    options.supportUrl ?? validatedCommunity.reportUrl ?? `${canonicalOrigin}/`,
  );
  const privacyPolicyUrl = requireHttpsUrl(
    options.privacyPolicyUrl ?? `${canonicalOrigin}/privacy`,
  );
  const termsUrl = options.termsUrl ? requireHttpsUrl(options.termsUrl) : undefined;

  const candidateInput = {
    schema: COMMUNITY_APP_INPUT_SCHEMA,
    communityId,
    canonicalOrigin,
    sourceCommit,
    displayName,
    shortName,
    ios: {
      bundleId: iosBundleId,
      marketingVersion: "1.0.0",
      buildNumber: 1,
      ...(options.iosTeamId ? { teamId: options.iosTeamId } : {}),
    },
    android: {
      applicationId: androidApplicationId,
      versionName: "1.0.0",
      versionCode: 1,
    },
    branding: {
      accentHex,
      backgroundHex,
      surfaceHex,
      foregroundHex,
      iconPath: "icon-1024.png",
      adaptiveForegroundPath: "adaptive-foreground.png",
      adaptiveBackgroundHex: backgroundHex,
    },
    legal: {
      supportUrl,
      privacyPolicyUrl,
      ...(termsUrl ? { termsUrl } : {}),
    },
    features: {
      songsListener: true,
      publicVideo: false,
      live: false,
      study: false,
      karaoke: false,
      dance: false,
      wallet: false,
      rewards: false,
    },
  };

  const validated = validateCommunityAppInput(candidateInput);

  let icon1024: Buffer;
  let adaptiveForeground1024: Buffer;
  if (rawIconBytes) {
    const decoded = decodePngRgba(rawIconBytes);
    const resized = resizeSquareRgba(decoded, 1024);
    icon1024 = encodePngRgba(resized.width, resized.height, resized.rgba);
    const fg = composeAdaptiveForegroundRgba(resized, 1024);
    adaptiveForeground1024 = encodePngRgba(fg.width, fg.height, fg.rgba);
  } else {
    const synthesized = synthesizeBrandedIcons({
      accentHex: validated.branding.accentHex,
      backgroundHex: validated.branding.backgroundHex,
      foregroundHex: validated.branding.foregroundHex,
    });
    icon1024 = synthesized.icon1024;
    adaptiveForeground1024 = synthesized.adaptiveForeground1024;
  }

  // Self-verify both icons against the exact contract validator before writing.
  verifySquarePngIcon(icon1024);
  verifySquarePngIcon(adaptiveForeground1024);

  mkdirSync(dirname(outDir), { recursive: true });
  mkdirSync(outDir);
  const iconPath = join(outDir, "icon-1024.png");
  const adaptiveForegroundPath = join(outDir, "adaptive-foreground.png");
  const inputPath = join(outDir, "community-app.json");
  writeFileSync(iconPath, icon1024);
  writeFileSync(adaptiveForegroundPath, adaptiveForeground1024);
  writeFileSync(inputPath, JSON.stringify(validated, null, 2) + "\n", "utf8");

  let receipt: MobileScaffoldReceipt | undefined;
  if (options.scaffoldOutDir) {
    receipt = scaffoldCommunityApp({
      inputPath,
      outDir: options.scaffoldOutDir,
      ...(options.platforms ? { platforms: options.platforms } : {}),
    });
    verifyScaffoldOutput(options.scaffoldOutDir);
  }

  return {
    inputPath,
    iconPath,
    adaptiveForegroundPath,
    iconSource,
    input: validated,
    ...(receipt ? { receipt } : {}),
  };
}

function parsePlatformsArg(raw: string | undefined): readonly ScaffoldPlatform[] | undefined {
  if (!raw) return undefined;
  const out: ScaffoldPlatform[] = [];
  for (const part of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    if (part !== "ios" && part !== "android") {
      throw new MobileContractError("invalid_platforms", part);
    }
    if (!out.includes(part)) out.push(part);
  }
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.slice(2).includes("--help")) {
    console.log("Usage: node mobile/scripts/init-community-app.ts --origin <https://host> --out-dir <new-dir> [--scaffold-out <new-dir>] [--platforms android|ios|android,ios]\nFor the Android launcher, run sh mobile/android --help.");
    process.exit(0);
  }
  try {
    const { values } = parseArgs({
      options: {
        origin: { type: "string" },
        "bootstrap-file": { type: "string" },
        "community-file": { type: "string" },
        "icon-file": { type: "string" },
        "out-dir": { type: "string" },
        "scaffold-out": { type: "string" },
        platforms: { type: "string" },
        "ios-bundle-id": { type: "string" },
        "android-app-id": { type: "string" },
        "ios-team-id": { type: "string" },
        "display-name": { type: "string" },
        "short-name": { type: "string" },
        "support-url": { type: "string" },
        "privacy-url": { type: "string" },
        "terms-url": { type: "string" },
        "accent-hex": { type: "string" },
        "background-hex": { type: "string" },
        "surface-hex": { type: "string" },
        "foreground-hex": { type: "string" },
        "source-commit": { type: "string" },
      },
    });
    if (!values["out-dir"]) {
      console.error("Usage: init-community-app.ts --out-dir <new-dir> (--origin <https://...> | --bootstrap-file <f> --community-file <f>)");
      process.exit(2);
    }
    const result = await initCommunityApp({
      origin: values.origin,
      bootstrapFile: values["bootstrap-file"],
      communityFile: values["community-file"],
      iconFile: values["icon-file"],
      outDir: values["out-dir"],
      scaffoldOutDir: values["scaffold-out"],
      platforms: parsePlatformsArg(values.platforms),
      iosBundleId: values["ios-bundle-id"],
      androidApplicationId: values["android-app-id"],
      iosTeamId: values["ios-team-id"],
      displayName: values["display-name"],
      shortName: values["short-name"],
      supportUrl: values["support-url"],
      privacyPolicyUrl: values["privacy-url"],
      termsUrl: values["terms-url"],
      accentHex: values["accent-hex"],
      backgroundHex: values["background-hex"],
      surfaceHex: values["surface-hex"],
      foregroundHex: values["foreground-hex"],
      sourceCommit: values["source-commit"],
    });
    console.log(
      JSON.stringify(
        {
          inputPath: result.inputPath,
          iconSource: result.iconSource,
          communityId: result.input.communityId,
          canonicalOrigin: result.input.canonicalOrigin,
          iosBundleId: result.input.ios.bundleId,
          androidApplicationId: result.input.android.applicationId,
          ...(result.receipt ? { scaffoldedFiles: result.receipt.files.length } : {}),
        },
        null,
        2,
      ),
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
