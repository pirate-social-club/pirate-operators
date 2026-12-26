# Launch a community Android app

Make a branded Android 8+ music listener for one live Pirate community. Listeners can browse public songs, search, save locally and play music in the background. The signed app stays signed out. Practice opens the community website in the browser. The separate offline design preview cannot become a release.

Open [START.html](START.html) locally for a guided first release or update. It builds copyable shell commands without sending your settings anywhere. This guide also works without JavaScript.

Use a trusted copy of the Android kit. Compare the ZIP's SHA-256 with the checksum from your release builder, unzip it and open a terminal in `pirate-android/`. From a repository checkout, run `cd mobile` instead. No web build, npm install, server key or Play account is needed to try it.

## Try it on a phone

Use your community's final HTTPS address in place of the example. If you have the [build tools](#set-up-the-build-tools) installed, run these commands on Linux or macOS.

```sh
sh android doctor
sh android test https://music.example.org --out ../trial
adb devices
adb install -r ../trial/app-test.apk
```

The first build downloads Gradle and Maven packages. Later builds reuse the local cache. Nothing is installed automatically. On a test phone, enable Developer options by tapping Build number seven times, enable USB debugging, connect by USB and approve the prompt for your computer. Check that `adb devices` shows `device`. With multiple devices use `adb -s SERIAL install -r ../trial/app-test.apk`. See [ADB setup](https://developer.android.com/tools/adb).

Open the launcher entry ending in “Test”. The trial uses a separate `.trial` package and a debug key. Your release can stay installed. Check Home, search, bookmarks after reopening, seeking, background and lock-screen controls, and reconnecting after a network interruption. Open Community → About and check the links. An empty feed needs a public, playable song on the site. A build cannot verify that you have the rights to distribute it.

## Practice a song

Tap Practice on Home or open a track from Your songs and tap Practice below the title. The app checks what the community offers for that song. Study, Karaoke and Dance each open the selected song in the browser. Rewards opens the community wallet if enabled. The sheet shows the destination host before you leave the app. Opening a link pauses the player.

The website handles sign-in, recording permissions, results and any earned rewards. Returning to the player does not count as a completion. The app never reads the browser session or estimates a streak or coin balance. If the activity check fails, tap Retry or dismiss the sheet to keep listening.

Use a community that serves the full web app on its canonical origin. Check the website's sign-in, privacy and account controls with your operator before distribution. A read-only mirror might play songs without supporting practice. Test an available and an unavailable song, and confirm the browser opens the intended activity and song.

## Set up the build tools

Install [Node.js 24 LTS](https://nodejs.org/en/download), a full JDK 17 with fonts and image support, and `unzip`. On Ubuntu, `sudo apt install openjdk-17-jdk unzip fontconfig` covers the Java and unzip tools. On macOS with JDK 17 installed, use `export JAVA_HOME=$(/usr/libexec/java_home -v 17)`. If several JDKs are present, point `JAVA_HOME` at your JDK 17 directory and put `"$JAVA_HOME/bin"` first on `PATH`.

In [Android Studio](https://developer.android.com/studio) open SDK Manager. Install Android SDK Platform 36, Platform-Tools, Command-line Tools (latest) and Build Tools 35.0.0. The launcher can use a newer complete stable Build Tools installation. You can also use the command-line tools without an IDE. Set the SDK path to the location shown in SDK Manager. Keep the exports in your shell profile.

```sh
# Typical Linux SDK location. On macOS use "$HOME/Library/Android/sdk".
export ANDROID_HOME="$HOME/Android/Sdk"
export PATH="$ANDROID_HOME/platform-tools:$ANDROID_HOME/cmdline-tools/latest/bin:$PATH"
sdkmanager "platforms;android-36" "build-tools;35.0.0" "platform-tools"
sdkmanager --licenses
sh android doctor
```

If you installed the packages in Studio, skip the two `sdkmanager` commands. Read the [SDK Manager instructions](https://developer.android.com/tools/sdkmanager) for manual command-line installation. Doctor checks local binaries and the platform. Gradle checks licenses and dependency access on the first build.

## Choose your identity and artwork

The origin must serve `/.well-known/pirate-client.json` and `/api/public/community` directly. Use the canonical host. A trailing slash is fine. A site path, redirect, bare name or development server will fail. The app pins that host and the community ID. It does not need a backend change for listening.

The default package for `https://music.example.org` is `org.example.music.listener`. Choose a unique reverse-DNS ID you control before the first upload. You cannot change the package to rename a published app. Specify `--android-app-id` on the first command. For example, replace the earlier test command with this one if you have your own logo.

```sh
sh android test https://music.example.org --out ../brand-test \
  --android-app-id org.example.music.listener \
  --display-name "Evening Songs" --short-name "Evening" \
  --icon ../logo.jpg --accent-hex '#F97316'
```

Use `../brand-test` as the source in the next step if you chose that example. The kit uses the site's avatar when available and generates a color-matched fallback otherwise. Supply a centered PNG or JPEG up to 4096 pixels per side and 16 MB. The kit crops to a square and rebuilds both the adaptive launcher foreground and store graphics. Android themed icons use a monochrome note. Inspect the output, particularly for scripts that need extra fonts. Use `--foreground-hex`, `--background-hex` and `--surface-hex` to change colors. The kit checks contrast against both backgrounds. The display name is limited to 40 characters and the launcher label to 16.

Use `sh android init https://music.example.org --out ../studio` if you want a verified Android Studio project without building an APK. Open `../studio/project/android`. Android Studio's Run button uses the final package with a debug signature. Use `test` for phone trials. The launch commands regenerate from saved input and do not pick up manual edits to generated Kotlin files.

## Publish an APK directly

Your listeners need a stable HTTPS page. The operator needs a separate backup of the release and its signing key. The kit never uploads anything or submits a store listing.

Choose an HTTPS directory you control, such as `https://apps.example.org/android/`. The existing community asset service does not serve arbitrary APKs. Use a static host that accepts APKs and lets you set response headers. Keep the trailing slash and avoid redirects. Future releases keep this permanent URL. Its download page can go online after the first build. If you deliberately omit `--download-url`, the public folder still works, but that version has no in-app updates link or online verification target.

Use working public support and app privacy pages. Give a monitored contact. Identify your app and operator, and describe the local library, network requests, logs, retention, deletion and sharing as applicable. Review the actual hosting setup. A website policy about accounts and rewards may describe a different product. The kit checks for a nonempty HTTP 200 response without redirects and rejects an exact copy of the community homepage at a different path. Review the content yourself.

Before broad distribution review [Android developer verification](https://developer.android.com/developer-verification) for the countries, devices and installation channels you serve. Register your identity and package where required. Confirm distribution rights, moderation, reporting and support. The public Songs listener lacks in-app user and content reporting and user blocking. Resolve those needs before distributing a catalog open to public uploads.

### Create the app signing key once

Skip key creation for updates. The same key signs every direct APK. Keep the key outside your project, ZIP and web directory. The example creates a private directory and stops if it already exists. The historical alias `upload` is just the name inside the PKCS12 file. For direct distribution this is your permanent signing key.

```sh
(
  set -eu
  umask 077
  mkdir "$HOME/community-signing"
  keytool -genkeypair -storetype PKCS12 -keystore "$HOME/community-signing/release.p12" \
    -alias upload -dname "CN=community_release" -keyalg RSA -keysize 2048 -validity 10000
)
```

Use the interactive password prompt. Save the password separately in a password manager and keep an encrypted backup of the key. Before sharing v1, test restoring the backup in a separate private directory. Run `keytool -list -v -keystore /path/to/restored.p12 -alias upload` and compare the SHA-256 certificate fingerprint with `signingCertSha256` in the release record.

The kit uses one password for the store and key. Pass `--alias` if yours differs. In a protected job inject `PIRATE_SIGNING_STORE_PASSWORD` from a secret manager for that command only. Keep passwords out of shell arguments, logs and the setup page.

### Build the release

Confirm `applicationId` in the trial's `record.json` and use your original trial folder. Replace the example URLs. The release uses the permanent package without `.trial`. For branded trials, use `../brand-test` instead of `../trial`.

```sh
sh android build --from ../trial --out ../v1 \
  --keystore "$HOME/community-signing/release.p12" \
  --download-url https://apps.example.org/android/ \
  --support-url https://music.example.org/help \
  --privacy-url https://music.example.org/app-privacy \
  --notes "Our first Android release."
sh android verify --from ../v1
adb install -r ../v1/app-release.apk
```

The kit rechecks the community, builds and signs the APK, runs release lint and verifies package, version, manifest, signed-out features, code, background playback, 16 KB compatibility and APK v2 and v3 signatures. It compares the certificate with a separate public export. No Play bundle is needed. The [optional Play guide](PLAY.md) covers the extra bundle switch for later.

Open `../v1/public/index.html` locally. Check the artwork, release notes and app identity. The tool can only compare the public folder to your saved release record. Store the full release, original logo, source kit and a trusted copy of that record privately. Keep the key in its own backup.

| Output | Who needs it |
| --- | --- |
| `public/` | The only folder for your download host. It contains the page, versioned APK, SHA-256 file and `latest.json`. |
| `app-release.apk` | The same signed APK for local tests. |
| `input/` and `record.json` | The operator needs these for future versions. Keep the whole release folder. |
| `store/` and `SUBMISSION.md` | Extra artwork and release checklist for the operator. |

### Host and verify

Upload the contents of `public/` to the chosen HTTPS directory. Upload the versioned APK and its checksum first. Replace `latest.json` and `index.html` last. Keep previous APKs while older pages may be cached. Serve the files unchanged. Disable automatic HTML, script or JSON rewriting on that path.

| Path | Content-Type | Cache-Control |
| --- | --- | --- |
| Directory and `index.html` | `text/html; charset=utf-8` | `no-cache` |
| `latest.json` | `application/json` | `no-cache` |
| `*.apk` | `application/vnd.android.package-archive` | `public, max-age=31536000, immutable` |
| `*.sha256` | `text/plain` | `public, max-age=31536000, immutable` |

```sh
sh android verify --from ../v1 --online
```

This reads all four files back over HTTPS without redirects. It compares their sizes and SHA-256 digests with your local release, checks the APK content type and requires revalidation or no storage for the directory and JSON. Fix any mismatch before sharing. A hash on the same website cannot independently authenticate a first install. Announce the permanent HTTPS link and expected certificate fingerprint through a trusted community channel.

### What listeners do

Open the download page in a browser on Android 8 or later. Download and open the APK. If prompted, review the source under [Install unknown apps](https://developer.android.com/distribute/marketing-tools/alternative-distribution) and allow that browser only if you trust the community. Keep Android's safety checks on. Confirm Install and revoke the browser's install permission afterwards if desired.

New songs arrive when you refresh the feed. For app changes, choose Menu → Check for updates or Community → About → Check for updates. About also shows the installed version and build. The app opens the pinned download page in a browser on demand. It passes the package and installed build in the URL fragment for a local comparison. The page works without scripts for direct downloads. No background polling, installer permission or silent install is used.

When a newer build is available, download it and tap Update. Leave the existing app installed so its saved songs stay on the phone. A trial or offline preview is a separate app with its own data. The kit sends no update alerts. Announce each release and link to the same page.

## Ship the next version

Unpack a new kit separately and point `--from` at the latest signed folder. The kit preserves the package, community, origin, certificate and download address, updates the source revision, and increments both the version code and patch version. Version 1.0.0 (1) becomes 1.0.1 (2). Add `--icon ../new-logo.png` to change the artwork. The next command assumes v1 is already on the test phone.

```sh
sh android verify --from ../v1 --online
sh android update --from ../v1 --out ../v2 \
  --keystore "$HOME/community-signing/release.p12" \
  --notes "Improved the player and refreshed our artwork."
sh android verify --from ../v2
adb install -r ../v2/app-release.apk
```

Check bookmarks, playback, links and version. After uploading v2's public files, run `sh android verify --from ../v2 --online`. For v3 start with v2. Use `--version-name 1.1.0 --version-code 3` for explicit versions. Choose a code higher than every version you have distributed. The kit only knows the supplied release. See [Android update compatibility](https://developer.android.com/google/play/app-updates) and [version codes](https://developer.android.com/studio/publish/versioning).

## Recovery

If an update is faulty, stop announcing it. Restore the last good kit and build a fixed release with a higher code using the most recently distributed folder. For example, use `--from ../v2 --out ../v3 --version-code 3`. Putting v1 back on the website cannot downgrade installed v2 apps.

If the complete previous folder was lost, get the latest trusted signed APK and the original private key. Run the following from the kit. The recovery command verifies the APK signer against your key, checks the signed app configuration against the APK identity and restores a baseline for updates. It does not recreate the original logo. Supply that logo and confirm both legal URLs when updating.

```sh
sh android recover --from-apk ../published.apk --out ../recovered \
  --keystore "$HOME/community-signing/release.p12"
sh android update --from ../recovered --out ../next \
  --keystore "$HOME/community-signing/release.p12" \
  --icon ../logo.png --support-url https://music.example.org/help \
  --privacy-url https://music.example.org/app-privacy
```

If the key is lost, restore its encrypted backup. An APK exposes a public certificate and cannot restore a private key. The kit refuses a different signer. If there is no usable backup or the key is compromised, stop distribution, alert listeners through a trusted channel and review replacement options. A new package is a separate installation and does not inherit local bookmarks. The kit does not perform signing-key rotation. Do not tell listeners to uninstall to bypass a failed update.

## Troubleshooting

- Each output must be a new directory. Keep the input and record unchanged and use flags for changes. A failed run can be retried with the same unused output path.
- If Android reports `INSTALL_FAILED_UPDATE_INCOMPATIBLE`, compare the package and certificate with the installed version. A debug build from another machine may have a different debug key. Removing a package deletes its local data.
- If a network check fails, use the final HTTPS URL, a public certificate and working support and privacy pages. For local rehearsal, replace the origin with `--bootstrap-file ../pirate-client.json --community-file ../community.json`. Add `--offline` to use a populated Gradle cache and skip live release checks. Gradle's wrapper must already be cached. Repeat with live checks before distribution.
- Use `sh android --help` for all options. The kit never submits a listing, uploads a build, changes a server or installs software on a phone by itself.
