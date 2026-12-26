# Android community listener

Open the generated `android/` directory in Android Studio, or build from that directory using JDK 17, Android SDK Platform 36 and Build Tools 35.0.0. Set `ANDROID_HOME` to the SDK directory. Android 8.0 or later is required. The first build downloads Gradle 8.11.1 and Maven dependencies. The generator itself works offline.

Verify the scaffold before building. The Gradle output and local IDE settings change the directory inventory. Keep the original receipt one level above this directory.

```sh
sh gradlew :app:testDebugUnitTest :app:assembleDebug
node check-apk.mjs
```

The second command uses Node 24, `unzip` and the SDK's `aapt` on Linux or macOS. It checks the package, version, minimum SDK 26, target SDK 36, labels, launcher, bundled configuration and test vectors against the scaffold receipt. It prints the APK digest. JUnit reports are in `app/build/reports/tests/testDebugUnitTest/`. The internal debug APK is `app/build/outputs/apk/debug/app-debug.apk`. Use Android Studio's Run action for an emulator or a device.

The two sample community addresses are examples. They allow generation, compilation and offline tests. Playback needs a generated project for an independently verified HTTPS installation with a public MP3. Keep signing material outside the scaffold. Generate a fresh directory for a new template release, review the diff and retain the same application ID for updates.

## Listening and saving songs

Home opens on the first public song. Swipe up for the next song. The round play button starts playback. Swiping keeps the current audio playing. Tap the title or note for song details and lyrics. Share opens Android’s chooser with the community’s HTTPS link.

Your songs searches the loaded titles, artists and public author names. Use Load older songs to search more of the catalog. Tap a heart to bookmark a song and use Saved to see bookmarks. The app stores only post IDs in private preferences for this community ID and origin. There are no downloaded tracks or account sync. An older bookmark must pass the usual public post checks before it can play. A temporary failure offers Retry. A withdrawn post loses its bookmark.

The menu offers refresh and navigation. Community shows the feed, song list and About page with the operator’s support and privacy links. Tap the small player to expand it. Previous and Next use the currently loaded songs.

The debug screen journeys use Robolectric and native graphics on API 35. The first run downloads the corresponding Android test runtime. They cover Home, Community, song details, compact screens, search, saved IDs across restarts, retry and withdrawal. Look under `app/build/reports/listener/` for screen captures.

## Background playback

Tap Play while the app is visible to start streaming. A private Media3 service owns the player and requests audio focus. It keeps the CPU awake for playback with the screen off and publishes system controls. Pause ends foreground operation. Stop, completion or withdrawal clears the track. Only a selection in the app can supply a new song. There are no offline downloads or boot-time starts.

For Google Play, declare the media playback foreground service and provide a video showing the user starting a song and using background controls.

## Automated device journey

Use a fresh generated fixture for `club.pirate.e2e.listener` on `https://listener.test:8443`. The Stage 1 host harness starts the mounted HTTPS handlers, seeds the catalog, selects a single device, establishes the reverse mapping and supplies two arguments to the generated project. The ordinary sample communities have no fixture server.

```sh
sh gradlew :app:connectedDebugAndroidTest \
  "-Pandroid.testInstrumentationRunnerArguments.e2eCaDerB64=$CA_DER_B64" \
  "-Pandroid.testInstrumentationRunnerArguments.e2eScenarioB64=$SCENARIO_B64"
```

Use unpadded base64url for the public DER root and UTF-8 scenario JSON from the same run. The scenario names the first song ID and title, first older title, cursor, both row counts and duration in milliseconds. The test refuses missing inputs and other target apps. It first checks that the normal client refuses the test certificate. Instrumentation then routes only the fixture hostname to loopback and trusts only that run's root in memory. The device trust store stays unchanged.

