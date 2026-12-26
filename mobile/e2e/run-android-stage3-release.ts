// Stage 3 Pixel 10 signed release APK + Play Store AAB E2E runner.
// Orchestrates:
//   1. Strict single-device ADB & clean package preflight for club.pirate.e2e.release
//   2. Real mounted communityFetch bootstrap via initCommunityApp() against reserved
//      fixture-only origin https://release.test + 66-file dual-platform scaffold
//   3. Disposable out-of-tree PKCS12 upload keystore (mode 0600, keytool env password flags)
//      and independent public DER certificate SHA-256 capture
//   4. Offline Gradle build: debug + androidTest + signed release APK + signed release AAB + unit tests + release lint
//      (with --no-daemon, --no-configuration-cache, --max-workers 2, in-process Kotlin, and PIRATE_SIGNING_* only on Gradle)
//   5. Verification via check-apk.mjs --release --signed --aab --controls (with signing env vars cleared)
//      confirming signingCertSha256 and aabSigningCertSha256 match the independent fixture certificate
//   6. Immediate disposal of private keystore, pre-install package recheck, then Pixel 10 install +
//      cold launch of the real non-debuggable signed app-release.apk with app-scoped diagnostics
//      (no device-wide logcat clear, no unrelated app crash dumps, strict pkgFlags, dual PID stability,
//      and strict resumed-activity foreground verification or explicit locked/unverified reporting)
//   7. Ownership-verified fail-closed cleanup of only this run's release package, then summary write
//
// Usage:
//   ANDROID_SERIAL=<serial> ANDROID_HOME=<sdk> GRADLE_USER_HOME=<gradle-home> \
//     node mobile/e2e/run-android-stage3-release.ts --run-dir <new-dir> [--android-template <dir>] [--offline]

import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  cpSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { privateKeyToAccount } from "viem/accounts";
import { validateConfig } from "../../packages/community/config-manifest.ts";
import {
  communityFetch,
  type CommunityDependencies,
  type CommunityEnv,
} from "../../services/community-application.ts";
import { firstSong } from "../../services/first-song-profile.ts";
import { communityRuntime } from "../../test/community-runtime.ts";
import { releasePostsFixture } from "../../test/fixtures/release-posts.ts";
import { initCommunityApp } from "../scripts/init-community-app.ts";
import {
  scaffoldCommunityApp,
  verifyScaffoldOutput,
} from "../scripts/scaffold-community-app.ts";

const E2E_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(E2E_DIR, "..", "..");
const execFileAsync = promisify(execFile);

export const STAGE3_APPLICATION_ID = "club.pirate.e2e.release";
export const STAGE3_ORIGIN = "https://release.test";
const SIGNING_ENV_KEYS = [
  "PIRATE_SIGNING_STORE_FILE",
  "PIRATE_SIGNING_STORE_PASSWORD",
  "PIRATE_SIGNING_KEY_ALIAS",
  "PIRATE_SIGNING_KEY_PASSWORD",
  "PIRATE_SIGNING_STORE_TYPE",
] as const;

function stripSigningEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = { ...base };
  for (const key of SIGNING_ENV_KEYS) {
    delete clean[key];
  }
  delete clean.PIRATE_KEYTOOL_PASS;
  return clean;
}

function runCommandAsync(
  command: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; logPath: string },
): Promise<void> {
  return new Promise((resolveDone, rejectDone) => {
    const logStream = createWriteStream(options.logPath, { flags: "w" });
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.pipe(logStream, { end: false });
    child.stderr?.pipe(logStream, { end: false });
    child.once("error", (err) => {
      logStream.end(() => rejectDone(err));
    });
    child.once("close", (code, signal) => {
      logStream.end(() => {
        if (code === 0) {
          resolveDone();
        } else {
          rejectDone(
            new Error(
              `${command} ${args.join(" ")} exited with code=${code ?? "null"} signal=${signal ?? "null"} (see ${options.logPath})`,
            ),
          );
        }
      });
    });
  });
}

function adb(serial: string, args: readonly string[], allowFailure = false): string {
  try {
    return execFileSync("adb", ["-s", serial, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
    });
  } catch (error) {
    if (allowFailure) return "";
    throw error;
  }
}

