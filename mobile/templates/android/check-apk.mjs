// Run in a generated Android project after assembling the selected variant.
import { strict as assert } from "node:assert";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { buildTools } from "./build-tools.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
assert.ok(sdk, "Set ANDROID_HOME to the local Android SDK.");
const tools = buildTools(sdk);
const outputs = join(root, "app/build/outputs/apk");
const args = process.argv.slice(2);
const release = args.includes("--release");
const controls = args.includes("--controls");
const signed = args.includes("--signed");
const standalone = args.includes("--aab-only");
const bundle = standalone || args.includes("--aab");
assert.ok(!standalone || (!args.includes("--aab") && !controls), "Use --aab-only without --aab or --controls");
assert.ok(args.every(arg => ["--release", "--signed", "--aab", "--aab-only", "--controls"].includes(arg)) &&
    new Set(args).size === args.length && (release || args.length === 0),
    "Usage: node check-apk.mjs [--release [--signed] [--aab | --aab-only] [--controls]]");
const releaseName = signed ? "release/app-release.apk" : "release/app-release-unsigned.apk";
const apk = join(outputs, release ? releaseName : "debug/app-debug.apk");
const aab = join(outputs, "../bundle/release/app-release.aab");
const runtime = "assets/community-app-config.json";
const source = readFileSync(join(root, "app/src/main", runtime));
const config = JSON.parse(source);
const receipt = JSON.parse(readFileSync(join(root, "../scaffold-receipt.json"), "utf8"));
const sha = data => createHash("sha256").update(data).digest("hex");
assert.equal(config.schema, "pirate.mobile-app-config/1");
assert.equal(config.platform, "android");
const signIn = config.features?.signIn === true;
const study = config.features?.study === true;
assert.ok(!study || signIn, "Study requires signIn.");
assert.ok(!release || (!signIn && !study), "Sign-in and Study are debug-only. Generate a signed-out release input.");
assert.deepEqual(
    config.features,
    study
        ? { songsListener: true, signIn: true, study: true }
        : signIn
            ? { songsListener: true, signIn: true }
            : { songsListener: true },
);
assert.deepEqual(
    config.mobileAuth,
    study
        ? { callbackPath: "/mobile/callback", scopes: ["session:read", "study:private"] }
        : signIn
            ? { callbackPath: "/mobile/callback", scopes: ["session:read"] }
            : undefined,
);
if (!standalone) assert.deepEqual(execFileSync("unzip", ["-p", apk, runtime]), source, "Bundled configuration differs");
assert.equal(config.appIdentifier, receipt.androidApplicationId);
assert.equal(config.templateDigest, receipt.androidTemplateDigest);
for (const key of ["communityId", "canonicalOrigin", "sourceCommit", "displayName"]) {
    assert.equal(config[key], receipt[key], key);
}
assert.equal(sha(source), receipt.files.find(f => f.path === "android/app/src/main/" + runtime)?.sha256);
const vectors = readFileSync(join(root, "app/src/test/resources/wire-vectors.json"));
assert.equal(sha(vectors), receipt.wireVectorsDigest);

function decodeLabel(value) {
    return value?.replaceAll("\\'", "'");
}

function checkIdentity(path) {
    const report = dump("badging", path);
    assert.match(report, /^sdkVersion:'26'$/m, "Expected min SDK 26");
    assert.match(report, /^targetSdkVersion:'36'$/m, "Expected target SDK 36");
    assert.equal(report.match(/^package: name='([^']+)'/m)?.[1], config.appIdentifier);
    assert.equal(report.match(/versionCode='([0-9]+)'/)?.[1], String(config.version.code));
    assert.equal(report.match(/versionName='([^']+)'/)?.[1], config.version.name);
    assert.match(report, /^launchable-activity: name='club\.pirate\.community\.listener\.MainActivity'/m);
    assert.match(report, /^uses-permission: name='android\.permission\.INTERNET'/m);
    assert.doesNotMatch(report, /android\.permission\.(CAMERA|READ_MEDIA_AUDIO|WRITE_EXTERNAL_STORAGE)/);
    if (!release && study) {
        assert.match(report, /^uses-permission: name='android\.permission\.RECORD_AUDIO'/m);
    } else {
        assert.doesNotMatch(report, /android\.permission\.RECORD_AUDIO/);
    }
    assert.equal(decodeLabel(report.match(/^application-label:'(.*)'$/m)?.[1]), config.displayName);
    assert.equal(decodeLabel(report.match(/^launchable-activity: .*? label='(.*)' icon=/m)?.[1]), config.shortName);
}