The test uses the launcher activity, Compose controls and actual playback position. It opens detail and returns, stops the activity, then checks the app's foreground service and the platform session from its own media notification. It measures playback through a system pause, seeks, resumes and reconnects to the same session. It also expands and minimizes the player, opens Your songs, tests the timeline, retries a failed older page and reopens a withdrawn song. Withdrawal must remove the notification and end foreground playback. Collect JUnit XML under `app/build/outputs/androidTest-results/connected` and seven `listener-*.png` app-window images from Gradle's connected additional test output under `app/build/outputs`. Keep additional output enabled. Check the host trace separately for concurrent bootstrap, request counts, range responses, the retry and the withdrawal. Playback position alone cannot confirm audible output.

## Release isolation

Run these commands in a normal generated sample without supplying a signing key or connecting a device.

```sh
sh gradlew :app:assembleDebug :app:assembleDebugAndroidTest :app:assembleRelease
node check-apk.mjs
node check-apk.mjs --release --controls
```

The release check runs SDK `zipalign -c -P 16 4` on the APK and checks 64-bit ELF load segments for 16 KB page compatibility. With `--aab`, it checks the bundle’s native libraries against the APK and requires the bundle to request 16 KB alignment for generated APKs.

The release check inspects `app-release-unsigned.apk` using `apksigner`, `aapt`, `unzip` and `dexdump`. It checks the packaged identity, manifest, component list, resources, assets and DEX class definitions. The controls require the debug bridge in the debug APK and the fixture, journey and runner in the instrumentation APK. Use `--release` alone when only the release APK is available. To inspect an unsigned bundle as well, build `:app:bundleRelease` in the same run and add `--aab`. The checker requires a private media playback service, only the expected permissions and components, and the playback classes in each release artifact. The release client uses the ordinary HTTPS implementation.

## Signed Android release

Start with a verified, signed-out scaffold. Keep the upload keystore and its backups outside the entire generated directory, including the directory containing `scaffold-receipt.json`. Reuse the appropriate signing identity for updates. Provide these environment variables only to the Gradle build, using a secret manager or a private shell. Keep passwords out of shell history, Gradle properties, build logs and the project.

| Variable | Value |
| --- | --- |
| `PIRATE_SIGNING_STORE_FILE` | Absolute path to a readable keystore outside the scaffold |
| `PIRATE_SIGNING_STORE_PASSWORD` | Keystore password |
| `PIRATE_SIGNING_KEY_ALIAS` | Private key alias |
| `PIRATE_SIGNING_KEY_PASSWORD` | Key password. Use the store password for PKCS12. |
| `PIRATE_SIGNING_STORE_TYPE` | Optional. Defaults to `PKCS12`. Set `JKS` for a JKS store. |

An incomplete or blank signing environment fails configuration. Unset all five variables for unsigned builds. Only release artifacts use the upload key. A project with debug sign-in enabled refuses release signing.

```sh
sh gradlew --no-daemon --no-configuration-cache :app:assembleDebug :app:assembleDebugAndroidTest \
  :app:assembleRelease :app:bundleRelease :app:testDebugUnitTest :app:lintRelease
unset PIRATE_SIGNING_STORE_FILE PIRATE_SIGNING_STORE_PASSWORD PIRATE_SIGNING_KEY_ALIAS \
  PIRATE_SIGNING_KEY_PASSWORD PIRATE_SIGNING_STORE_TYPE
node check-apk.mjs --release --signed --aab --controls
```

The APK is `app/build/outputs/apk/release/app-release.apk`. The Play upload bundle is `app/build/outputs/bundle/release/app-release.aab`. Omit `--aab` for a standalone APK. Bundle verification also needs `jar`, `keytool`, `jarsigner` from JDK 17 and `aapt2` from Build Tools 35.0.0 on the same machine. The checker reads the public certificate from the verified APK and uses a temporary truststore for the bundle. It needs no private key. It checks the bundle's own manifest, resources, configuration and DEX files.

Require a zero exit status. Record `apkSha256` and `aabSha256` with the receipt. Compare `signingCertSha256` and `aabSigningCertSha256` with the expected SHA-256 certificate fingerprint from an independent copy of the upload certificate. The two artifacts agreeing with each other alone cannot establish that the intended key was used.

