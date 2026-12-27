# Pirate Community iOS Listener (SwiftUI)

This directory is the generated native iOS SwiftUI Songs listener for a single community. It uses only Apple platform frameworks (`SwiftUI`, `Foundation`, `AVFoundation`, `MediaPlayer`, `Observation`) with zero third-party packages.

## Requirements

- macOS with Xcode 26 or newer and the iOS 26 SDK or newer for App Store Connect / TestFlight uploads (Apple requirement from April 28, 2026). The app's minimum runtime deployment target remains iOS 17.0 (Swift 5.10+ package tools).
- No signing keys, provisioning profiles, or store credentials are stored in this repository.

## Run core wire and state tests

From the generated `ios/` directory on macOS:

```sh
swift test
```

This runs `WireVectorsTests` against the bundled `PirateCommunityAppTests/Fixtures/wire-vectors.json` and `CommunityListenerModelTests` covering first paint, pagination, 503 retry, song withdrawal, and redirect refusal.

## Open and run in Xcode

1. Open `PirateCommunityApp.xcodeproj` in Xcode (the shared `PirateCommunityApp` scheme is included).
2. Select an iOS 17+ Simulator target and run `PirateCommunityApp`, or build from the command line on macOS:

```sh
xcodebuild -project PirateCommunityApp.xcodeproj -scheme PirateCommunityApp \
  -configuration Release -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' \
  CODE_SIGNING_ALLOWED=NO build
```

3. For device or TestFlight archive builds, set `DEVELOPMENT_TEAM` externally via Xcode signing settings or `xcodebuild -xcconfig` in CI rather than committing team or signing credentials.

## Privacy manifest (`PrivacyInfo.xcprivacy`)

The generated signed-out listener links only Apple system frameworks (`Foundation`, `SwiftUI`, `AVFoundation`, `MediaPlayer`, `Observation`, `UniformTypeIdentifiers`, `UIKit`), uses an ephemeral `URLSession` with zero cookies or tracking domains, and calls zero Apple Required Reason APIs (`UserDefaults`, file timestamps, disk space, system boot time, active keyboards). Accordingly, `PirateCommunityApp/PrivacyInfo.xcprivacy` declares `NSPrivacyTracking = false` with empty tracking-domain, collected-data, and accessed-API arrays for the generated client. Before submitting to App Store Connect, each community operator must review their own community server's logging, hosting, or third-party integrations and update `PrivacyInfo.xcprivacy` and App Store Connect App Privacy disclosures if they add any data collection or third-party SDKs.

## Runtime guarantees

- Loads pinned `communityId` and HTTPS `canonicalOrigin` from `PirateCommunityApp/Resources/community-app-config.json`.
- Uses an ephemeral `URLSession` with zero cookies, zero disk cache, and strict redirect refusal (`3xx` rejected).
- Routes `AVPlayer` MP3 byte-range requests through `PinnedAudioResourceLoader` so every range request enforces the pinned HTTPS origin, refuses redirects, avoids HEAD probes, and stops playback on 404 or 416.