// Inspect class definitions to avoid matching incidental references in dependencies.
// dexdump reads the multidex APK in one pass. Check the inventory against the ZIP.
async function classInventory(path, files = entries(path)) {
    const dex = files.filter(f => f.endsWith(".dex")).sort();
    assert.ok(dex.length > 0, "Missing DEX");
    const opened = [];
    const classes = new Set();
    const dump = spawn(join(tools, "dexdump"), ["-n", path], { stdio: ["ignore", "pipe", "inherit"] });
    const finished = once(dump, "close");
    const lines = createInterface({ input: dump.stdout });
    lines.on("line", line => {
        const name = line.match(/^  Class descriptor\s*: 'L([^;]+);'/)?.[1];
        if (name) classes.add(name);
        const file = line.match(/^Opened '.*:(classes\d*\.dex)', DEX version /)?.[1];
        if (file) opened.push(file);
    });
    assert.equal((await finished)[0], 0, "dexdump failed");
    assert.deepEqual(opened.sort(), dex, "Incomplete DEX inspection");
    assert.ok(classes.size > 0, "No class definitions decoded");
    return classes;
}

function entries(path) {
    return execFileSync("unzip", ["-Z1", path], { encoding: "utf8" }).trimEnd().split("\n");
}

const app = "club/pirate/community/listener/";
function debugOnly(name) {
    return /^(androidx\/(browser\/|test\/|compose\/ui\/test\/)|org\/(junit|robolectric)\/|junit\/)/.test(name) ||
        (name.startsWith(app) && [
            /^(DebugTransport|MountedListenerTest|ListenerFixture|ListenerScreenTest|Mobile|AccountState|Pending|Grant|Tokens|Member|InvalidAccess|InvalidGrant|Mutation|AndroidStudyAudioRecorder|StudyJsonBody|StudyAudioBody)/,
            /^(OfflinePreview|PreviewJournal|HarborSession|DemoScreenState|DailyProgress|KaraokeTake)/,
        ].some(pattern => pattern.test(name.slice(app.length))));
}

const dump = (...args) => execFileSync(join(tools, "aapt"), ["dump", ...args], {
    encoding: "utf8", maxBuffer: 16 * 1024 * 1024
});

if (!standalone) checkIdentity(apk);
const manifest = standalone ? "" : dump("xmltree", apk, "AndroidManifest.xml");
const resources = standalone ? "" : dump("--values", "resources", apk);
const callback = "club.pirate.community.listener.MobileCallbackActivity";
assert.equal(manifest.includes(callback), signIn, "Unexpected callback registration");
if (signIn) {
    const origin = new URL(config.canonicalOrigin);
    const activities = manifest.split(/(?=E: activity \(line=)/).filter(block => block.includes(callback));
    assert.equal(activities.length, 1);
    const entry = activities[0].split(/E: (provider|receiver|service|activity-alias) /)[0];
    assert.match(entry, /android:exported\([^)]*\)=\(type 0x12\)0xffffffff/);
    assert.match(entry, /android:autoVerify\([^)]*\)=\(type 0x12\)0xffffffff/);
    assert.equal(entry.match(/E: intent-filter /g)?.length, 1);
    assert.equal(entry.match(/E: data /g)?.length, 1);
    for (const name of ["android.intent.action.VIEW", "android.intent.category.DEFAULT", "android.intent.category.BROWSABLE"]) {
        assert.ok(entry.includes('="' + name + '"'), "Missing callback intent " + name);
    }
    assert.match(entry, /android:scheme\([^)]*\)="https"/);
    assert.match(entry, /android:path\([^)]*\)="\/mobile\/callback"/);
    assert.equal(entry.match(/android:port\([^)]*\)="([^"]+)"/)?.[1] ?? "", origin.port);
    const hostId = entry.match(/android:host\([^)]*\)=@(0x[0-9a-f]+)/)?.[1];
    const flagId = entry.match(/android:enabled\([^)]*\)=@(0x[0-9a-f]+)/)?.[1];
    assert.ok(hostId && flagId, "Missing compiled callback resources");
    const values = resources.split(/\n +resource /);
    const host = values.find(value => value.startsWith(hostId + " ") && value.includes(":string/pirate_callback_host:"));
    assert.equal(host?.match(/\(string(?:8|16)\) "([^"]+)"/)?.[1], origin.hostname);
    const enabled = values.find(value => value.startsWith(flagId + " ") && value.includes(":bool/pirate_sign_in_enabled:"));
    assert.ok(enabled?.includes("d=0xffffffff"), "Disabled callback");
}