The emitted `assetLinksStatement` describes only the local APK. The signed-out release has no callback intent filter. Do not publish fixture associations. For Play installs, obtain the distributed app signing certificate from [Play Console](https://developer.android.com/training/app-links/configure-assetlinks). It can differ from the local upload certificate. Store enrollment, review and publication are separate operator steps.

To verify just the signed bundle from the generated project, set `PIRATE_EXPECTED_CERT_SHA256` to the separately recorded upload certificate fingerprint and run `node check-apk.mjs --release --signed --aab-only`. This checks the bundle independently and skips the comparison with an APK. Use the combined check when both artifacts are available.

## Opt-in Android sign-in

The internal Android-only debug configuration enables a read-only account session. The generator requires `features.signIn` and `mobileAuth` together. It supplies the callback host, enable flag and debug manifest. On normal signed-out builds no callback is registered. The release check rejects an enabled input. Custom Tabs, the callback handler, mobile client and Keystore code are debug dependencies or debug sources.

Sign in with MOSS opens the pinned HTTPS origin in a Custom Tab. The app accepts the exact callback for its pending request, exchanges a one-time code with PKCE, and signs DPoP proofs using a hardware-backed P-256 key. Android Keystore protects the AES-GCM key for the pending request or rotating refresh grant. Access tokens stay in memory. A new process refreshes once and rechecks the account. An interrupted exchange may require signing in again. Signing out clears the local grant even if the server cannot be reached. Public songs and audio never receive those credentials.

The Stage 1 runner selects `club.pirate.community.listener.MountedListenerTest`. For Stage 2, the host uses the same public CA and scenario arguments in two consecutive connected runs against one fixture. Select the following methods with the standard instrumentation `class` argument.

1. `club.pirate.community.listener.MobileAuthTest#signInAndRotate` covers cancellation, a cold activity callback and access expiry. Set `-Pandroid.injected.androidTest.leaveApksInstalledAfterRun=true` on this run. Collect the first three screenshots and XML before restarting.
2. `club.pirate.community.listener.MobileAuthTest#restoreAndRevoke` requires a fresh process and retained app data. It checks encrypted recovery, logout, a warm callback, server revocation and signed-out playback. Collect the last four screenshots and XML, then remove the fixture packages and reverse mapping.

The test intercepts the outgoing Custom Tabs intent. A local fixture browser uses the real mounted authorization endpoints and returns the callback to the activity. Keep the signer outside both APKs. Run a separate approved check for an actual passkey, verified domain and browser return.

## Device acceptance

1. Start signed out on the verified installation. Confirm the launcher label, icon and colors. The song list should open even when author metadata is unavailable. Verify the first two JSON requests are the bootstrap and community reads. An inline song list needs no feed or capabilities request.
2. Play a song. Open its title, seek near the end and return. Check that the same player continues. Pause, resume, switch tracks and background the app. Check the title and playback controls on the media notification and lock screen. Resume, seek and return to the same track. Stop and check that the notification disappears. Confirm headphone disconnect pauses playback.
3. Load older songs, interrupt a request, retry and check that each song appears once. Refresh. Confirm a withdrawn song stops and disappears when its link or audio is reported missing.
4. Save a screen recording and a redacted request trace with the Android version and APK digest. Keep device evidence outside this project.

## Scope

The default app reads public songs. Practice rechecks the pinned community and reads public activity availability when tapped. A song activity opens the matching web route on that community in the system browser. Rewards opens the community wallet. The browser handles sign-in and recording. The Android listener receives no credentials or completion claims. Use the About button to view the pinned origin, support and privacy links. Tapping a title resolves its canonical post. An explicit Android view intent may also carry an exact community `/#song-<postId>` link. The app waits for community verification before resolving it. The signed-out app has no login, posting, payment, push, launcher URL association or store publishing setup. It uses one Media3 player, a cookie-free client and a fixed HTTPS origin. Template behavior follows `apps/web/src/listener/model.ts` and the Paper song tile in `apps/web/src/shell/reference/song-player.tsx` at the source revision in the receipt.
