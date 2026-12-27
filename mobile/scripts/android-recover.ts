// Restore update continuity from a known, operator-signed APK. The original
// full-resolution logo is not packed in Android resources. Require it at update.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { buildTools } from "../templates/android/build-tools.mjs";
import { COMMUNITY_APP_INPUT_SCHEMA, MOBILE_APP_CONFIG_SCHEMA, validateCommunityAppInput } from "../contracts/community-app.contract.ts";
import { sha256, signingKey } from "./android-build.ts";
import { identity, json, previous, schema } from "./android-project.ts";
import { deriveReverseDnsIdentifier } from "./init-community-app.ts";
import { synthesizeBrandedIcons } from "./png-tools.ts";

export async function recover(source: string, destination: string, store: string, alias: string, password?: string) {
  const out = resolve(destination);
  if (existsSync(out)) throw new Error("Output already exists. Choose a new --out folder.");
  const tools = buildTools(process.env.ANDROID_HOME!);
  const { fingerprint } = await signingKey(store, alias, password);
  mkdirSync(dirname(out), {recursive:true});
  mkdirSync(out);
  try {
    const apk = join(out,"app-release.apk");
    copyFileSync(resolve(source), apk);
    const verify = spawnSync(join(tools,"apksigner"), ["verify","--verbose","--print-certs",apk], {encoding:"utf8"});
    const signer = verify.stdout?.match(/^Signer #1 certificate SHA-256 digest: ([0-9a-f]+)\r?$/mi)?.[1];
    if (verify.status !== 0 || !/^Verified using v2 scheme .*: true\r?$/m.test(verify.stdout) ||
        !/^Number of signers: 1\r?$/m.test(verify.stdout) ||
        signer?.toUpperCase() !== fingerprint.replaceAll(":","")) {
      throw new Error("The APK signature does not match this signing certificate. Use the original release and key.");
    }
    const report = spawnSync(join(tools,"aapt"), ["dump","badging",apk], {encoding:"utf8"});
    const asset = spawnSync("unzip", ["-p",apk,"assets/community-app-config.json"], {encoding:"utf8",maxBuffer:65536});
    if (report.status !== 0 || asset.status !== 0 || /^application-debuggable/m.test(report.stdout)) {
      throw new Error("Choose a non-debuggable community release APK.");
    }
    const pin = JSON.parse(asset.stdout);
    if (pin.schema !== MOBILE_APP_CONFIG_SCHEMA || pin.platform !== "android" || pin.mobileAuth ||
        pin.features?.songsListener !== true || Object.keys(pin.features).length !== 1 ||
        report.stdout.match(/^package: name='([^']+)'/m)?.[1] !== pin.appIdentifier ||
        report.stdout.match(/versionCode='(\d+)'/)?.[1] !== String(pin.version.code) ||
        report.stdout.match(/versionName='([^']+)'/)?.[1] !== pin.version.name) {
      throw new Error("This APK does not match a signed-out community listener.");
    }

    const app = validateCommunityAppInput({
      schema: COMMUNITY_APP_INPUT_SCHEMA, sourceCommit: pin.sourceCommit, communityId: pin.communityId,
      canonicalOrigin: pin.canonicalOrigin, displayName: pin.displayName, shortName: pin.shortName,
      android: { applicationId: pin.appIdentifier, versionCode: pin.version.code, versionName: pin.version.name,
        ...(pin.downloadUrl !== undefined ? { downloadUrl: pin.downloadUrl } : {}) },
      ios: { bundleId: deriveReverseDnsIdentifier(pin.canonicalOrigin), marketingVersion: "1.0.0", buildNumber: 1 },
      legal: pin.legal, branding: { ...pin.theme, iconPath: "icon-1024.png", adaptiveForegroundPath: "adaptive-foreground.png" },
      features: { songsListener: true, publicVideo: false, live: false, study: false, karaoke: false, dance: false,
        wallet: false, rewards: false },
    });
    const input = join(out, "input");
    mkdirSync(input);
    const {icon1024,adaptiveForeground1024} = synthesizeBrandedIcons(app.branding);
    writeFileSync(join(input,"icon-1024.png"),icon1024);
    writeFileSync(join(input,"adaptive-foreground.png"),adaptiveForeground1024);
    writeFileSync(join(input,"community-app.json"),json(app));
    writeFileSync(join(out,"record.json"),json({
      schema, kind:"recovered", ...identity(app), installedPackage: app.android.applicationId,
      versionCode: app.android.versionCode, versionName: app.android.versionName, sourceCommit: app.sourceCommit,
      signingCertSha256:fingerprint, apkSha256:sha256(apk), inputSha256:sha256(join(input,"community-app.json")),
      iconSha256:sha256(join(input,"icon-1024.png")), explicitSupport:false, explicitPrivacy:false,
    }));
    previous(out);
    console.log("Recovered " + pin.appIdentifier + " build " + pin.version.code + ". Confirm this is your latest release.");
    console.log("Use update with --icon, --support-url and --privacy-url. Recovery used placeholder artwork.");
  } catch (e) {
    rmSync(out, {recursive:true, force:true});
    throw e;
  }
}