function checkReleaseManifest(manifest, resources) {
    assert.ok(!manifest.includes(callback), "Release callback registration");
    assert.doesNotMatch(resources, /:(?:string\/pirate_callback_host|bool\/pirate_sign_in_enabled|bool\/pirate_study_enabled)\b/,
        "Release contains debug callback resources");
    assert.doesNotMatch(manifest, /android\.intent\.(action\.VIEW|category\.BROWSABLE)|\/mobile\/callback/);
    assert.doesNotMatch(manifest, /E: instrumentation\b|android:networkSecurityConfig\b/);
    assert.match(manifest, /android:usesCleartextTraffic\([^)]*\)=\(type 0x12\)0x0\b/);
    for (const line of manifest.split("\n")) {
        if (/android:(debuggable|testOnly)\b/.test(line)) assert.match(line, /\(type 0x12\)0x0\b/);
    }
    const permissionNames = [...manifest.matchAll(/E: uses-permission\b([^\n]*\n[^\n]*)/g)].map(([, block]) =>
        block.match(/^ \(line=\d+\)\n +A: android:name\([^)]*\)="([^"]+)"/)?.[1]);
    assert.deepEqual(permissionNames.sort(), [
        "android.permission.ACCESS_NETWORK_STATE", "android.permission.FOREGROUND_SERVICE",
        "android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK", "android.permission.INTERNET",
        "android.permission.WAKE_LOCK", config.appIdentifier + ".DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION"
    ].sort(), "Unexpected release permissions");
    assert.doesNotMatch(manifest, /android:maxSdkVersion\b/);
    const components = [...manifest.matchAll(/E: (activity(?:-alias)?|service|provider|receiver) \(line=\d+\)([\s\S]*?)(?=\n\s*E:|$)/g)];
    const names = components.map(([, kind, attrs]) => kind + ":" + attrs.match(/android:name\([^)]*\)="([^"]+)"/)?.[1]);
    assert.deepEqual(names.sort(), [
        "activity:club.pirate.community.listener.MainActivity",
        "provider:androidx.startup.InitializationProvider",
        "receiver:androidx.profileinstaller.ProfileInstallReceiver",
        "service:club.pirate.community.listener.PlaybackService"
    ], "Unexpected release component");
    const service = components.find(([, kind]) => kind === "service")[2];
    assert.match(service, /android:exported\([^)]*\)=\(type 0x12\)0x0\b/, "Playback service must be private");
    assert.match(service, /android:foregroundServiceType\([^)]*\)=\(type 0x1[01]\)0x2\b/, "Expected only mediaPlayback");
    assert.doesNotMatch(service, /android:(enabled|process|permission|isolatedProcess|stopWithTask)\b/);
    const block = manifest.split(/\n(?= +E: (?:activity(?:-alias)?|service|provider|receiver) )/)
        .find(part => /^ +E: service /.test(part));
    assert.deepEqual([...block.matchAll(/E: ([\w-]+) /g)].map(m => m[1]), ["service", "intent-filter", "action"]);
    assert.match(block, /E: action [^\n]*\n +A: android:name\([^)]*\)="androidx\.media3\.session\.MediaSessionService"/);
    assert.doesNotMatch(resources, /:raw\/|:xml\/(?!data_extraction_rules\b)|:.*\/(?:e2e_|test_ca|debug_ca|network_security_config)/);
}

