// Stage 1 Pixel 10 Android E2E runner.
// Orchestrates:
//   1. Strict single-device ADB & port/package prechecks
//   2. Real mounted communityApplication HTTPS server on https://listener.test:8443
//   3. Offline project generation + receipt verification
//   4. adb reverse --no-rebind tcp:8443 tcp:8443
//   5. Gradle :app:assembleDebug, :app:testDebugUnitTest, :app:connectedDebugAndroidTest
//      with ONLY e2eCaDerB64 and e2eScenarioB64 instrumentation arguments
//   6. Debug APK badging check, JUnit XML & screenshot archival, host trace verification
//   7. Fail-closed cleanup of reverse port, installed fixture packages, and local processes
//
// Usage:
//   ANDROID_SERIAL=<serial> ANDROID_HOME=<sdk> GRADLE_USER_HOME=<gradle-home> \
//     node mobile/e2e/run-android-stage1.ts --run-dir <new-dir> --seed <seed> [--android-template <dir>] [--offline]

import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import {
  scaffoldCommunityApp,
  verifyScaffoldOutput,
} from "../scripts/scaffold-community-app.ts";
import {
  STAGE1_APPLICATION_ID,
  STAGE1_PORT,
  startStage1MountedServer,
} from "./mounted-listener-server.ts";

const E2E_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(E2E_DIR, "..", "..");
const TEST_PACKAGE = `${STAGE1_APPLICATION_ID}.test`;
const execFileAsync = promisify(execFile);
const REQUIRED_SCREENSHOTS = [
  "listener-01-songs.png",
  "listener-02-detail.png",
  "listener-03-middle.png",
  "listener-04-tail.png",
  "listener-05-retry.png",
  "listener-06-older.png",
  "listener-07-withdrawn.png",
] as const;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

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
    });
  } catch (error) {
    if (allowFailure) return "";
    throw error;
  }
}

function assertSingleOnlineDevice(expectedSerial: string): void {
  const raw = execFileSync("adb", ["devices"], { encoding: "utf8" });
  const lines = raw
    .split(/\r?\n/)
    .slice(1)
    .map((line) => line.trim())
    .filter(Boolean);
  const online = lines
    .map((line) => line.split(/\s+/))
    .filter((parts) => parts.length >= 2 && parts[1] === "device")
    .map((parts) => parts[0]!);
  assert.deepEqual(
    online,
    [expectedSerial],
    `expected sole online ADB device ${expectedSerial}, saw [${online.join(", ")}]`,
  );
}

function assertReversePortFree(serial: string, port: number): void {
  const listed = adb(serial, ["reverse", "--list"]);
  assert.ok(
    !listed.includes(`tcp:${port}`),
    `adb reverse port tcp:${port} is already occupied on ${serial}:\n${listed}`,
  );
}

function listInstalledFixturePackages(serial: string): string[] {
  const out = adb(serial, ["shell", "pm", "list", "packages", STAGE1_APPLICATION_ID]);
  return out
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^package:/, ""))
    .filter((pkg) => pkg === STAGE1_APPLICATION_ID || pkg === TEST_PACKAGE);
}