function assertSingleOnlineDevice(expectedSerial: string): void {
  const raw = execFileSync("adb", ["devices"], { encoding: "utf8" });
  const online = raw
    .split(/\r?\n/)
    .slice(1)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.split(/\s+/))
    .filter((parts) => parts.length >= 2 && parts[1] === "device")
    .map((parts) => parts[0]!);
  assert.deepEqual(
    online,
    [expectedSerial],
    `expected sole online ADB device ${expectedSerial}, saw [${online.join(", ")}]`,
  );
}

function isReleasePackageInstalled(serial: string): boolean {
  const out = adb(serial, ["shell", "pm", "list", "packages", STAGE3_APPLICATION_ID]);
  return out
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^package:/, ""))
    .includes(STAGE3_APPLICATION_ID);
}

function installedBaseApkSha256(serial: string): string | null {
  const pathOut = adb(serial, ["shell", "pm", "path", STAGE3_APPLICATION_ID], true);
  const apkPaths = pathOut
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^package:/, ""))
    .filter(Boolean);
  if (apkPaths.length !== 1) return null;
  const sumOut = adb(serial, ["shell", "sha256sum", apkPaths[0]!], true).trim();
  const digest = sumOut.split(/\s+/)[0]?.toLowerCase() ?? "";
  return /^[0-9a-f]{64}$/.test(digest) ? digest : null;
}

function formatColonHexSha256(bytes: Uint8Array): string {
  const hex = createHash("sha256").update(bytes).digest("hex").toUpperCase();
  return hex.match(/.{2}/g)!.join(":");
}

function toolVersions(serial: string): Record<string, string> {
  const readCmd = (cmd: string, args: readonly string[]) => {
    try {
      return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
        .trim()
        .split(/\r?\n/)[0] ?? "unknown";
    } catch {
      return "unavailable";
    }
  };
  return {
    node: process.version,
    java: readCmd("java", ["--version"]),
    adb: readCmd("adb", ["version"]),
    deviceModel: adb(serial, ["shell", "getprop", "ro.product.model"]).trim(),
    deviceRelease: adb(serial, ["shell", "getprop", "ro.build.version.release"]).trim(),
    deviceSdk: adb(serial, ["shell", "getprop", "ro.build.version.sdk"]).trim(),
    deviceAbi: adb(serial, ["shell", "getprop", "ro.product.cpu.abi"]).trim(),
  };
}

function walkFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function archiveJunitDir(srcDir: string, destDir: string, label: string): string[] {
  assert.ok(existsSync(srcDir), `missing ${label} JUnit output directory: ${srcDir}`);
  cpSync(srcDir, destDir, { recursive: true });
  const xmlFiles = walkFiles(destDir)
    .filter((filePath) => filePath.endsWith(".xml") && statSync(filePath).size > 0)
    .map((filePath) => basename(filePath))
    .sort();
  assert.ok(xmlFiles.length > 0, `expected at least one non-empty ${label} JUnit XML under ${srcDir}`);
  return xmlFiles;
}

function parseResumedActivities(activitiesDump: string): string[] {
  const matches: string[] = [];
  for (const line of activitiesDump.split(/\r?\n/)) {
    if (/\b(?:topResumedActivity|mResumedActivity|ResumedActivity)\b/.test(line)) {
      const comp = line.match(/\b([a-zA-Z0-9_.]+\/[a-zA-Z0-9_.]+)\b/)?.[1];
      if (comp) matches.push(comp);
    }
  }
  return matches;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((done) => setTimeout(done, ms));
}

