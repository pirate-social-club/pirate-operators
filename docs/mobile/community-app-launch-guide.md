# Community native apps

The [Android launch guide](../../mobile/README.md) takes a community operator from a working HTTPS site to a phone trial, a signed APK, a standalone download page and subsequent updates. The Play bundle is optional. The signed apps play public Songs. See [scope and release gates](per-community-native-apps.md) before planning distribution. Internal preview features remain separate.

## Give an operator the Android kit

In a trusted checkout of the revision you intend to supply, use Node 24 and Git with `archive --add-virtual-file` support. The packager reads committed files from HEAD, including the Gradle wrapper. It excludes local edits and creates a ZIP and its SHA-256 file at a fresh path.

```sh
git rev-parse HEAD
node mobile/scripts/package-android-kit.ts ../pirate-android-kit.zip
```

After the Android job in the mobile workflow succeeds, its `pirate-android-kit` artifact also contains these two files. Check the revision before sharing. Give the operator the ZIP, its checksum through a trusted channel and the [operator guide](../../mobile/README.md), which is also in the ZIP. A checksum validates file integrity. It does not authenticate who built the kit.

```sh
# In the download directory on Linux. On macOS use shasum -a 256 -c instead.
sha256sum -c pirate-android-kit.zip.sha256
unzip pirate-android-kit.zip
cd pirate-android
sh android doctor
sh android test https://music.example.org --out ../trial
```

Use the community's final HTTPS origin. To try the same commands from a checkout, use `cd mobile` in place of downloading the ZIP. Use a packaged revision for handoff so that `SOURCE_COMMIT` identifies the exact code even outside Git. Open `START.html` for first release and update commands. The default signing flow keeps the key out of the project. Keep all files private except the contents of the generated `public/` directory. No key is needed to create the kit or a trial.

## Generate an iOS project

Use the full checkout on macOS with Node 24, Xcode 26 or newer and the iOS 26 SDK or newer. The minimum deployment target remains iOS 17. Replace the example origin, bundle ID and page URLs. Set the signing team in Xcode or pass `--ios-team-id` at generation time.

```sh
node mobile/scripts/init-community-app.ts \
  --origin https://music.example.org \
  --ios-bundle-id org.example.music.listener \
  --support-url https://music.example.org/help \
  --privacy-url https://music.example.org/app-privacy \
  --platforms ios \
  --out-dir ../ios-input \
  --scaffold-out ../ios-project
node mobile/scripts/scaffold-community-app.ts verify --out-dir ../ios-project
cd ../ios-project/ios
swift test
open PirateCommunityApp.xcodeproj
```

Use `--icon-file` for a custom PNG. For offline preparation replace the origin with `--bootstrap-file ./pirate-client.json --community-file ./community.json`. A source snapshot with no Git metadata or packaged revision needs `--source-commit` and the exact 40-digit hexadecimal source revision. For a dual-platform development scaffold omit `--platforms ios`. Regenerate both artwork files together when changing a logo. The Android launcher handles this for operator builds.

Select the shared `PirateCommunityApp` scheme, verify the team and identifier, run on a device and archive for TestFlight and App Store Connect. A simulator build only checks compilation and resource packaging. Review the bundled `PirateCommunityApp/PrivacyInfo.xcprivacy` manifest. It declares no tracking and empty tracking domains, collected data and required reason API arrays. Check your community's actual data handling, service providers and any changes to the client before completing App Privacy or submitting an archive.