function uninstallPackageIfPresent(serial: string, pkg: string): void {
  const present = listInstalledFixturePackages(serial);
  if (!present.includes(pkg)) return;
  const out = adb(serial, ["uninstall", pkg]);
  assert.match(out, /Success/i, `failed to uninstall ${pkg}: ${out}`);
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
    ffmpeg: readCmd("ffmpeg", ["-version"]),
    openssl: readCmd("openssl", ["version"]),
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
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function collectInstrumentationScreenshots(outputsDir: string, destDir: string): string[] {
  mkdirSync(destDir, { recursive: true });
  const pngFiles = walkFiles(outputsDir)
    .filter((filePath) => filePath.endsWith(".png"))
    .sort();
  const seen = new Map<string, string>();
  for (const src of pngFiles) {
    const name = basename(src);
    assert.ok(!seen.has(name), `duplicate instrumentation screenshot name ${name}: ${seen.get(name)} vs ${src}`);
    seen.set(name, src);
    const bytes = readFileSync(src);
    assert.ok(
      bytes.byteLength >= 33 && bytes.subarray(0, 8).equals(PNG_SIGNATURE),
      `invalid PNG screenshot ${src}`,
    );
    copyFileSync(src, join(destDir, name));
  }
  for (const required of REQUIRED_SCREENSHOTS) {
    assert.ok(
      seen.has(required),
      `missing required Stage 1 screenshot ${required} under ${outputsDir} (found: [${[...seen.keys()].join(", ")}])`,
    );
  }
  return [...seen.keys()].sort();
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

async function main() {
  const { values } = parseArgs({
    options: {
      "run-dir": { type: "string" },
      seed: { type: "string" },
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
  const seed = values.seed ?? `s1-${Date.now()}`;

  // Pre-flight device safety checks before touching anything.
  assertSingleOnlineDevice(serial);
  assertReversePortFree(serial, STAGE1_PORT);
  const preExisting = listInstalledFixturePackages(serial);
  assert.deepEqual(
    preExisting,
    [],
    `refusing to run because fixture package(s) already installed on ${serial}: ${preExisting.join(", ")}`,
  );

  mkdirSync(runDir, { recursive: true });
  const headCommit = execFileSync("git", ["-C", REPO_ROOT, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const versions = toolVersions(serial);

  let reverseEstablished = false;
  let server: Awaited<ReturnType<typeof startStage1MountedServer>> | undefined;
  let runError: unknown;
  const cleanupErrors: unknown[] = [];

  try {
    server = await startStage1MountedServer({
      runDir,
      seed,
      sourceCommit: headCommit,
    });

    const generatedDir = join(runDir, "generated");
    const receipt = scaffoldCommunityApp({
      inputPath: server.ready.inputPath,
      outDir: generatedDir,
      ...(values["android-template"] ? { androidTemplateDir: resolve(values["android-template"]) } : {}),
      platforms: ["android"],
    });
    const verified = verifyScaffoldOutput(generatedDir);
    assert.equal(verified.checkedFiles, receipt.files.length);

    adb(serial, ["reverse", "--no-rebind", `tcp:${STAGE1_PORT}`, `tcp:${STAGE1_PORT}`]);
    reverseEstablished = true;

    const scenarioB64 = Buffer.from(JSON.stringify(server.ready.scenario), "utf8").toString("base64url");
    const androidDir = join(generatedDir, "android");
    const gradleArgs = [
      "--no-daemon",
      "--max-workers",
      "2",
      "-Pkotlin.compiler.execution.strategy=in-process",
      ...(values.offline ? ["--offline"] : []),
      ":app:assembleDebug",
      ":app:testDebugUnitTest",
      ":app:connectedDebugAndroidTest",
      "-Pandroid.testInstrumentationRunnerArguments.class=club.pirate.community.listener.MountedListenerTest",
      `-Pandroid.testInstrumentationRunnerArguments.e2eCaDerB64=${server.ready.caDerB64}`,
      `-Pandroid.testInstrumentationRunnerArguments.e2eScenarioB64=${scenarioB64}`,
    ];

    const gradleEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ANDROID_SERIAL: serial,
      ANDROID_HOME: androidHome,
      ANDROID_SDK_ROOT: androidHome,
    };

    server.beginJourney();
    await runCommandAsync(join(androidDir, "gradlew"), gradleArgs, {
      cwd: androidDir,
      env: gradleEnv,
      logPath: join(runDir, "gradle.log"),
    });

    // Check debug APK badging & config integrity (async so server stays responsive if still open).
    const { stdout: apkReport } = await execFileAsync(
      process.execPath,
      [join(androidDir, "check-apk.mjs")],
      {
        cwd: androidDir,
        env: gradleEnv,
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024,
      },
    );
    writeFileSync(join(runDir, "debug-apk-report.json"), apkReport, "utf8");

    // Archive JUnit XML reports (unit + connected androidTest) and app-window screenshots
    // from AGP app/build/outputs (connected_android_test_additional_output via additionalTestOutputDir).
    const junitDir = join(runDir, "junit");
    mkdirSync(junitDir, { recursive: true });
    const unitJunit = archiveJunitDir(
      join(androidDir, "app/build/test-results/testDebugUnitTest"),
      join(junitDir, "unit"),
      "unit",
    );
    const connectedJunit = archiveJunitDir(
      join(androidDir, "app/build/outputs/androidTest-results/connected"),
      join(junitDir, "connected"),
      "connected",
    );
    const screenshots = collectInstrumentationScreenshots(
      join(androidDir, "app/build/outputs"),
      join(runDir, "screenshots"),
    );

    // Verify all host-side trace invariants + post-withdrawal audio 404.
    const trace = server.getTrace();
    writeFileSync(join(runDir, "http-trace.json"), JSON.stringify(trace, null, 2) + "\n", "utf8");
    const verifiedJourney = await server.verifyJourneyAndPostWithdrawal();

    const summary = {
      schema: "pirate.android-stage1-e2e-summary/1",
      seed,
      headCommit,
      serial,
      origin: server.ready.origin,
      communityId: server.ready.communityId,
      scenario: server.ready.scenario,
      preflight: server.preflightSummary,
      journeyChecks: verifiedJourney.checks,
      junit: { unit: unitJunit, connected: connectedJunit },
      screenshots,
      toolVersions: versions,
      receiptFiles: receipt.files.length,
    };
    writeFileSync(join(runDir, "summary.json"), JSON.stringify(summary, null, 2) + "\n", "utf8");
    console.log(JSON.stringify(summary, null, 2));
  } catch (error) {
    runError = error;
    if (server) {
      writeFileSync(
        join(runDir, "http-trace.json"),
        JSON.stringify(server.getTrace(), null, 2) + "\n",
        "utf8",
      );
    }
  } finally {
    // Always clean up only our own reverse mapping, fixture packages, and mounted server.
    if (reverseEstablished) {
      try {
        adb(serial, ["reverse", "--remove", `tcp:${STAGE1_PORT}`]);
      } catch (e) {
        cleanupErrors.push(e);
      }
    }
    for (const pkg of [STAGE1_APPLICATION_ID, TEST_PACKAGE]) {
      try {
        uninstallPackageIfPresent(serial, pkg);
      } catch (e) {
        cleanupErrors.push(e);
      }
    }
    if (server) {
      try {
        await server.close();
      } catch (e) {
        cleanupErrors.push(e);
      }
    }
    try {
      assertReversePortFree(serial, STAGE1_PORT);
      assert.deepEqual(listInstalledFixturePackages(serial), [], "fixture packages remained after cleanup");
    } catch (e) {
      cleanupErrors.push(e);
    }
  }

  if (runError) throw runError;
  if (cleanupErrors.length > 0) {
    throw new AggregateError(cleanupErrors, "stage1_cleanup_failed");
  }
}

void main();