function checkArchive(files, isBundle) {
    assert.equal(files.length, new Set(files).size, "Duplicate archive entry");
    const assets = [runtime, "assets/dexopt/baseline.prof", "assets/dexopt/baseline.profm"];
    for (const file of files) {
        assert.doesNotMatch(file, /(^\/|\\|\/\/|(?:^|\/)\.{1,2}(?:\/|$)|[\r\n])/);
        assert.doesNotMatch(file, /\.(pem|crt|cer|der|bks|jks|keystore|p12|pfx|pkcs12|key)$/i);
        if (isBundle) {
            assert.match(file, /^(BundleConfig\.pb$|BUNDLE-METADATA\/|META-INF\/|base\/)/, "Unexpected bundle module");
            if (file.startsWith("base/dex/") || /\.dex$/i.test(file)) {
                assert.match(file, /^base\/dex\/classes\d*\.dex$/);
            }
            assert.doesNotMatch(file, /^base\/root\/(?:assets\/|res\/|AndroidManifest\.xml$)/);
            if (file.startsWith("base/manifest/")) assert.equal(file, "base/manifest/AndroidManifest.xml");
            if (file.startsWith("base/res/xml")) assert.equal(file, "base/res/xml/data_extraction_rules.xml");
        }
        const path = isBundle ? file.replace(/^base\/(?:root\/)?/, "") : file;
        assert.doesNotMatch(path, /^res\/raw|^META-INF\/androidx\.test/i);
        if (path.startsWith("assets/")) assert.ok(assets.includes(path), file);
    }
}

// BundleConfig.pb uses bundletool's config.proto. Read a singular varint or
// submessage, skipping unrelated fields. Reject missing and ambiguous settings.
function field(bytes, number, wire) {
    let i = 0, result;
    function uint() {
        let n = 0;
        for (let shift = 0; shift <= 28; shift += 7) {
            assert.ok(i < bytes.length, "Truncated BundleConfig");
            const b = bytes[i++];
            n += (b & 127) * 2 ** shift;
            if (b < 128) return n;
        }
        assert.fail("Oversized BundleConfig integer");
    }
    while (i < bytes.length) {
        const tag = uint(), type = tag % 8;
        let value;
        if (type === 0) value = uint();
        else {
            assert.ok([1, 2, 5].includes(type), "Unexpected BundleConfig encoding");
            const size = type === 2 ? uint() : type === 1 ? 8 : 4;
            assert.ok(i + size <= bytes.length, "Truncated BundleConfig field");
            value = bytes.subarray(i, i + size);
            i += size;
        }
        if (Math.floor(tag / 8) === number) {
            assert.ok(type === wire && result === undefined, "Invalid BundleConfig field");
            result = value;
        }
    }
    assert.notEqual(result, undefined, "Missing BundleConfig field " + number);
    return result;
}

