# Offline Android preview

This is the local design preview for the Pixel. Its application ID is `club.pirate.listener.demo`. It has no release variant, internet permission, signed-in account, actual payout, biometric verification or push delivery. The six clips use the repository’s spoken samples over silent motion gradients. The seventh track combines them for a longer playback check.

## Build and check

Use Node 24, ffmpeg and ffprobe, JDK 17 and an Android SDK with platform 36 and build tools 35.0.0. Set `ANDROID_HOME` and use the same debug signing identity for updates. The first build needs Gradle, Maven and the Robolectric API 35 runtime.

From the repository root, choose a fresh directory outside the repository.

```sh
OUT=$(mktemp -d)
node mobile/scripts/prepare-android-preview.ts --out-dir "$OUT/preview"
cd "$OUT/preview/android"
./gradlew --no-daemon --max-workers 2 :app:testDebugUnitTest :app:assembleDebug
node check-preview.mjs
```

The launchable APK is `app/build/outputs/apk/debug/app-debug.apk`. The check inspects its signature, identity, permissions, bundled settings, seven audio streams and six silent videos. The test journeys render to `app/build/reports/preview/` and use controlled player events for interruption and completion. A physical device or emulator is needed to validate the actual playback service.

The preparation script verifies a generated community project in a temporary directory, then copies the shared listener sources, icons, resources, Gradle wrapper and contract tests to a separate preview project. The preview supplies a debug activity, private local transport, activity examples and its own app build file. Ordinary community generation never imports this directory. The preview has no publishable scaffold receipt.

## Try it

Home is the vertical feed. Swipe between clips. Tap the middle to play the sample and tap the mini player to see the artwork, seek bar, next and previous controls and lyrics. The note opens the song post. The avatar opens the community.

Open Your songs to search by title or artist. Tap a heart, switch to Saved and restart the app to confirm it remains saved. Tap the song to see its streak and the practice choices. Starting practice stops listener playback.

Study checks two answers. Karaoke follows the sample to the last line. Back or Close asks whether to stop. An interrupted take offers Resume. There is no manual pause or microphone recording. Dance rehearses sixteen steps. Nothing is filmed, uploaded or judged. Karaoke scores and coin amounts are illustrative.

Complete an activity and tap Continue for the streak and daily coins. A second completion that learning day keeps the first award. The day changes at 17:00 UTC. Wallet lets you replay a reward. The bell opens the daily entry and the getting-started prompts, including the palm and document options. Those screens collect no personal information.

Saved post IDs, activity days, track IDs, completion times, coin totals and read status live in this app’s private storage. Following, joining, voting, comments and new posts last for the session. The preview does not contact a live community.
