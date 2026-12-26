// Deterministic offline generator and verifier for per-community native apps.
// Run directly with Node 24:
//   node mobile/scripts/scaffold-community-app.ts generate --input <community-app.json> --out-dir <new-dir>
//   node mobile/scripts/scaffold-community-app.ts verify --out-dir <generated-dir>

import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  androidProjectSlug,
  escapeAndroidStringResource,
  requireDownloadUrl,
  MOBILE_APP_CONFIG_SCHEMA,
  MOBILE_SCAFFOLD_RECEIPT_SCHEMA,
  MobileContractError,
  validateCommunityAppInput,
  verifySquarePngIcon,
  type CommunityAppInput,
  type MobileAppRuntimeConfig,
  type MobileScaffoldReceipt,
  type ScaffoldFileEntry,
} from "../contracts/community-app.contract.ts";

export type ScaffoldPlatform = "ios" | "android";

export interface ScaffoldOptions {
  readonly inputPath: string;
  readonly outDir: string;
  readonly iosTemplateDir?: string;
  readonly androidTemplateDir?: string;
  readonly wireVectorsPath?: string;
  readonly platforms?: readonly ScaffoldPlatform[];
}

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const MOBILE_ROOT = resolve(SCRIPT_DIR, "..");
const DEFAULT_IOS_TEMPLATE = join(MOBILE_ROOT, "templates", "ios");
const DEFAULT_ANDROID_TEMPLATE = join(MOBILE_ROOT, "templates", "android");
const DEFAULT_WIRE_VECTORS = join(MOBILE_ROOT, "fixtures", "wire-vectors.json");

const IOS_TOKEN_FILES = new Set(["Config/Generated.xcconfig"]);
const ANDROID_TOKEN_FILES = new Set([
  "settings.gradle.kts",
  "app/build.gradle.kts",
  "app/src/main/res/values/generated_branding.xml",
  "app/src/debug/res/values/generated_mobile_auth.xml",
]);
const UNREPLACED_TOKEN = /\{\{PIRATE_[A-Z0-9_]+\}\}/;

function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function toPosix(relPath: string): string {
  return relPath.split(sep).join("/");
}

/** Walk a directory in deterministic lexicographic order, refusing symlinks. */
function collectTreeFiles(rootDir: string): string[] {
  const realRoot = realpathSync(rootDir);
  const files: string[] = [];
  const visit = (dir: string) => {
    const entries = readdirSync(dir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of entries) {
      const full = join(dir, name);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) {
        throw new MobileContractError("symlink_not_allowed", full);
      }
      if (stat.isDirectory()) {
        visit(full);
      } else if (stat.isFile()) {
        files.push(toPosix(relative(realRoot, full)));
      }
    }
  };
  visit(realRoot);
  return files;
}

export function computeTreeDigest(rootDir: string): string {
  const realRoot = realpathSync(rootDir);
  const hash = createHash("sha256");
  for (const rel of collectTreeFiles(realRoot)) {
    const bytes = readFileSync(join(realRoot, rel));
    hash.update(rel);
    hash.update("\0");
    hash.update(String(bytes.byteLength));
    hash.update("\0");
    hash.update(sha256(bytes));
    hash.update("\n");
  }
  return hash.digest("hex");
}

function readContainedFile(baseDir: string, relPath: string, errorCode: string): Uint8Array {
  const realBase = realpathSync(baseDir);
  const candidate = resolve(realBase, relPath);
  if (!existsSync(candidate)) {
    throw new MobileContractError(errorCode, `missing file ${relPath}`);
  }
  const stat = lstatSync(candidate);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new MobileContractError(errorCode, `non-regular file ${relPath}`);
  }
  const realCandidate = realpathSync(candidate);
  const rel = relative(realBase, realCandidate);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new MobileContractError(errorCode, `path escapes input directory: ${relPath}`);
  }
  return readFileSync(realCandidate);
}

function renderTokens(
  content: string,
  replacements: Record<string, string>,
  fileLabel: string,
): string {
  let rendered = content;
  for (const [token, value] of Object.entries(replacements)) {
    rendered = rendered.replaceAll(token, value);
  }
  const leftover = UNREPLACED_TOKEN.exec(rendered);
  if (leftover) {
    throw new MobileContractError("unreplaced_template_token", `${fileLabel}: ${leftover[0]}`);
  }
  return rendered;
}

