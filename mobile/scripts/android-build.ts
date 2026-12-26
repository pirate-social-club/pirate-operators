import { spawnSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { buildTools } from "../templates/android/build-tools.mjs";

export function doctor() {
  const standard = join(homedir(), process.platform === "darwin" ? "Library/Android/sdk" : "Android/Sdk");
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || (existsSync(standard) ? standard : undefined);
  const issues: string[] = [];
  if (!sdk) issues.push("Set ANDROID_HOME to the Android SDK directory.");
  if (!sdk || !existsSync(join(sdk, "platforms/android-36/android.jar"))) {
    issues.push('Install SDK Platform 36 with sdkmanager "platforms;android-36".');
  }
  if (!sdk || !existsSync(join(sdk, "platform-tools/adb"))) {
    issues.push('Install adb with sdkmanager "platform-tools".');
  }
  if (sdk) {
    process.env.ANDROID_HOME = process.env.ANDROID_SDK_ROOT = resolve(sdk);
    try {
      process.env.PIRATE_ANDROID_BUILD_TOOLS = basename(buildTools(sdk));
    } catch (e) {
      issues.push((e as Error).message);
    }
  }
  if (process.env.JAVA_HOME && !existsSync(join(process.env.JAVA_HOME, "bin/javac"))) {
    issues.push("Set JAVA_HOME to a full JDK directory containing bin/javac.");
  }
  const javac = spawnSync("javac", ["-version"], { encoding: "utf8" });
  const version = /javac (\d+)/.exec(javac.stdout || javac.stderr || "")?.[1];
  if (!version || Number(version) < 17 || Number(version) > 23) {
    issues.push("Install JDK 17 and set JAVA_HOME to it. This Gradle wrapper supports JDK 17 through 23.");
  }
  for (const [tool, flag] of Object.entries({
    java: "-version", jar: "--version", keytool: "-help", jarsigner: "-help", unzip: "-v",
  })) {
    if (spawnSync(tool, [flag], { stdio: "ignore" }).status !== 0) issues.push("Install " + tool + " on PATH.");
  }
  if (issues.length) throw new Error(issues.join("\n") + "\nSee README.md for setup and SDK licenses.");
  console.error("Found Node " + process.versions.node + ", JDK " + version + ", API 36 and Build Tools " +
    process.env.PIRATE_ANDROID_BUILD_TOOLS + " in " + process.env.ANDROID_HOME);
}

export function prepareEnvironment() {
  const password = process.env.PIRATE_SIGNING_STORE_PASSWORD;
  for (const name of Object.keys(process.env)) if (name.startsWith("PIRATE_SIGNING_")) delete process.env[name];
  if (process.env.JAVA_HOME) process.env.PATH = join(process.env.JAVA_HOME, "bin") + delimiter + process.env.PATH;
  return password;
}

async function promptPassword() {
  if (!process.stdin.isTTY) throw new Error("Use a terminal or set PIRATE_SIGNING_STORE_PASSWORD in a protected job.");
  const rl = createInterface({
    input: process.stdin, output: new Writable({ write(_data, _enc, done) { done(); } }),
    terminal: true, historySize: 0,
  });
  const controller = new AbortController();
  rl.once("SIGINT", () => controller.abort());
  rl.once("close", () => controller.abort());
  process.stderr.write("Signing keystore password (hidden): ");
  try {
    return await rl.question("", { signal: controller.signal });
  } finally {
    rl.close();
    process.stderr.write("\n");
  }
}

export async function signingKey(file: string, alias: string, password?: string) {
  const path = resolve(file);
  if (!existsSync(path) || !statSync(path).isFile()) throw new Error("Choose an existing PKCS12 file with --keystore.");
  const secret = password || await promptPassword();
  if (!secret.trim()) throw new Error("The keystore password cannot be blank.");
  const cert = spawnSync("keytool", ["-exportcert", "-storetype", "PKCS12", "-keystore", path,
    "-alias", alias, "-storepass:env", "PIRATE_SIGNING_STORE_PASSWORD"], {
    env: { ...process.env, PIRATE_SIGNING_STORE_PASSWORD: secret }, stdio: ["ignore", "pipe", "pipe"],
  });
  if (cert.status !== 0) throw new Error("Cannot export the public certificate. Check --keystore, --alias and the password.");
  return {
    fingerprint: new X509Certificate(cert.stdout).fingerprint256,
    env: {
      PIRATE_SIGNING_STORE_FILE: path, PIRATE_SIGNING_STORE_PASSWORD: secret,
      PIRATE_SIGNING_KEY_ALIAS: alias, PIRATE_SIGNING_KEY_PASSWORD: secret, PIRATE_SIGNING_STORE_TYPE: "PKCS12",
    },
  };
}

export const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

export function assemble(project: string, result: string, offline: boolean, key?: Awaited<ReturnType<typeof signingKey>>, bundle = false) {
  const cwd = join(project, "android");
  const tasks = key ? [":app:assembleRelease", ...(bundle ? [":app:bundleRelease"] : []), ":app:lintRelease"] : [":app:assembleDebug"];
  console.error(offline ? "Building with the local Gradle cache." : "Running Gradle. The first build downloads the pinned wrapper and dependencies.");
  const gradle = spawnSync("./gradlew", ["--no-daemon", "--no-configuration-cache", "--max-workers", "2",
    "-Pkotlin.compiler.execution.strategy=in-process", ...(offline ? ["--offline"] : []), ...tasks], {
    cwd, encoding: "utf8", env: { ...process.env, ...key?.env }, maxBuffer: 16 * 1024 * 1024,
  });
  if (gradle.status !== 0) {
    const error = String(gradle.error || gradle.stderr || gradle.stdout || gradle.signal);
    const safe = key ? error.replaceAll(key.env.PIRATE_SIGNING_STORE_PASSWORD, "[hidden]") : error;
    throw new Error("Gradle failed. Check SDK licenses and " + (offline ? "the offline cache." : "network access.") +
      "\n" + safe.slice(-3000).trim());
  }
  console.error("Verifying " + (key ? (bundle ? "the signed APK and bundle" : "the signed APK") : "the trial APK") + " against the generated project.");
  const check = spawnSync(process.execPath, ["check-apk.mjs", ...(key ? ["--release", "--signed", ...(bundle ? ["--aab"] : [])] : [])],
    { cwd, encoding: "utf8" });
  if (check.status !== 0) throw new Error("Package check failed. " + (check.stderr || check.error || check.signal));
  const info = JSON.parse(check.stdout);
  if (info.signIn || info.study || (key && (info.signingCertSha256 !== key.fingerprint || (bundle && info.aabSigningCertSha256 !== key.fingerprint)))) {
    throw new Error("Unexpected build features or signing certificate.");
  }
  const outputs = join(cwd, "app/build/outputs");
  const copy = (source: string, dest: string, hash: string) => {
    const path = join(result, dest);
    copyFileSync(join(outputs, source), path);
    if (sha256(path) !== hash) throw new Error(dest + " differs from the verified artifact.");
  };
  if (key) {
    copy("apk/release/app-release.apk", "app-release.apk", info.apkSha256);
    if (bundle) copy("bundle/release/app-release.aab", "app-release.aab", info.aabSha256);
  } else copy("apk/debug/app-debug.apk", "app-test.apk", info.apkSha256);
  return {
    installedPackage: info.package as string, apkSha256: info.apkSha256 as string,
    ...(key ? { signingCertSha256: key.fingerprint } : {}),
    ...(bundle ? { aabSha256: info.aabSha256 as string } : {}),
  };
}