function checkNative(path, files, prefix = "") {
    const libs = new Map();
    for (const name of files.filter(f => f.endsWith(".so"))) {
        const lib = name.slice(prefix.length);
        assert.ok(name.startsWith(prefix) && /^lib\/(arm64-v8a|x86_64|armeabi-v7a|x86)\/[\w.+-]+\.so$/.test(lib), name);
        const elf = execFileSync("unzip", ["-p", path, name], { maxBuffer: 64 * 1024 * 1024 });
        libs.set(lib, sha(elf));
        if (!/^lib\/(arm64-v8a|x86_64)\//.test(lib)) continue;
        // ELF64 little-endian program headers. Every PT_LOAD must map on a 16 KB page.
        assert.equal(elf.subarray(0, 6).toString("hex"), "7f454c460201", lib);
        const start = Number(elf.readBigUInt64LE(32)), count = elf.readUInt16LE(56);
        assert.ok(elf.readUInt16LE(54) === 56 && start + count * 56 <= elf.length, lib);
        let loads = 0;
        for (let i = 0; i < count; i++) {
            const p = start + i * 56;
            if (elf.readUInt32LE(p) !== 1) continue;
            loads++;
            const align = elf.readBigUInt64LE(p + 48);
            assert.ok(align >= 16384n && (align & (align - 1n)) === 0n &&
                (elf.readBigUInt64LE(p + 8) - elf.readBigUInt64LE(p + 16)) % align === 0n,
                "Invalid 16 KB ELF alignment in " + lib);
        }
        assert.ok(loads > 0, "Missing ELF load segments in " + lib);
    }
    if (prefix && libs.size) {
        const config = execFileSync("unzip", ["-p", path, "BundleConfig.pb"]);
        const native = field(field(config, 2, 2), 2, 2); // optimizations.uncompress_native_libraries
        assert.equal(field(native, 1, 0), 1, "Expected uncompressed native libraries");
        assert.equal(field(native, 2, 0), 2, "Expected PAGE_ALIGNMENT_16K");
    }
    return libs;
}

function verifyApk() {
    const result = spawnSync(join(tools, "apksigner"),
        ["verify", "--verbose", "--print-certs", "--print-certs-pem", apk], { encoding: "utf8" });
    if (result.error) throw result.error;
    if (!signed) {
        assert.ok(result.status === 1 && result.stderr.includes("Missing META-INF/MANIFEST.MF"),
            "Expected an unsigned release APK");
        return;
    }
    assert.equal(result.status, 0, "APK signature verification failed");
    assert.match(result.stdout, /^Verified using v2 scheme .*: true\r?$/m);
    assert.match(result.stdout, /^Verified using v3 scheme .*: true\r?$/m);
    assert.match(result.stdout, /^Number of signers: 1\r?$/m);
    const pem = result.stdout.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/)?.[0];
    assert.ok(pem, "Missing APK signing certificate");
    const cert = new X509Certificate(pem);
    const digest = result.stdout.match(/^Signer #1 certificate SHA-256 digest: ([a-f0-9]+)\r?$/mi)?.[1];
    assert.equal(sha(cert.raw), digest?.toLowerCase(), "APK certificate mismatch");
    return cert;
}

// Trust exactly the APK's public certificate for this comparison. No upload store is read.
function verifyBundleSignature(dir, files, cert) {
    const signatures = files.filter(name => /^META-INF\/[^/]+\.(SF|RSA|EC|DSA)$/i.test(name));
    if (!cert) {
        assert.equal(signatures.length, 0, "Expected an unsigned bundle");
        return;
    }
    assert.equal(signatures.length, 2, "Expected one JAR signer");
    assert.equal(signatures.filter(name => name.endsWith(".SF")).length, 1);
    const trust = join(dir, "trusted.p12");
    const options = { stdio: "pipe", env: { ...process.env, CHECK_STORE_PASS: randomBytes(24).toString("hex") } };
    const store = ["-keystore", trust, "-storetype", "PKCS12", "-storepass:env", "CHECK_STORE_PASS"];
    execFileSync("keytool", ["-importcert", "-noprompt", "-alias", "release", ...store],
        { ...options, input: cert.raw });
    execFileSync("jarsigner", ["-verify", "-strict", ...store, aab, "release"], options);
    const pem = execFileSync("keytool", ["-printcert", "-rfc", "-jarfile", aab], { encoding: "utf8" });
    const signer = new X509Certificate(pem);
    assert.equal(signer.fingerprint256, cert.fingerprint256, "AAB and APK signers differ");
    return signer.fingerprint256;
}

async function checkBundle(cert, apkClasses, apkLibs) {
    const files = entries(aab);
    checkArchive(files, true);
    assert.ok(files.includes("BundleConfig.pb") && files.includes("base/resources.pb"));
    assert.deepEqual(execFileSync("unzip", ["-p", aab, "base/" + runtime]), source, "AAB configuration differs");
    const dir = mkdtempSync(join(tmpdir(), "community-aab-"));
    try {
        const fingerprint = verifyBundleSignature(dir, files, cert);
        const libs = checkNative(aab, files, "base/");
        if (apkLibs) assert.deepEqual(libs, apkLibs, "APK and AAB native libraries differ");
        // Convert the bundle's own protobuf manifest and resources to binary XML for aapt.
        // Only stage the base module. Its DEX files are copied unchanged to APK layout.
        const proto = join(dir, "base-proto.apk");
        const binary = join(dir, "base-binary.apk");
        const base = join(dir, "base");
        execFileSync("jar", ["--extract", "--file", aab, "base/manifest/AndroidManifest.xml",
            "base/resources.pb", "base/res/", "base/dex/"], { cwd: dir });
        renameSync(join(base, "manifest/AndroidManifest.xml"), join(base, "AndroidManifest.xml"));
        execFileSync("jar", ["--create", "--file", proto, "--no-manifest", "--no-compress",
            "AndroidManifest.xml", "resources.pb", "res", "-C", "dex", "."], { cwd: base });
        execFileSync(join(tools, "aapt2"), ["convert", "--output-format", "binary", "-o", binary, proto]);
        checkIdentity(binary);
        checkReleaseManifest(dump("xmltree", binary, "AndroidManifest.xml"), dump("--values", "resources", binary));
        const dex = files.filter(name => name.endsWith(".dex")).map(name => name.slice("base/dex/".length));
        const classes = await classInventory(proto, dex);
        checkClasses(classes, "AAB");
        if (apkClasses) {
            assert.equal(classes.size, apkClasses.size, "APK and bundle class counts differ");
            for (const name of classes) assert.ok(apkClasses.has(name), "Unexpected bundle class " + name);
        }
        return { count: classes.size, fingerprint };
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

function checkClasses(classes, kind) {
    assert.ok(classes.has(app + "MainActivity"));
    assert.ok(classes.has(app + "PlaybackService"), "Playback service missing in " + kind);
    assert.ok(classes.has("androidx/media3/session/MediaSessionService"), "Media session missing in " + kind);
    assert.deepEqual([...classes].filter(debugOnly), [], "Debug code in the release " + kind);
}

async function checkRelease() {
    if (standalone) {
        let cert;
        if (signed) {
            const pin = process.env.PIRATE_EXPECTED_CERT_SHA256?.toUpperCase().replaceAll(":", "");
            assert.match(pin ?? "", /^[0-9A-F]{64}$/, "Set PIRATE_EXPECTED_CERT_SHA256 to the upload certificate fingerprint");
            cert = new X509Certificate(execFileSync("keytool", ["-printcert", "-rfc", "-jarfile", aab]));
            assert.equal(cert.fingerprint256.replaceAll(":", ""), pin, "Unexpected bundle signer");
        }
        const checked = await checkBundle(cert);
        return {
            release: { aabDexClasses: checked.count, controls: false },
            aabSha256: sha(readFileSync(aab)), aabSigningCertSha256: checked.fingerprint
        };
    }
    checkReleaseManifest(manifest, resources);
    const files = entries(apk);
    checkArchive(files, false);
    execFileSync(join(tools, "zipalign"), ["-c", "-P", "16", "4", apk]);
    const libs = checkNative(apk, files);
    const cert = verifyApk();
    const classes = await classInventory(apk, files);
    checkClasses(classes, "APK");
    const checked = bundle ? await checkBundle(cert, classes, libs) : undefined;
    if (controls) {
        const debug = await classInventory(join(outputs, "debug/app-debug.apk"));
        const test = await classInventory(join(outputs, "androidTest/debug/app-debug-androidTest.apk"));
        for (const [inventory, name] of [
            [debug, app + "DebugTransport"], [debug, app + "MobileCallbackActivity"],
            [debug, app + "MobileProof"], [debug, app + "MobileVault"], [debug, app + "MobileSession"],
            [debug, app + "MobileApi"], [debug, app + "MobileStudyApi"],
            [debug, app + "MobileStudyStore"], [debug, app + "AndroidStudyAudioRecorder"],
            [debug, app + "MobileStudyScreenKt"], [debug, "androidx/browser/customtabs/CustomTabsIntent"],
            [test, app + "MountedListenerTest"], [test, app + "MobileAuthTest"],
            [test, app + "ListenerFixture"], [test, "androidx/test/runner/AndroidJUnitRunner"]
        ]) {
            assert.ok(inventory.has(name) && debugOnly(name), "Undetected positive control " + name);
        }
    }
    return {
        release: { dexClasses: classes.size, controls, aabDexClasses: checked?.count },
        signingCertSha256: cert?.fingerprint256,
        assetLinksStatement: cert && {
            relation: ["delegate_permission/common.handle_all_urls"],
            target: {
                namespace: "android_app", package_name: config.appIdentifier,
                sha256_cert_fingerprints: [cert.fingerprint256]
            }
        },
        aabSha256: bundle ? sha(readFileSync(aab)) : undefined,
        aabSigningCertSha256: checked?.fingerprint
    };
}

console.log(JSON.stringify({
    ...(release ? await checkRelease() : {}),
    signIn, study, package: config.appIdentifier, name: config.displayName, version: config.version,
    origin: config.canonicalOrigin, communityId: config.communityId, apkSha256: standalone ? undefined : sha(readFileSync(apk))
}, null, 2));