function renderDebugMobileAuthXml(
  canonicalOrigin: string,
  signInEnabled: boolean,
  studyEnabled: boolean,
): string {
  const host = new URL(canonicalOrigin).hostname;
  return `<resources>
    <string name="pirate_callback_host" translatable="false" formatted="false">${host}</string>
    <bool name="pirate_sign_in_enabled">${signInEnabled ? "true" : "false"}</bool>
    <bool name="pirate_study_enabled">${studyEnabled ? "true" : "false"}</bool>
</resources>
`;
}

const CANONICAL_SIGNED_OUT_PRIVACY_XML_COMPACT =
  '<?xml version="1.0" encoding="UTF-8"?>' +
  '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">' +
  '<plist version="1.0"><dict>' +
  "<key>NSPrivacyTracking</key><false/>" +
  "<key>NSPrivacyTrackingDomains</key><array/>" +
  "<key>NSPrivacyCollectedDataTypes</key><array/>" +
  "<key>NSPrivacyAccessedAPITypes</key><array/>" +
  "</dict></plist>";

function verifySignedOutIosPrivacyManifest(privacyXml: string): void {
  if (privacyXml.includes("<!--") || privacyXml.includes("-->") || privacyXml.includes("<![CDATA[")) {
    throw new MobileContractError("invalid_ios_privacy_manifest", "comments or CDATA not allowed");
  }
  const compact = privacyXml
    .trim()
    .replace(/>\s+</g, "><")
    .replace(/<array><\/array>/g, "<array/>");
  if (compact !== CANONICAL_SIGNED_OUT_PRIVACY_XML_COMPACT) {
    throw new MobileContractError(
      "invalid_ios_privacy_manifest",
      "signed-out iOS privacy manifest must match the exact canonical declaration",
    );
  }
}

function renderDebugCallbackManifest(canonicalOrigin: string, studyEnabled: boolean): string {
  const originUrl = new URL(canonicalOrigin);
  const portAttr = originUrl.port ? `\n                    android:port="${originUrl.port}"` : "";
  const audioPermission = studyEnabled
    ? `    <uses-permission android:name="android.permission.RECORD_AUDIO" />\n`
    : "";
  return `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
${audioPermission}    <application>
        <activity
            android:name="club.pirate.community.listener.MobileCallbackActivity"
            android:enabled="@bool/pirate_sign_in_enabled"
            android:exported="true"
            android:launchMode="singleTask">
            <intent-filter android:autoVerify="true">
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <category android:name="android.intent.category.BROWSABLE" />
                <data
                    android:scheme="https"
                    android:host="@string/pirate_callback_host"${portAttr}
                    android:path="/mobile/callback" />
            </intent-filter>
        </activity>
    </application>
</manifest>
`;
}

function runtimeConfigFor(
  input: CommunityAppInput,
  platform: ScaffoldPlatform,
  templateDigest: string,
): MobileAppRuntimeConfig {
  const androidSignIn = platform === "android" && input.features.signIn === true;
  const androidStudy = androidSignIn && input.features.study === true;
  return {
    schema: MOBILE_APP_CONFIG_SCHEMA,
    communityId: input.communityId,
    canonicalOrigin: input.canonicalOrigin,
    sourceCommit: input.sourceCommit,
    templateDigest,
    displayName: input.displayName,
    shortName: input.shortName,
    platform,
    ...(platform === "android" && input.android.downloadUrl ? { downloadUrl: input.android.downloadUrl } : {}),
    appIdentifier: platform === "ios" ? input.ios.bundleId : input.android.applicationId,
    version:
      platform === "ios"
        ? { name: input.ios.marketingVersion, code: input.ios.buildNumber }
        : { name: input.android.versionName, code: input.android.versionCode },
    theme: {
      accentHex: input.branding.accentHex,
      backgroundHex: input.branding.backgroundHex,
      surfaceHex: input.branding.surfaceHex,
      foregroundHex: input.branding.foregroundHex,
    },
    legal: {
      supportUrl: input.legal.supportUrl,
      privacyPolicyUrl: input.legal.privacyPolicyUrl,
      ...(input.legal.termsUrl ? { termsUrl: input.legal.termsUrl } : {}),
    },
    features: androidStudy
      ? { songsListener: true, signIn: true, study: true }
      : androidSignIn
        ? { songsListener: true, signIn: true }
        : { songsListener: true },
    ...(androidSignIn && input.mobileAuth ? { mobileAuth: input.mobileAuth } : {}),
  };
}