async function main() {
  const { values } = parseArgs({
    options: {
      "run-dir": { type: "string" },
      "android-template": { type: "string" },
      offline: { type: "boolean" },
    },
  });

  const serial = process.env.ANDROID_SERIAL?.trim();
  assert.ok(serial, "ANDROID_SERIAL must be explicitly set to the designated Pixel serial");
  const androidHome = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  assert.ok(androidHome, "ANDROID_HOME or ANDROID_SDK_ROOT must be set");
  assert.ok(values["run-dir"], "--run-dir is required");
  const runDir = resolve(values["run-dir"]);
  assert.ok(!existsSync(runDir), `run directory must not already exist: ${runDir}`);

  assertSingleOnlineDevice(serial);
  assert.equal(
    isReleasePackageInstalled(serial),
    false,
    `refusing to run because ${STAGE3_APPLICATION_ID} is already installed on ${serial}`,
  );

  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  chmodSync(runDir, 0o700);
  const signingDir = join(runDir, "signing");
  mkdirSync(signingDir, { recursive: true, mode: 0o700 });
  chmodSync(signingDir, 0o700);

  const headCommit = execFileSync("git", ["-C", REPO_ROOT, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const versions = toolVersions(serial);
  const cleanEnv: NodeJS.ProcessEnv = {
    ...stripSigningEnv(process.env),
    ANDROID_SERIAL: serial,
    ANDROID_HOME: androidHome,
    ANDROID_SDK_ROOT: androidHome,
  };

  let runtime: Awaited<ReturnType<typeof communityRuntime>> | undefined;
  let installAttempted = false;
  let checkedApkSha256: string | null = null;
  let pendingSummary: Record<string, unknown> | null = null;
  let runError: unknown;
  const cleanupErrors: unknown[] = [];

  try {
    // 1. Mount real communityFetch against reserved https://release.test and run initCommunityApp.
    runtime = await communityRuntime();
    const publisher = privateKeyToAccount(`0x${"34".repeat(32)}`);
    const deploymentDoc = JSON.parse(
      await readFile(
        new URL("../../docs/deployments/first-song-managed-20261105.configuration.json", import.meta.url),
        "utf8",
      ),
    );
    const config = validateConfig({
      ...deploymentDoc.configuration,
      publisher: publisher.address.toLowerCase(),
      app: { ...deploymentDoc.configuration.app, origin: STAGE3_ORIGIN },
      feed: { ...deploymentDoc.configuration.feed, endpoint: `${STAGE3_ORIGIN}/api/feed` },
    });
    const posts = releasePostsFixture(publisher, config);
    const env = {
      DB: runtime.db,
      MEDIA: runtime.media,
      JOBS: { send: async () => {} },
      ASSETS: { fetch: async () => new Response("asset") },
      COMMUNITY_NAME: "Release Harbor Radio",
      PUBLIC_REPORT_URL: `${STAGE3_ORIGIN}/report`,
      PLAN_ID: firstSong.planId,
      APPLICATION_PROFILE_HASH: `0x${"a".repeat(64)}`,
      CREATOR_PROFILE_HASH: `0x${"b".repeat(64)}`,
    } as unknown as CommunityEnv;
    const ports: CommunityDependencies = {
      deployment: { ...firstSong, origin: STAGE3_ORIGIN },
      configuration: async () => config,
      publicReads: { client: posts.client, profile: posts.profile },
      verifyLogin: async () => false,
      creatorHealth: async () => false,
    };
    const mountedFetch = (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      communityFetch(new Request(String(input), init), env, ports);

    const inputDir = join(runDir, "input");
    const generatedDir = join(runDir, "generated");
    const initResult = await initCommunityApp({
      origin: STAGE3_ORIGIN,
      outDir: inputDir,
      androidApplicationId: STAGE3_APPLICATION_ID,
      iosBundleId: STAGE3_APPLICATION_ID,
      sourceCommit: headCommit,
      fetchImpl: mountedFetch as typeof fetch,
    });
    assert.equal(initResult.iconSource, "fetched_png");
    assert.equal(initResult.input.features.signIn, undefined);

    const receipt = scaffoldCommunityApp({
      inputPath: initResult.inputPath,
      outDir: generatedDir,
      ...(values["android-template"]
        ? { androidTemplateDir: resolve(values["android-template"]) }
        : {}),
    });
    const verifiedScaffold = verifyScaffoldOutput(generatedDir);
    assert.equal(verifiedScaffold.checkedFiles, receipt.files.length);

    // 2. Create disposable out-of-tree PKCS12 upload keystore via keytool env password flags.
    const keystorePath = join(signingDir, "upload.p12");
    const keyAlias = "upload";
    const storePassword = randomBytes(24).toString("hex");
    const keytoolEnv: NodeJS.ProcessEnv = {
      ...cleanEnv,
      PIRATE_KEYTOOL_PASS: storePassword,
    };

    execFileSync(
      "keytool",
      [
        "-genkeypair",
        "-noprompt",
        "-storetype",
        "PKCS12",
        "-keystore",
        keystorePath,
        "-alias",
        keyAlias,
        "-keyalg",
        "RSA",
        "-keysize",
        "2048",
        "-validity",
        "30",
        "-dname",
        "CN=Pirate Stage3 Release Fixture, O=Pirate E2E, C=US",
        "-storepass:env",
        "PIRATE_KEYTOOL_PASS",
        "-keypass:env",
        "PIRATE_KEYTOOL_PASS",
      ],
      { env: keytoolEnv, stdio: ["ignore", "pipe", "pipe"] },
    );
    chmodSync(keystorePath, 0o600);

    // Capture the public signing certificate independently before building/discarding the store.
    const publicCertDerPath = join(runDir, "upload-cert.der");
    execFileSync(
      "keytool",
      [
        "-exportcert",
        "-storetype",
        "PKCS12",
        "-keystore",
        keystorePath,
        "-alias",
        keyAlias,
        "-storepass:env",
        "PIRATE_KEYTOOL_PASS",
        "-file",
        publicCertDerPath,
      ],
      { env: keytoolEnv, stdio: ["ignore", "pipe", "pipe"] },
    );
    const expectedCertSha256 = formatColonHexSha256(readFileSync(publicCertDerPath));

    // 3. Build signed release APK + signed Play Store AAB + debug/androidTest controls + unit tests + release lint.
    const androidDir = join(generatedDir, "android");
    const gradleArgs = [
      "--no-daemon",
      "--no-configuration-cache",
      "--max-workers",
      "2",
      "-Pkotlin.compiler.execution.strategy=in-process",
      ...(values.offline ? ["--offline"] : []),
      ":app:assembleDebug",
      ":app:assembleDebugAndroidTest",
      ":app:assembleRelease",
      ":app:bundleRelease",
      ":app:testDebugUnitTest",
      ":app:lintRelease",
    ];
    const signingGradleEnv: NodeJS.ProcessEnv = {
      ...cleanEnv,
      PIRATE_SIGNING_STORE_FILE: keystorePath,
      PIRATE_SIGNING_STORE_PASSWORD: storePassword,
      PIRATE_SIGNING_KEY_ALIAS: keyAlias,
      PIRATE_SIGNING_KEY_PASSWORD: storePassword,
    };

    await runCommandAsync(join(androidDir, "gradlew"), gradleArgs, {
      cwd: androidDir,
      env: signingGradleEnv,
      logPath: join(runDir, "gradle-signed.log"),
    });

    // Discard the disposable private keystore immediately after Gradle exits.
    rmSync(signingDir, { recursive: true, force: true });

    // 4. Verify signed release APK + signed Play Store AAB + positive controls with NO signing env vars.
    const { stdout: releaseReportRaw } = await execFileAsync(
      process.execPath,
      [join(androidDir, "check-apk.mjs"), "--release", "--signed", "--aab", "--controls"],
      {
        cwd: androidDir,
        env: cleanEnv,
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024,
      },
    );
    writeFileSync(join(runDir, "release-signed-report.json"), releaseReportRaw, "utf8");
    const releaseReport = JSON.parse(releaseReportRaw) as {
      package: string;
      signIn: boolean;
      apkSha256: string;
      aabSha256: string;
      signingCertSha256: string;
      aabSigningCertSha256: string;
      assetLinksStatement: {
        relation: string[];
        target: {
          namespace: string;
          package_name: string;
          sha256_cert_fingerprints: string[];
        };
      };
      release: {
        dexClasses: number;
        aabDexClasses: number;
        controls: boolean;
      };
    };

    assert.equal(releaseReport.package, STAGE3_APPLICATION_ID);
    assert.equal(releaseReport.signIn, false);
    assert.equal(releaseReport.signingCertSha256, expectedCertSha256);
    assert.equal(releaseReport.aabSigningCertSha256, expectedCertSha256);
    assert.match(releaseReport.apkSha256, /^[0-9a-f]{64}$/);
    assert.match(releaseReport.aabSha256, /^[0-9a-f]{64}$/);
    assert.equal(releaseReport.release.controls, true);
    assert.ok(releaseReport.release.dexClasses > 0);
    assert.ok(releaseReport.release.aabDexClasses > 0);
    assert.deepEqual(releaseReport.assetLinksStatement, {
      relation: ["delegate_permission/common.handle_all_urls"],
      target: {
        namespace: "android_app",
        package_name: STAGE3_APPLICATION_ID,
        sha256_cert_fingerprints: [expectedCertSha256],
      },
    });
    checkedApkSha256 = releaseReport.apkSha256;

    const unitJunit = archiveJunitDir(
      join(androidDir, "app/build/test-results/testDebugUnitTest"),
      join(runDir, "junit/unit"),
      "unit",
    );

    // 5. Recheck clean package state immediately before install; never clear shared logcat.
    const signedApkPath = join(androidDir, "app/build/outputs/apk/release/app-release.apk");
    assert.ok(existsSync(signedApkPath), `missing signed release APK: ${signedApkPath}`);
    assert.equal(
      isReleasePackageInstalled(serial),
      false,
      `refusing to install because ${STAGE3_APPLICATION_ID} appeared on ${serial} during the build`,
    );

    const rawDeviceSince = adb(serial, ["shell", "date", "+%m-%dT%H:%M:%S.000"]).trim();
    assert.match(rawDeviceSince, /^\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}$/);
    const deviceSince = rawDeviceSince.replace("T", " ");

    installAttempted = true;
    const installOut = adb(serial, ["install", "--no-incremental", signedApkPath]);
    assert.match(installOut, /Success/i, `signed release APK install failed: ${installOut}`);

    const installedSha = installedBaseApkSha256(serial);
    assert.equal(
      installedSha,
      checkedApkSha256,
      `installed base APK SHA-256 ${installedSha ?? "missing"} did not match verified ${checkedApkSha256}`,
    );

    const pkgDump = adb(serial, ["shell", "dumpsys", "package", STAGE3_APPLICATION_ID]);
    assert.ok(pkgDump.includes(`Package [${STAGE3_APPLICATION_ID}]`), "installed release package missing from dumpsys");
    const flagsMatch = pkgDump.match(/pkgFlags=\[([^\]]+)\]/);
    assert.ok(flagsMatch?.[1], "failed to parse non-empty pkgFlags from dumpsys package");
    const flagsLine = flagsMatch[0];
    assert.ok(!flagsMatch[1].includes("DEBUGGABLE"), `installed release APK is unexpectedly debuggable: ${flagsLine}`);
    assert.ok(!flagsMatch[1].includes("TEST_ONLY"), `installed release APK is unexpectedly testOnly: ${flagsLine}`);
    assert.match(pkgDump, /\bversionCode=1\b/, "expected versionCode=1 in installed package");
    assert.match(pkgDump, /\bversionName=1\.0\.0\b/, "expected versionName=1.0.0 in installed package");

    const activityComponent = `${STAGE3_APPLICATION_ID}/club.pirate.community.listener.MainActivity`;
    const launchOut = adb(serial, ["shell", "am", "start", "-W", "-S", "-n", activityComponent]);
    assert.match(launchOut, /Status:\s*ok/i, `cold launch failed: ${launchOut}`);
    assert.ok(launchOut.includes(activityComponent), `unexpected launched activity: ${launchOut}`);

    const pidInitial = adb(serial, ["shell", "pidof", STAGE3_APPLICATION_ID]).trim();
    assert.match(pidInitial, /^\d+$/, `signed release process did not start cleanly: "${pidInitial}"`);

    await sleep(2500);
    const pidAfter2500ms = adb(serial, ["shell", "pidof", STAGE3_APPLICATION_ID]).trim();
    assert.match(pidAfter2500ms, /^\d+$/, `signed release process exited during observation: "${pidAfter2500ms}"`);
    assert.equal(
      pidAfter2500ms,
      pidInitial,
      `signed release process restarted during observation (${pidInitial} -> ${pidAfter2500ms})`,
    );

    const activitiesDump = adb(serial, ["shell", "dumpsys", "activity", "activities"]);
    const windowDump = adb(serial, ["shell", "dumpsys", "window", "policy"]);
    const keyguardLocked =
      /KeyguardServiceDelegate[\s\S]{0,160}\bshowing=true\b|isStatusBarKeyguard=true|mShowingLockscreen=true|keyguardShowing=true/i.test(
        windowDump,
      ) || /\bmSleeping=true\b/.test(activitiesDump);
    const resumedActivities = parseResumedActivities(activitiesDump);
    const resumedActivityMatches = resumedActivities.includes(activityComponent);
    const foregroundVerified = !keyguardLocked && resumedActivityMatches;
    if (!keyguardLocked) {
      assert.ok(
        foregroundVerified,
        `expected ${activityComponent} as current resumed activity while unlocked; saw [${resumedActivities.join(", ")}]`,
      );
    }

    // Fail-closed, PID-scoped crash & AndroidRuntime diagnostics only (never touches other apps' logs).
    const pidCrashRaw = adb(
      serial,
      ["logcat", "-d", "-b", "crash", "-T", deviceSince, `--pid=${pidInitial}`],
    );
    const appCrashLines = pidCrashRaw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("---------"));
    const pidErrorsRaw = adb(
      serial,
      ["logcat", "-d", "-T", deviceSince, `--pid=${pidInitial}`, "AndroidRuntime:E", "*:S"],
    );
    const appRuntimeErrorLines = pidErrorsRaw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("---------"));
    assert.equal(
      appCrashLines.length,
      0,
      `fatal crash observed for PID ${pidInitial}: ${appCrashLines.slice(0, 6).join(" | ")}`,
    );
    assert.equal(
      appRuntimeErrorLines.length,
      0,
      `AndroidRuntime errors observed for PID ${pidInitial}: ${appRuntimeErrorLines.slice(0, 6).join(" | ")}`,
    );

    const deviceLaunch = {
      installedPackage: STAGE3_APPLICATION_ID,
      installedApkSha256Verified: true,
      pkgFlags: flagsLine,
      activityComponent,
      launchOutput: launchOut.trim(),
      pidInitial: Number(pidInitial),
      pidAfter2500ms: Number(pidAfter2500ms),
      pidStableAcross2500ms: true,
      keyguardLocked,
      resumedActivityMatches,
      foregroundVerified,
      ...(foregroundVerified
        ? {}
        : {
            foregroundUnverifiedReason:
              "device keyguard locked; non-debuggable cold launch and stable PID verified, foreground focus unverified while locked",
          }),
      screenshotCaptured: false,
      screenshotSkippedReason: keyguardLocked
        ? "device keyguard locked; omitted screencap to keep captures strictly app-scoped"
        : "not captured; startup verified via dumpsys and app-scoped logcat",
      deviceSince,
      appScopedCrashLines: appCrashLines.length,
      appScopedRuntimeErrorLines: appRuntimeErrorLines.length,
      networkPlaybackVerified: false,
      realAppLinksVerified: false,
      playStoreAcceptanceVerified: false,
    };
    writeFileSync(join(runDir, "device-launch.json"), JSON.stringify(deviceLaunch, null, 2) + "\n", "utf8");

    pendingSummary = {
      schema: "pirate.android-stage3-release-e2e-summary/1",
      headCommit,
      serial,
      origin: STAGE3_ORIGIN,
      communityId: initResult.input.communityId,
      applicationId: STAGE3_APPLICATION_ID,
      iconSource: initResult.iconSource,
      receiptFiles: receipt.files.length,
      expectedCertSha256,
      releaseReport,
      junit: { unit: unitJunit },
      deviceLaunch,
      toolVersions: versions,
    };
  } catch (error) {
    runError = error;
  } finally {
    try {
      rmSync(signingDir, { recursive: true, force: true });
    } catch (e) {
      cleanupErrors.push(e);
    }

    // Guarded single-path cleanup: recheck exact installed APK digest immediately before any uninstall.
    if (installAttempted) {
      try {
        if (isReleasePackageInstalled(serial)) {
          const installedSha = installedBaseApkSha256(serial);
          if (checkedApkSha256 && installedSha === checkedApkSha256) {
            const out = adb(serial, ["uninstall", STAGE3_APPLICATION_ID]);
            assert.match(out, /Success/i, `failed to uninstall ${STAGE3_APPLICATION_ID}: ${out}`);
            assert.equal(
              isReleasePackageInstalled(serial),
              false,
              "Stage 3 release fixture package remained installed after cleanup",
            );
          } else {
            cleanupErrors.push(
              new Error(
                `refusing to uninstall ${STAGE3_APPLICATION_ID}: installed SHA-256 ${installedSha ?? "unknown"} != checked ${checkedApkSha256 ?? "none"}`,
              ),
            );
          }
        }
      } catch (e) {
        cleanupErrors.push(e);
      }
    }

    if (runtime) {
      try {
        await runtime.dispose();
      } catch (e) {
        cleanupErrors.push(e);
      }
    }

    try {
      assert.equal(existsSync(signingDir), false, "disposable signing directory remained after cleanup");
    } catch (e) {
      cleanupErrors.push(e);
    }
  }

  if (runError && cleanupErrors.length > 0) {
    throw new AggregateError([runError, ...cleanupErrors], "stage3_run_and_cleanup_failed");
  }
  if (runError) throw runError;
  if (cleanupErrors.length > 0) {
    throw new AggregateError(cleanupErrors, "stage3_cleanup_failed");
  }
  assert.ok(pendingSummary, "missing Stage 3 summary");
  const finalSummary = { ...pendingSummary, cleanupVerified: true };
  writeFileSync(join(runDir, "summary.json"), JSON.stringify(finalSummary, null, 2) + "\n", "utf8");
  console.log(JSON.stringify(finalSummary, null, 2));
}

void main();