const EXECUTABLE_OUTPUT_PATHS = new Set(["android/gradlew"]);

function writeChecked(outDir: string, relPath: string, data: Uint8Array | string): void {
  const dest = join(outDir, relPath);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, data);
  if (EXECUTABLE_OUTPUT_PATHS.has(relPath)) {
    chmodSync(dest, 0o755);
  }
}

function emitPlatformTree(params: {
  readonly platform: ScaffoldPlatform;
  readonly templateDir: string;
  readonly outDir: string;
  readonly tokenFiles: ReadonlySet<string>;
  readonly replacements: Record<string, string>;
}): void {
  const realTemplate = realpathSync(params.templateDir);
  for (const rel of collectTreeFiles(realTemplate)) {
    const sourcePath = join(realTemplate, rel);
    const outRel = `${params.platform}/${rel}`;
    if (params.tokenFiles.has(rel)) {
      const raw = readFileSync(sourcePath, "utf8");
      writeChecked(params.outDir, outRel, renderTokens(raw, params.replacements, outRel));
    } else {
      const raw = readFileSync(sourcePath);
      if (
        (rel.endsWith(".swift") || rel.endsWith(".kt")) &&
        UNREPLACED_TOKEN.test(raw.toString("utf8"))
      ) {
        throw new MobileContractError("logic_file_contains_template_token", outRel);
      }
      writeChecked(params.outDir, outRel, raw);
    }
  }
}

export function scaffoldCommunityApp(options: ScaffoldOptions): MobileScaffoldReceipt {
  const platforms: readonly ScaffoldPlatform[] = options.platforms ?? ["ios", "android"];
  if (platforms.length === 0) {
    throw new MobileContractError("invalid_platforms", "at least one platform required");
  }
  const inputFile = resolve(options.inputPath);
  if (!existsSync(inputFile) || !lstatSync(inputFile).isFile()) {
    throw new MobileContractError("missing_input_file", inputFile);
  }
  const inputBytes = readFileSync(inputFile);
  let parsedInput: unknown;
  try {
    parsedInput = JSON.parse(inputBytes.toString("utf8"));
  } catch {
    throw new MobileContractError("invalid_input_json");
  }
  const input = validateCommunityAppInput(parsedInput);
  const inputDir = dirname(inputFile);

  const iconBytes = readContainedFile(inputDir, input.branding.iconPath, "invalid_icon_asset");
  verifySquarePngIcon(iconBytes);
  const adaptiveForegroundBytes = input.branding.adaptiveForegroundPath
    ? readContainedFile(inputDir, input.branding.adaptiveForegroundPath, "invalid_icon_asset")
    : iconBytes;
  if (input.branding.adaptiveForegroundPath) {
    verifySquarePngIcon(adaptiveForegroundBytes);
  }

  const vectorsPath = resolve(options.wireVectorsPath ?? DEFAULT_WIRE_VECTORS);
  if (!existsSync(vectorsPath) || !lstatSync(vectorsPath).isFile()) {
    throw new MobileContractError("missing_wire_vectors", vectorsPath);
  }
  const wireVectorsBytes = readFileSync(vectorsPath);
  const wireVectorsDigest = sha256(wireVectorsBytes);

  const iosTemplateDir = resolve(options.iosTemplateDir ?? DEFAULT_IOS_TEMPLATE);
  const androidTemplateDir = resolve(options.androidTemplateDir ?? DEFAULT_ANDROID_TEMPLATE);
  const includeIos = platforms.includes("ios");
  const includeAndroid = platforms.includes("android");
  if (includeIos && (input.features.signIn === true || input.features.study === true)) {
    throw new MobileContractError(
      "unsupported_ios_sign_in",
      "Stage 2 signIn and private Study are Android-only and cannot be enabled for iOS output",
    );
  }

  if (includeIos && !existsSync(iosTemplateDir)) {
    throw new MobileContractError("missing_ios_template", iosTemplateDir);
  }
  if (includeAndroid && !existsSync(androidTemplateDir)) {
    throw new MobileContractError("missing_android_template", androidTemplateDir);
  }

  const iosTemplateDigest = includeIos ? computeTreeDigest(iosTemplateDir) : "none";
  const androidTemplateDigest = includeAndroid ? computeTreeDigest(androidTemplateDir) : "none";

  const outDir = resolve(options.outDir);
  if (existsSync(outDir)) {
    throw new MobileContractError("output_directory_exists", outDir);
  }
  mkdirSync(dirname(outDir), { recursive: true });
  mkdirSync(outDir);

  if (includeIos) {
    emitPlatformTree({
      platform: "ios",
      templateDir: iosTemplateDir,
      outDir,
      tokenFiles: IOS_TOKEN_FILES,
      replacements: {
        "{{PIRATE_IOS_BUNDLE_ID}}": input.ios.bundleId,
        "{{PIRATE_IOS_MARKETING_VERSION}}": input.ios.marketingVersion,
        "{{PIRATE_IOS_BUILD_NUMBER}}": String(input.ios.buildNumber),
        "{{PIRATE_DISPLAY_NAME}}": input.displayName,
        "{{PIRATE_SHORT_NAME}}": input.shortName,
        "{{PIRATE_IOS_TEAM_ID}}": input.ios.teamId ?? "",
      },
    });
    const iosConfig = runtimeConfigFor(input, "ios", iosTemplateDigest);
    writeChecked(
      outDir,
      "ios/PirateCommunityApp/Resources/community-app-config.json",
      JSON.stringify(iosConfig, null, 2) + "\n",
    );
    writeChecked(
      outDir,
      "ios/PirateCommunityApp/Assets.xcassets/AppIcon.appiconset/icon-1024.png",
      iconBytes,
    );
    writeChecked(
      outDir,
      "ios/PirateCommunityAppTests/Fixtures/wire-vectors.json",
      wireVectorsBytes,
    );
  }

  if (includeAndroid) {
    const adaptiveBg = input.branding.adaptiveBackgroundHex ?? input.branding.backgroundHex;
    const originUrl = new URL(input.canonicalOrigin);
    emitPlatformTree({
      platform: "android",
      templateDir: androidTemplateDir,
      outDir,
      tokenFiles: ANDROID_TOKEN_FILES,
      replacements: {
        "{{PIRATE_ANDROID_PROJECT_NAME}}": androidProjectSlug(input.android.applicationId),
        "{{PIRATE_ANDROID_APPLICATION_ID}}": input.android.applicationId,
        "{{PIRATE_ANDROID_VERSION_CODE}}": String(input.android.versionCode),
        "{{PIRATE_ANDROID_VERSION_NAME}}": input.android.versionName,
        "{{PIRATE_DISPLAY_NAME_XML}}": escapeAndroidStringResource(input.displayName),
        "{{PIRATE_SHORT_NAME_XML}}": escapeAndroidStringResource(input.shortName),
        "{{PIRATE_ACCENT_HEX}}": input.branding.accentHex,
        "{{PIRATE_BACKGROUND_HEX}}": input.branding.backgroundHex,
        "{{PIRATE_SURFACE_HEX}}": input.branding.surfaceHex,
        "{{PIRATE_FOREGROUND_HEX}}": input.branding.foregroundHex,
        "{{PIRATE_ADAPTIVE_BACKGROUND_HEX}}": adaptiveBg,
        "{{PIRATE_CALLBACK_HOST}}": originUrl.hostname,
        "{{PIRATE_SIGN_IN_ENABLED}}": input.features.signIn === true ? "true" : "false",
        "{{PIRATE_STUDY_ENABLED}}": input.features.study === true ? "true" : "false",
      },
    });
    if (input.features.signIn === true) {
      writeChecked(
        outDir,
        "android/app/src/debug/AndroidManifest.xml",
        renderDebugCallbackManifest(input.canonicalOrigin, input.features.study === true),
      );
    }
    const androidConfig = runtimeConfigFor(input, "android", androidTemplateDigest);
    writeChecked(
      outDir,
      "android/app/src/main/assets/community-app-config.json",
      JSON.stringify(androidConfig, null, 2) + "\n",
    );
    writeChecked(
      outDir,
      "android/app/src/main/res/drawable-nodpi/ic_launcher_foreground_bitmap.png",
      adaptiveForegroundBytes,
    );
    // Every supported Android version (API 26+) uses the adaptive launcher XML.
    writeChecked(
      outDir,
      "android/app/src/test/resources/wire-vectors.json",
      wireVectorsBytes,
    );
  }

  const files: ScaffoldFileEntry[] = collectTreeFiles(outDir).map((rel) => {
    const bytes = readFileSync(join(outDir, rel));
    return { path: rel, sha256: sha256(bytes), bytes: bytes.byteLength };
  });

  const receipt: MobileScaffoldReceipt = {
    schema: MOBILE_SCAFFOLD_RECEIPT_SCHEMA,
    sourceCommit: input.sourceCommit,
    inputDigest: sha256(inputBytes),
    iosTemplateDigest,
    androidTemplateDigest,
    wireVectorsDigest,
    communityId: input.communityId,
    canonicalOrigin: input.canonicalOrigin,
    iosBundleId: input.ios.bundleId,
    androidApplicationId: input.android.applicationId,
    displayName: input.displayName,
    files,
  };
  writeChecked(outDir, "scaffold-receipt.json", JSON.stringify(receipt, null, 2) + "\n");
  return receipt;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;
const GIT_COMMIT_HEX = /^[0-9a-f]{40}$/;
const BYTES32_HEX = /^0x[0-9a-f]{64}$/;

function isDigestOrNone(value: unknown): value is string {
  return value === "none" || (typeof value === "string" && SHA256_HEX.test(value));
}

export function verifyScaffoldOutput(outDirPath: string): {
  readonly receipt: MobileScaffoldReceipt;
  readonly checkedFiles: number;
} {
  const outDir = resolve(outDirPath);
  const receiptPath = join(outDir, "scaffold-receipt.json");
  if (!existsSync(receiptPath)) {
    throw new MobileContractError("missing_scaffold_receipt", receiptPath);
  }
  let rawReceipt: unknown;
  try {
    rawReceipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  } catch {
    throw new MobileContractError("invalid_scaffold_receipt");
  }
  if (rawReceipt === null || typeof rawReceipt !== "object" || Array.isArray(rawReceipt)) {
    throw new MobileContractError("invalid_scaffold_receipt");
  }
  const receipt = rawReceipt as MobileScaffoldReceipt;
  if (
    receipt.schema !== MOBILE_SCAFFOLD_RECEIPT_SCHEMA ||
    typeof receipt.sourceCommit !== "string" ||
    !GIT_COMMIT_HEX.test(receipt.sourceCommit) ||
    typeof receipt.inputDigest !== "string" ||
    !SHA256_HEX.test(receipt.inputDigest) ||
    !isDigestOrNone(receipt.iosTemplateDigest) ||
    !isDigestOrNone(receipt.androidTemplateDigest) ||
    (receipt.iosTemplateDigest === "none" && receipt.androidTemplateDigest === "none") ||
    typeof receipt.wireVectorsDigest !== "string" ||
    !SHA256_HEX.test(receipt.wireVectorsDigest) ||
    typeof receipt.communityId !== "string" ||
    !BYTES32_HEX.test(receipt.communityId) ||
    typeof receipt.canonicalOrigin !== "string" ||
    !receipt.canonicalOrigin.startsWith("https://") ||
    typeof receipt.iosBundleId !== "string" ||
    !receipt.iosBundleId ||
    typeof receipt.androidApplicationId !== "string" ||
    !receipt.androidApplicationId ||
    typeof receipt.displayName !== "string" ||
    !receipt.displayName ||
    !Array.isArray(receipt.files) ||
    receipt.files.length === 0
  ) {
    throw new MobileContractError("invalid_scaffold_receipt");
  }

  const actualFiles = collectTreeFiles(outDir).filter((rel) => rel !== "scaffold-receipt.json");
  const expectedFiles: string[] = [];
  for (const entry of receipt.files) {
    if (
      !entry ||
      typeof entry.path !== "string" ||
      typeof entry.sha256 !== "string" ||
      !SHA256_HEX.test(entry.sha256) ||
      typeof entry.bytes !== "number" ||
      !Number.isSafeInteger(entry.bytes) ||
      entry.bytes < 0
    ) {
      throw new MobileContractError("invalid_scaffold_receipt");
    }
    expectedFiles.push(entry.path);
  }
  if (
    actualFiles.length !== expectedFiles.length ||
    actualFiles.some((rel, index) => rel !== expectedFiles[index])
  ) {
    throw new MobileContractError("scaffold_file_inventory_mismatch");
  }
  for (const entry of receipt.files) {
    const fullPath = join(outDir, entry.path);
    const bytes = readFileSync(fullPath);
    if (bytes.byteLength !== entry.bytes || sha256(bytes) !== entry.sha256) {
      throw new MobileContractError("scaffold_file_digest_mismatch", entry.path);
    }
    if (EXECUTABLE_OUTPUT_PATHS.has(entry.path)) {
      const mode = lstatSync(fullPath).mode & 0o777;
      if ((mode & 0o111) !== 0o111) {
        throw new MobileContractError("scaffold_file_mode_mismatch", entry.path);
      }
    }
    if (
      (entry.path.endsWith(".xcconfig") ||
        entry.path.endsWith(".kts") ||
        entry.path.endsWith(".xml") ||
        entry.path.endsWith(".json")) &&
      UNREPLACED_TOKEN.test(bytes.toString("utf8"))
    ) {
      throw new MobileContractError("unreplaced_template_token", entry.path);
    }
  }

  const platformChecks: ReadonlyArray<{
    readonly platform: ScaffoldPlatform;
    readonly templateDigest: string;
    readonly configPath: string;
    readonly vectorsPath: string;
    readonly requiredAssets: readonly string[];
  }> = [
    {
      platform: "ios",
      templateDigest: receipt.iosTemplateDigest,
      configPath: "ios/PirateCommunityApp/Resources/community-app-config.json",
      vectorsPath: "ios/PirateCommunityAppTests/Fixtures/wire-vectors.json",
      requiredAssets: [
        "ios/Config/Generated.xcconfig",
        "ios/PirateCommunityApp/PrivacyInfo.xcprivacy",
        "ios/PirateCommunityApp.xcodeproj/xcshareddata/xcschemes/PirateCommunityApp.xcscheme",
        "ios/PirateCommunityApp/Assets.xcassets/AppIcon.appiconset/icon-1024.png",
      ],
    },
    {
      platform: "android",
      templateDigest: receipt.androidTemplateDigest,
      configPath: "android/app/src/main/assets/community-app-config.json",
      vectorsPath: "android/app/src/test/resources/wire-vectors.json",
      requiredAssets: [
        "android/gradlew",
        "android/app/src/main/res/values/generated_branding.xml",
        "android/app/src/debug/res/values/generated_mobile_auth.xml",
        "android/app/src/main/res/drawable-nodpi/ic_launcher_foreground_bitmap.png",
        "android/app/src/main/res/mipmap-anydpi/ic_launcher.xml",
        "android/build-tools.mjs",
      ],
    },
  ];

  for (const check of platformChecks) {
    if (check.templateDigest === "none") continue;
    for (const rel of [check.configPath, check.vectorsPath, ...check.requiredAssets]) {
      if (!existsSync(join(outDir, rel))) {
        throw new MobileContractError("missing_required_platform_file", rel);
      }
    }
    if (check.platform === "ios") {
      const privacyXml = readFileSync(
        join(outDir, "ios/PirateCommunityApp/PrivacyInfo.xcprivacy"),
        "utf8",
      );
      verifySignedOutIosPrivacyManifest(privacyXml);
    }
    const vectorsBytes = readFileSync(join(outDir, check.vectorsPath));
    if (sha256(vectorsBytes) !== receipt.wireVectorsDigest) {
      throw new MobileContractError("wire_vectors_digest_mismatch", check.vectorsPath);
    }
    const cfg = JSON.parse(readFileSync(join(outDir, check.configPath), "utf8")) as MobileAppRuntimeConfig;
    if (
      cfg.schema !== MOBILE_APP_CONFIG_SCHEMA ||
      cfg.communityId !== receipt.communityId ||
      cfg.canonicalOrigin !== receipt.canonicalOrigin ||
      cfg.sourceCommit !== receipt.sourceCommit ||
      cfg.templateDigest !== check.templateDigest ||
      cfg.platform !== check.platform ||
      cfg.appIdentifier !== (check.platform === "ios" ? receipt.iosBundleId : receipt.androidApplicationId) ||
      cfg.displayName !== receipt.displayName ||
      (cfg.downloadUrl !== undefined && (check.platform !== "android" || requireDownloadUrl(cfg.downloadUrl) !== cfg.downloadUrl)) ||
      cfg.features.songsListener !== true
    ) {
      throw new MobileContractError("runtime_config_receipt_mismatch", check.configPath);
    }
    const featureKeys = Object.keys(cfg.features).sort();
    const debugManifestPath = join(outDir, "android/app/src/debug/AndroidManifest.xml");
    const debugAuthResPath = join(outDir, "android/app/src/debug/res/values/generated_mobile_auth.xml");
    if (check.platform === "android" && existsSync(debugAuthResPath)) {
      const actualDebugAuthXml = readFileSync(debugAuthResPath, "utf8");
      const expectedDebugAuthXml = renderDebugMobileAuthXml(
        cfg.canonicalOrigin,
        cfg.features.signIn === true,
        cfg.features.study === true,
      );
      if (actualDebugAuthXml !== expectedDebugAuthXml) {
        throw new MobileContractError(
          "debug_mobile_auth_resources_mismatch",
          "android/app/src/debug/res/values/generated_mobile_auth.xml",
        );
      }
    }
    if (cfg.features.signIn === true) {
      const studyEnabled = cfg.features.study === true;
      const expectedFeatureKeys = studyEnabled
        ? "signIn,songsListener,study"
        : "signIn,songsListener";
      const expectedScopes = studyEnabled
        ? ["session:read", "study:private"]
        : ["session:read"];
      if (
        check.platform !== "android" ||
        featureKeys.join(",") !== expectedFeatureKeys ||
        !cfg.mobileAuth ||
        Object.keys(cfg.mobileAuth).sort().join(",") !== "callbackPath,scopes" ||
        cfg.mobileAuth.callbackPath !== "/mobile/callback" ||
        !Array.isArray(cfg.mobileAuth.scopes) ||
        cfg.mobileAuth.scopes.length !== expectedScopes.length ||
        cfg.mobileAuth.scopes.some((s, i) => s !== expectedScopes[i])
      ) {
        throw new MobileContractError("runtime_config_receipt_mismatch", check.configPath);
      }
      if (!existsSync(debugManifestPath)) {
        throw new MobileContractError("missing_required_platform_file", "android/app/src/debug/AndroidManifest.xml");
      }
      const manifestXml = readFileSync(debugManifestPath, "utf8");
      if (manifestXml !== renderDebugCallbackManifest(cfg.canonicalOrigin, studyEnabled)) {
        throw new MobileContractError("debug_callback_manifest_mismatch", "android/app/src/debug/AndroidManifest.xml");
      }
    } else {
      if (
        featureKeys.join(",") !== "songsListener" ||
        cfg.mobileAuth !== undefined
      ) {
        throw new MobileContractError("runtime_config_receipt_mismatch", check.configPath);
      }
      if (check.platform === "android" && existsSync(debugManifestPath)) {
        throw new MobileContractError("unexpected_debug_callback_manifest", "android/app/src/debug/AndroidManifest.xml");
      }
    }
  }
  return { receipt, checkedFiles: receipt.files.length };
}

function parsePlatformsArg(raw: string | undefined): readonly ScaffoldPlatform[] {
  if (!raw) return ["ios", "android"];
  const parts = raw.split(",").map((part) => part.trim()).filter(Boolean);
  const out: ScaffoldPlatform[] = [];
  for (const part of parts) {
    if (part !== "ios" && part !== "android") {
      throw new MobileContractError("invalid_platforms", part);
    }
    if (!out.includes(part)) out.push(part);
  }
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const command = process.argv[2];
  if (command !== "generate" && command !== "verify") {
    console.error("Usage: scaffold-community-app.ts <generate|verify> [options]");
    process.exit(2);
  }
  const { values } = parseArgs({
    args: process.argv.slice(3),
    options: {
      input: { type: "string" },
      "out-dir": { type: "string" },
      "ios-template": { type: "string" },
      "android-template": { type: "string" },
      vectors: { type: "string" },
      platforms: { type: "string" },
    },
  });
  if (command === "generate") {
    if (!values.input || !values["out-dir"]) {
      console.error("generate requires --input and --out-dir");
      process.exit(2);
    }
    const receipt = scaffoldCommunityApp({
      inputPath: values.input,
      outDir: values["out-dir"],
      ...(values["ios-template"] ? { iosTemplateDir: values["ios-template"] } : {}),
      ...(values["android-template"] ? { androidTemplateDir: values["android-template"] } : {}),
      ...(values.vectors ? { wireVectorsPath: values.vectors } : {}),
      platforms: parsePlatformsArg(values.platforms),
    });
    console.log(JSON.stringify(receipt, null, 2));
  } else {
    if (!values["out-dir"]) {
      console.error("verify requires --out-dir");
      process.exit(2);
    }
    const result = verifyScaffoldOutput(values["out-dir"]);
    console.log(JSON.stringify({ ok: true, checkedFiles: result.checkedFiles, communityId: result.receipt.communityId }, null, 2));
  }
}
