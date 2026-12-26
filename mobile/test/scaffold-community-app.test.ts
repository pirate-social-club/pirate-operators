import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import {
  canonicalAudioUrl,
  fetchLinkedSong,
  fetchListenerCommunity,
  fetchOlderSongs,
  verifyListenerBootstrap,
} from "../../apps/web/src/listener/model.ts";
import {
  escapeAndroidStringResource,
  MobileContractError,
  validateCommunityAppInput,
} from "../contracts/community-app.contract.ts";
import {
  scaffoldCommunityApp,
  verifyScaffoldOutput,
} from "../scripts/scaffold-community-app.ts";
import { hasMobileChanges, isMobileRelevantPath } from "../../harness/ci/mobile-paths.mjs";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const MOBILE_ROOT = resolve(TEST_DIR, "..");
const ALPHA_INPUT = join(MOBILE_ROOT, "fixtures", "communities", "alpha", "community-app.json");
const BETA_INPUT = join(MOBILE_ROOT, "fixtures", "communities", "beta", "community-app.json");
const WIRE_VECTORS_PATH = join(MOBILE_ROOT, "fixtures", "wire-vectors.json");
const IOS_TEMPLATE = join(MOBILE_ROOT, "templates", "ios");
const ANDROID_TEMPLATE = join(MOBILE_ROOT, "templates", "android");

function makeTinyPng(size: number): Buffer {
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c ^= buf[i]!;
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const tag = Buffer.from(type, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
    return Buffer.concat([len, tag, data, crc]);
  };
  const raw = Buffer.alloc((size * 4 + 1) * size, 0);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function withScratchDir<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "pirate-mobile-scaffold-test-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

function assertXcodeProjectIntegrity(iosDir: string): void {
  const pbxPath = join(iosDir, "PirateCommunityApp.xcodeproj", "project.pbxproj");
  const text = readFileSync(pbxPath, "utf8");
  const declared = new Set<string>();
  for (const match of text.matchAll(/^\s*([0-9A-F]{24})(?:\s+\/\*.*?\*\/)?\s*=\s*\{/gm)) {
    declared.add(match[1]!);
  }
  assert.ok(declared.size >= 25, "expected declared Xcode objects");
  for (const match of text.matchAll(/\b([0-9A-F]{24})\b/g)) {
    assert.ok(declared.has(match[1]!), `undeclared Xcode object ID ${match[1]}`);
  }
  const requiredPaths = [
    "Package.swift",
    "Config/Generated.xcconfig",
    "PirateCommunityApp/Info.plist",
    "PirateCommunityApp/PirateCommunityApp.swift",
    "PirateCommunityApp/AppViewModel.swift",
    "PirateCommunityApp/AudioPlayerController.swift",
    "PirateCommunityApp/CommunityHomeView.swift",
    "PirateCommunityApp/SongDetailView.swift",
    "PirateCommunityApp/MiniPlayerBar.swift",
    "PirateCommunityApp/PinnedImageView.swift",
    "PirateCommunityApp/Theme.swift",
    "PirateCommunityApp/Resources/community-app-config.json",
    "PirateCommunityApp/Assets.xcassets/AppIcon.appiconset/icon-1024.png",
    "PirateCommunityAppTests/Fixtures/wire-vectors.json",
  ];
  for (const rel of requiredPaths) {
    assert.ok(existsSync(join(iosDir, rel)), `missing generated iOS file ${rel}`);
  }
}

test("generates two distinct communities reproducibly and verifies receipts", async () => {
  await withScratchDir((root) => {
    const outAlpha1 = join(root, "alpha-1");
    const outAlpha2 = join(root, "alpha-2");
    const outBeta = join(root, "beta");

    const alphaReceipt1 = scaffoldCommunityApp({
      inputPath: ALPHA_INPUT,
      outDir: outAlpha1,
    });
    const alphaReceipt2 = scaffoldCommunityApp({
      inputPath: ALPHA_INPUT,
      outDir: outAlpha2,
    });
    const betaReceipt = scaffoldCommunityApp({
      inputPath: BETA_INPUT,
      outDir: outBeta,
    });

    assert.deepEqual(alphaReceipt1, alphaReceipt2);
    assert.equal(
      readFileSync(join(outAlpha1, "scaffold-receipt.json"), "utf8"),
      readFileSync(join(outAlpha2, "scaffold-receipt.json"), "utf8"),
    );

    assert.notEqual(alphaReceipt1.communityId, betaReceipt.communityId);
    assert.notEqual(alphaReceipt1.canonicalOrigin, betaReceipt.canonicalOrigin);
    assert.notEqual(alphaReceipt1.iosBundleId, betaReceipt.iosBundleId);
    assert.notEqual(alphaReceipt1.androidApplicationId, betaReceipt.androidApplicationId);

    assert.equal(verifyScaffoldOutput(outAlpha1).checkedFiles, alphaReceipt1.files.length);
    assert.equal(verifyScaffoldOutput(outBeta).checkedFiles, betaReceipt.files.length);
    assertXcodeProjectIntegrity(join(outAlpha1, "ios"));
    assertXcodeProjectIntegrity(join(outBeta, "ios"));
    assert.equal(lstatSync(join(outAlpha1, "android/gradlew")).mode & 0o777, 0o755);
    assert.equal(lstatSync(join(outBeta, "android/gradlew")).mode & 0o777, 0o755);

    // Wire vectors must be copied verbatim byte-for-byte into both platforms.
    assert.deepEqual(
      readFileSync(join(outAlpha1, "ios/PirateCommunityAppTests/Fixtures/wire-vectors.json")),
      readFileSync(WIRE_VECTORS_PATH),
    );
    assert.deepEqual(
      readFileSync(join(outAlpha1, "android/app/src/test/resources/wire-vectors.json")),
      readFileSync(WIRE_VECTORS_PATH),
    );

    // Generated xcconfig and Android branding carry community-specific identity, no secrets.
    const alphaXcconfig = readFileSync(join(outAlpha1, "ios/Config/Generated.xcconfig"), "utf8");
    assert.match(alphaXcconfig, /PRODUCT_BUNDLE_IDENTIFIER = club\.example\.alpha\.listener/);
    assert.match(alphaXcconfig, /INFOPLIST_KEY_CFBundleDisplayName = Alpha Sound Club/);
    assert.match(alphaXcconfig, /SWIFT_VERSION = 5\.0/);
    assert.doesNotMatch(alphaXcconfig, /\{\{PIRATE_/);

    const betaXcconfig = readFileSync(join(outBeta, "ios/Config/Generated.xcconfig"), "utf8");
    assert.match(betaXcconfig, /PRODUCT_BUNDLE_IDENTIFIER = net\.example\.harbor\.listener/);
    assert.match(betaXcconfig, /INFOPLIST_KEY_CFBundleDisplayName = @Harbor's Echo & Beats/);

    const betaBranding = readFileSync(
      join(outBeta, "android/app/src/main/res/values/generated_branding.xml"),
      "utf8",
    );
    assert.match(betaBranding, /\\@Harbor\\'s Echo &amp; Beats/);
    assert.match(betaBranding, /\\?Harbor\\'s/);

    // Existing output directory must be refused.
    assert.throws(
      () => scaffoldCommunityApp({ inputPath: ALPHA_INPUT, outDir: outAlpha1 }),
      (error: unknown) => error instanceof MobileContractError && error.code === "output_directory_exists",
    );

    // Tampering with any generated file fails receipt verification.
    writeFileSync(join(outAlpha2, "ios/Config/Generated.xcconfig"), alphaXcconfig + "\n// tamper\n");
    assert.throws(
      () => verifyScaffoldOutput(outAlpha2),
      (error: unknown) => error instanceof MobileContractError && error.code === "scaffold_file_digest_mismatch",
    );

    // Receipt with empty files inventory or missing required config must be rejected.
    const emptyDir = join(root, "empty-receipt");
    mkdirSync(emptyDir);
    writeFileSync(
      join(emptyDir, "scaffold-receipt.json"),
      JSON.stringify({ ...alphaReceipt1, files: [] }),
    );
    assert.throws(
      () => verifyScaffoldOutput(emptyDir),
      (error: unknown) => error instanceof MobileContractError && error.code === "invalid_scaffold_receipt",
    );

    // Receipt whose runtime config templateDigest diverges must be rejected.
    const badDigestDir = join(root, "bad-template-digest");
    scaffoldCommunityApp({ inputPath: ALPHA_INPUT, outDir: badDigestDir, platforms: ["ios"] });
    const cfgPath = join(badDigestDir, "ios/PirateCommunityApp/Resources/community-app-config.json");
    const mutatedCfg = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
    mutatedCfg.templateDigest = "0".repeat(64);
    const mutatedBytes = Buffer.from(JSON.stringify(mutatedCfg, null, 2) + "\n", "utf8");
    writeFileSync(cfgPath, mutatedBytes);
    const mutatedReceipt = JSON.parse(readFileSync(join(badDigestDir, "scaffold-receipt.json"), "utf8")) as any;
    const cfgEntry = mutatedReceipt.files.find((f: any) => f.path === "ios/PirateCommunityApp/Resources/community-app-config.json");
    cfgEntry.sha256 = createHash("sha256").update(mutatedBytes).digest("hex");
    cfgEntry.bytes = mutatedBytes.byteLength;
    writeFileSync(join(badDigestDir, "scaffold-receipt.json"), JSON.stringify(mutatedReceipt, null, 2));
    assert.throws(
      () => verifyScaffoldOutput(badDigestDir),
      (error: unknown) => error instanceof MobileContractError && error.code === "runtime_config_receipt_mismatch",
    );
  });
});

test("android string-resource escaping handles apostrophes, XML entities, and leading @ or ?", () => {
  assert.equal(
    escapeAndroidStringResource("@Harbor's Echo & Beats"),
    "\\@Harbor\\'s Echo &amp; Beats",
  );
  assert.equal(escapeAndroidStringResource("?Harbor's"), "\\?Harbor\\'s");
  assert.equal(escapeAndroidStringResource("Plain Club"), "Plain Club");
  assert.equal(escapeAndroidStringResource("A & B <C>"), "A &amp; B &lt;C&gt;");
});

test("refuses malformed community-app inputs, gated features, bad icons, and symlink escapes", async () => {
  const base = JSON.parse(readFileSync(ALPHA_INPUT, "utf8")) as Record<string, any>;

  const badCases: Array<[string, (draft: Record<string, any>) => void, string]> = [
    ["wrong_schema", (d) => { d.schema = "pirate.community-app-input/2"; }, "invalid_schema"],
    ["zero_community_id", (d) => { d.communityId = "0x" + "0".repeat(64); }, "invalid_community_id"],
    ["http_origin", (d) => { d.canonicalOrigin = "http://alpha.example.club"; }, "invalid_canonical_origin"],
    ["loopback_origin", (d) => { d.canonicalOrigin = "https://localhost:8443"; }, "invalid_canonical_origin"],
    ["origin_with_path", (d) => { d.canonicalOrigin = "https://alpha.example.club/api"; }, "invalid_canonical_origin"],
    ["short_commit", (d) => { d.sourceCommit = "5f686caf7"; }, "invalid_source_commit"],
    ["apple_bundle_id", (d) => { d.ios.bundleId = "com.apple.alpha.listener"; }, "invalid_ios_bundle_id"],
    ["reserved_android_segment", (d) => { d.android.applicationId = "club.class.listener"; }, "invalid_android_application_id"],
    ["invalid_theme_color", (d) => { d.branding.accentHex = "orange"; }, "invalid_theme_color"],
    ["wallet_enabled", (d) => { d.features.wallet = true; }, "unsupported_feature_enabled"],
    ["rewards_enabled", (d) => { d.features.rewards = true; }, "unsupported_feature_enabled"],
    ["public_video_enabled", (d) => { d.features.publicVideo = true; }, "unsupported_feature_enabled"],
    ["extra_top_key", (d) => { d.aliases = { hns: "club.alpha" }; }, "invalid_community_app_input"],
    ["traversal_icon_path", (d) => { d.branding.iconPath = "../icon.png"; }, "invalid_icon_asset"],
    ["http_privacy_url", (d) => { d.legal.privacyPolicyUrl = "http://alpha.example.club/privacy"; }, "invalid_legal_url"],
  ];

  for (const [label, mutate, expectedCode] of badCases) {
    const draft = structuredClone(base);
    mutate(draft);
    assert.throws(
      () => validateCommunityAppInput(draft),
      (error: unknown) => error instanceof MobileContractError && error.code === expectedCode,
      label,
    );
  }

  await withScratchDir((root) => {
    // Undersized icon (< 1024px) must be rejected.
    const smallDir = join(root, "small-icon");
    mkdirSync(smallDir);
    const smallInput = structuredClone(base);
    delete smallInput.branding.adaptiveForegroundPath;
    writeFileSync(join(smallDir, "community-app.json"), JSON.stringify(smallInput));
    writeFileSync(join(smallDir, "icon-1024.png"), makeTinyPng(512));
    assert.throws(
      () =>
        scaffoldCommunityApp({
          inputPath: join(smallDir, "community-app.json"),
          outDir: join(root, "out-small"),
          platforms: ["ios"],
        }),
      (error: unknown) => error instanceof MobileContractError && error.code === "invalid_icon_asset",
    );

    // Corrupt PNG (valid 1024x1024 IHDR header, corrupted IDAT bytes) must be rejected.
    const corruptDir = join(root, "corrupt-icon");
    mkdirSync(corruptDir);
    writeFileSync(join(corruptDir, "community-app.json"), JSON.stringify(smallInput));
    const validPng = Buffer.from(readFileSync(join(dirname(ALPHA_INPUT), "icon-1024.png")));
    validPng[validPng.length - 20] ^= 0xff;
    writeFileSync(join(corruptDir, "icon-1024.png"), validPng);
    assert.throws(
      () =>
        scaffoldCommunityApp({
          inputPath: join(corruptDir, "community-app.json"),
          outDir: join(root, "out-corrupt"),
          platforms: ["ios"],
        }),
      (error: unknown) => error instanceof MobileContractError && error.code === "invalid_icon_asset",
    );

    // Symlink escaping input directory must be rejected.
    const outsidePng = join(root, "outside.png");
    copyFileSync(join(dirname(ALPHA_INPUT), "icon-1024.png"), outsidePng);
    const symDir = join(root, "symlink-icon");
    mkdirSync(symDir);
    writeFileSync(join(symDir, "community-app.json"), JSON.stringify(smallInput));
    symlinkSync(outsidePng, join(symDir, "icon-1024.png"));
    assert.throws(
      () =>
        scaffoldCommunityApp({
          inputPath: join(symDir, "community-app.json"),
          outDir: join(root, "out-sym"),
          platforms: ["ios"],
        }),
      (error: unknown) => error instanceof MobileContractError && error.code === "invalid_icon_asset",
    );
  });
});

test("shared wire-vectors.json matches apps/web/src/listener/model.ts behavior", async () => {
  const vectors = JSON.parse(readFileSync(WIRE_VECTORS_PATH, "utf8")) as Record<string, any>;
  const pinned = vectors.pinned as { communityId: string; canonicalOrigin: string };
  const entrance = {
    schema: "pirate.listener-entrance-config/1" as const,
    canonicalOrigin: pinned.canonicalOrigin,
    expectedCommunityId: pinned.communityId,
  };

  for (const item of vectors.bootstrapCases as any[]) {
    if (item.expect === "accept") {
      const parsed = verifyListenerBootstrap(item.body, entrance);
      assert.equal(parsed.communityId, item.expectedCommunityId, item.id);
      assert.equal(parsed.canonicalOrigin, item.expectedCanonicalOrigin, item.id);
      assert.equal(Boolean(parsed.publicVideo), item.expectedPublicVideo, item.id);
    } else {
      assert.throws(() => verifyListenerBootstrap(item.body, entrance), new RegExp(item.errorCode), item.id);
    }
  }

  for (const item of vectors.audioUrlCases as any[]) {
    if (item.expect === "accept") {
      assert.equal(
        canonicalAudioUrl(pinned.canonicalOrigin, item.postId, item.rawUrl),
        item.expectedUrl,
        item.id,
      );
    } else {
      assert.throws(
        () => canonicalAudioUrl(pinned.canonicalOrigin, item.postId, item.rawUrl),
        new RegExp(item.errorCode),
        item.id,
      );
    }
  }

  const validBoot = (vectors.bootstrapCases as any[]).find((c) => c.id === "valid_v1").body;
  const validCommunity = {
    communityId: pinned.communityId,
    name: "Alpha Sound Club",
    description: "Songs",
    lang: "en",
    dir: "ltr",
  };

  for (const item of vectors.feedCases as any[]) {
    const fetcher = (async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/.well-known/pirate-client.json") return Response.json(validBoot);
      if (url.pathname === "/api/public/community") return Response.json(validCommunity);
      if (url.pathname === "/api/feed") return Response.json(item.body);
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    if (item.expect === "accept") {
      const snap = await fetchListenerCommunity(entrance, fetcher);
      assert.deepEqual(snap.feed.posts.map((p) => p.manifest.postId), item.expectedSongIds, item.id);
      assert.equal(snap.rows.length, item.expectedRowCount, item.id);
      assert.equal(snap.feed.older ?? null, item.expectedOlder, item.id);
      if (item.expectedArtworkByPostId) {
        const actualArt = Object.fromEntries(
          snap.feed.posts
            .filter((p) => p.artworkUrl)
            .map((p) => [p.manifest.postId, p.artworkUrl]),
        );
        assert.deepEqual(actualArt, item.expectedArtworkByPostId, item.id);
      }
    } else {
      await assert.rejects(
        () => fetchListenerCommunity(entrance, fetcher),
        new RegExp(item.errorCode),
        item.id,
      );
    }
  }

  const baseSnap = {
    boot: verifyListenerBootstrap(validBoot, entrance),
    community: { ...validCommunity, dir: "ltr" as const },
    feed: { schema: "pirate.community-feed/1" as const, communityId: pinned.communityId, posts: [] },
    rows: [],
  };

  for (const item of vectors.songPageCases as any[]) {
    const fetcher = (async () => Response.json(item.body)) as typeof fetch;
    if (item.expect === "accept") {
      const page = await fetchOlderSongs(baseSnap, item.after, () => true, undefined, fetcher);
      assert.deepEqual(page.posts.map((p) => p.manifest.postId), item.expectedSongIds, item.id);
      assert.equal(page.next, item.expectedNext, item.id);
    } else if (item.id !== "reject_previously_seen_cursor") {
      // Single-page listener helper checks next !== after; stateful mobile clients also reject earlier cursors.
      await assert.rejects(
        () => fetchOlderSongs(baseSnap, item.after, () => true, undefined, fetcher),
        new RegExp(item.errorCode),
        item.id,
      );
    }
  }

  for (const item of vectors.linkedSongCases as any[]) {
    const fetcher = (async () => Response.json(item.body)) as typeof fetch;
    if (item.expect === "accept") {
      const found = await fetchLinkedSong(baseSnap, item.requestedPostId, () => true, undefined, fetcher);
      assert.equal(found?.posts[0]?.manifest.postId, item.expectedPostId, item.id);
    } else {
      await assert.rejects(
        () => fetchLinkedSong(baseSnap, item.requestedPostId, () => true, undefined, fetcher),
        new RegExp(item.errorCode),
        item.id,
      );
    }
  }

  for (const item of vectors.authorsCases as any[]) {
    const requestedIds: string[] = item.requestedIds;
    const posts = requestedIds.map((authorId, idx) => {
      const postId = `0x${String(idx + 1).repeat(64)}`;
      return {
        manifest: {
          schema: "pirate.community-post/4",
          postId,
          authorId,
          title: `Song ${idx + 1}`,
          language: "en",
          rating: "general",
        },
        audioUrl: `/api/public/posts/${postId}/audio`,
        transactionHash: `0x${"9".repeat(64)}`,
      };
    });
    const fetcher = (async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/.well-known/pirate-client.json") return Response.json(validBoot);
      if (url.pathname === "/api/public/community") return Response.json(validCommunity);
      if (url.pathname === "/api/feed") {
        return Response.json({
          schema: "pirate.community-feed/1",
          communityId: pinned.communityId,
          posts,
        });
      }
      if (url.pathname === "/api/public/authors") return Response.json(item.body);
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const snap = await fetchListenerCommunity(entrance, fetcher);
    if (item.expect === "accept") {
      assert.ok(snap.authors, item.id);
      const actual = Object.fromEntries(
        snap.authors!.rows.map((r) => [r.authorId, r.displayName ?? null]),
      );
      assert.deepEqual(actual, item.expectedDisplayNamesByAuthorId, item.id);
    } else {
      // listener/model.ts catches decode failures in fetchPublicAuthors and fails open to undefined.
      assert.equal(snap.authors, undefined, item.id);
    }
  }
});

test("template logic files contain zero unreplaced template tokens", () => {
  const tokenPattern = /\{\{PIRATE_[A-Z0-9_]+\}\}/;
  for (const rel of [
    "Sources/PirateListenerCore/MobileAppConfig.swift",
    "Sources/PirateListenerCore/ListenerWireDecoders.swift",
    "Sources/PirateListenerCore/PinnedHTTPClient.swift",
    "Sources/PirateListenerCore/AudioByteRangeReader.swift",
    "Sources/PirateListenerCore/CommunityListenerStore.swift",
    "PirateCommunityApp/PirateCommunityApp.swift",
    "PirateCommunityApp/AppViewModel.swift",
    "PirateCommunityApp/AudioPlayerController.swift",
    "PirateCommunityApp/CommunityHomeView.swift",
    "PirateCommunityApp/SongDetailView.swift",
    "PirateCommunityApp/MiniPlayerBar.swift",
    "PirateCommunityApp/PinnedImageView.swift",
    "PirateCommunityApp/Theme.swift",
  ]) {
    const content = readFileSync(join(IOS_TEMPLATE, rel), "utf8");
    assert.doesNotMatch(content, tokenPattern, rel);
  }
  for (const rel of [
    "app/src/main/java/club/pirate/community/listener/ListenerWire.kt",
    "app/src/main/java/club/pirate/community/listener/PublicApi.kt",
    "app/src/main/java/club/pirate/community/listener/ListenerModel.kt",
    "app/src/main/java/club/pirate/community/listener/MainActivity.kt",
    "app/src/main/java/club/pirate/community/listener/PlaybackService.kt",
  ]) {
    const content = readFileSync(join(ANDROID_TEMPLATE, rel), "utf8");
    assert.doesNotMatch(content, tokenPattern, rel);
  }
  const digest = createHash("sha256").update(readFileSync(WIRE_VECTORS_PATH)).digest("hex");
  assert.match(digest, /^[0-9a-f]{64}$/);
});

test("CLI generate and verify commands run offline for both platforms and enforce gradlew mode", async () => {
  await withScratchDir((root) => {
    const outDir = join(root, "cli-alpha");
    const script = join(MOBILE_ROOT, "scripts", "scaffold-community-app.ts");
    const genOut = execFileSync(
      process.execPath,
      [script, "generate", "--input", ALPHA_INPUT, "--out-dir", outDir],
      { encoding: "utf8" },
    );
    const receipt = JSON.parse(genOut) as { schema: string; communityId: string; files: unknown[] };
    assert.equal(receipt.schema, "pirate.mobile-scaffold-receipt/1");
    assert.equal(receipt.files.length, 105);

    const verifyOut = execFileSync(
      process.execPath,
      [script, "verify", "--out-dir", outDir],
      { encoding: "utf8" },
    );
    const verified = JSON.parse(verifyOut) as { ok: boolean; checkedFiles: number };
    assert.equal(verified.ok, true);
    assert.equal(verified.checkedFiles, 105);

    // Semantic negative checks on iOS PrivacyInfo.xcprivacy with refreshed receipt digests.
    const privacyPath = join(outDir, "ios/PirateCommunityApp/PrivacyInfo.xcprivacy");
    const originalPrivacy = readFileSync(privacyPath, "utf8");
    assert.ok(originalPrivacy.includes("<key>NSPrivacyTracking</key>"));
    assert.ok(
      existsSync(
        join(outDir, "ios/PirateCommunityApp.xcodeproj/xcshareddata/xcschemes/PirateCommunityApp.xcscheme"),
      ),
    );
    const receiptPath = join(outDir, "scaffold-receipt.json");
    const originalReceipt = readFileSync(receiptPath, "utf8");
    const rewriteWithReceipt = (relPath: string, content: string) => {
      writeFileSync(join(outDir, relPath), content, "utf8");
      const mutated = JSON.parse(originalReceipt) as {
        files: Array<{ path: string; sha256: string; bytes: number }>;
      };
      const entry = mutated.files.find((f) => f.path === relPath)!;
      entry.sha256 = createHash("sha256").update(content, "utf8").digest("hex");
      entry.bytes = Buffer.byteLength(content, "utf8");
      writeFileSync(receiptPath, JSON.stringify(mutated, null, 2) + "\n", "utf8");
    };
    const invalidPrivacyCases = [
      originalPrivacy.replace("<key>NSPrivacyAccessedAPITypes</key>", ""),
      originalPrivacy.replace("<false/>", "<string>false</string>"),
      originalPrivacy.replace("<false/>", "<true/>"),
      originalPrivacy.replace(
        "<key>NSPrivacyAccessedAPITypes</key>",
        "<!-- <key>NSPrivacyAccessedAPITypes</key> -->",
      ),
      originalPrivacy.replace("</plist>", ""),
    ];
    for (const mutatedPrivacy of invalidPrivacyCases) {
      rewriteWithReceipt("ios/PirateCommunityApp/PrivacyInfo.xcprivacy", mutatedPrivacy);
      assert.throws(
        () => verifyScaffoldOutput(outDir),
        (error: unknown) =>
          error instanceof MobileContractError && error.code === "invalid_ios_privacy_manifest",
      );
    }
    writeFileSync(privacyPath, originalPrivacy, "utf8");
    writeFileSync(receiptPath, originalReceipt, "utf8");

    const gradlewPath = join(outDir, "android/gradlew");
    assert.equal(lstatSync(gradlewPath).mode & 0o777, 0o755);
    chmodSync(gradlewPath, 0o644);
    assert.throws(
      () => verifyScaffoldOutput(outDir),
      (error: unknown) => error instanceof MobileContractError && error.code === "scaffold_file_mode_mismatch",
    );
  });
});

test("Stage 2 signIn gating emits Android debug callback manifest only when enabled and rejects invalid combinations", async () => {
  await withScratchDir((root) => {
    const base = JSON.parse(readFileSync(ALPHA_INPUT, "utf8")) as Record<string, any>;
    const inputDir = join(root, "inputs");
    mkdirSync(inputDir, { recursive: true });
    cpSync(join(dirname(ALPHA_INPUT), "icon-1024.png"), join(inputDir, "icon-1024.png"));
    cpSync(join(dirname(ALPHA_INPUT), "adaptive-foreground.png"), join(inputDir, "adaptive-foreground.png"));

    // 1. Disabled input (explicit signIn: false) must omit signIn & mobileAuth and emit no debug manifest.
    const disabledPath = join(inputDir, "disabled.json");
    writeFileSync(
      disabledPath,
      JSON.stringify({ ...base, features: { ...base.features, signIn: false } }, null, 2),
    );
    const disabledOut = join(root, "out-disabled");
    const disabledReceipt = scaffoldCommunityApp({
      inputPath: disabledPath,
      outDir: disabledOut,
      platforms: ["android"],
    });
    assert.equal(disabledReceipt.files.length, 78);
    const disabledCfg = JSON.parse(
      readFileSync(join(disabledOut, "android/app/src/main/assets/community-app-config.json"), "utf8"),
    ) as Record<string, any>;
    assert.deepEqual(disabledCfg.features, { songsListener: true });
    assert.equal(disabledCfg.mobileAuth, undefined);
    assert.equal(existsSync(join(disabledOut, "android/app/src/debug/AndroidManifest.xml")), false);
    assert.equal(verifyScaffoldOutput(disabledOut).checkedFiles, disabledReceipt.files.length);

    // 2. Stray mobileAuth with signIn disabled must fail validation.
    assert.throws(
      () =>
        validateCommunityAppInput({
          ...base,
          mobileAuth: { callbackPath: "/mobile/callback", scopes: ["session:read"] },
        }),
      (error: unknown) => error instanceof MobileContractError && error.code === "unexpected_mobile_auth",
    );

    // 3. Enabled signIn without mobileAuth must fail validation.
    assert.throws(
      () =>
        validateCommunityAppInput({
          ...base,
          features: { ...base.features, signIn: true },
        }),
      (error: unknown) => error instanceof MobileContractError && error.code === "invalid_mobile_auth_config",
    );

    // 4. Enabled Android-only input with explicit port emits debug AndroidManifest.xml with port and verifies cleanly.
    const enabledPath = join(inputDir, "enabled.json");
    writeFileSync(
      enabledPath,
      JSON.stringify(
        {
          ...base,
          canonicalOrigin: "https://listener.test:8443",
          android: { ...base.android, applicationId: "club.pirate.e2e.listener" },
          features: { ...base.features, signIn: true },
          mobileAuth: { callbackPath: "/mobile/callback", scopes: ["session:read"] },
        },
        null,
        2,
      ),
    );
    // Must refuse iOS generation when signIn is enabled.
    assert.throws(
      () =>
        scaffoldCommunityApp({
          inputPath: enabledPath,
          outDir: join(root, "out-ios-refused"),
          platforms: ["ios", "android"],
        }),
      (error: unknown) => error instanceof MobileContractError && error.code === "unsupported_ios_sign_in",
    );

    const enabledOut = join(root, "out-enabled");
    const enabledReceipt = scaffoldCommunityApp({
      inputPath: enabledPath,
      outDir: enabledOut,
      platforms: ["android"],
    });
    assert.equal(enabledReceipt.files.length, 79);
    const enabledCfg = JSON.parse(
      readFileSync(join(enabledOut, "android/app/src/main/assets/community-app-config.json"), "utf8"),
    ) as Record<string, any>;
    assert.deepEqual(enabledCfg.features, { songsListener: true, signIn: true });
    assert.deepEqual(enabledCfg.mobileAuth, {
      callbackPath: "/mobile/callback",
      scopes: ["session:read"],
    });
    const generatedBranding = readFileSync(
      join(enabledOut, "android/app/src/main/res/values/generated_branding.xml"),
      "utf8",
    );
    assert.doesNotMatch(generatedBranding, /pirate_callback_host|pirate_sign_in_enabled/);
    const generatedDebugAuth = readFileSync(
      join(enabledOut, "android/app/src/debug/res/values/generated_mobile_auth.xml"),
      "utf8",
    );
    assert.match(generatedDebugAuth, /name="pirate_callback_host"[^>]*>listener\.test</);
    assert.match(generatedDebugAuth, /name="pirate_sign_in_enabled">true</);

    const debugManifest = readFileSync(
      join(enabledOut, "android/app/src/debug/AndroidManifest.xml"),
      "utf8",
    );
    assert.match(debugManifest, /club\.pirate\.community\.listener\.MobileCallbackActivity/);
    assert.match(debugManifest, /android:enabled="@bool\/pirate_sign_in_enabled"/);
    assert.match(debugManifest, /android:autoVerify="true"/);
    assert.match(debugManifest, /android:host="@string\/pirate_callback_host"/);
    assert.match(debugManifest, /android:port="8443"/);
    assert.match(debugManifest, /android:path="\/mobile\/callback"/);
    assert.doesNotMatch(debugManifest, /RECORD_AUDIO/);
    assert.equal(verifyScaffoldOutput(enabledOut).checkedFiles, enabledReceipt.files.length);

    // 4b. Opt-in debug private Study requires signIn + ["session:read", "study:private"], emits RECORD_AUDIO in debug manifest only, and rejects iOS.
    assert.throws(
      () => validateCommunityAppInput({ ...base, features: { ...base.features, study: true } }),
      (error: unknown) => error instanceof MobileContractError && error.code === "invalid_mobile_auth_config",
    );
    assert.throws(
      () =>
        validateCommunityAppInput({
          ...base,
          features: { ...base.features, signIn: true, study: false },
          mobileAuth: { callbackPath: "/mobile/callback", scopes: ["session:read", "study:private"] },
        }),
      (error: unknown) => error instanceof MobileContractError && error.code === "invalid_mobile_auth_config",
    );
    const studyEnabledPath = join(inputDir, "study-enabled.json");
    writeFileSync(
      studyEnabledPath,
      JSON.stringify(
        {
          ...base,
          canonicalOrigin: "https://listener.test:8443",
          android: { ...base.android, applicationId: "club.pirate.e2e.study" },
          features: { ...base.features, signIn: true, study: true },
          mobileAuth: { callbackPath: "/mobile/callback", scopes: ["session:read", "study:private"] },
        },
        null,
        2,
      ),
    );
    assert.throws(
      () =>
        scaffoldCommunityApp({
          inputPath: studyEnabledPath,
          outDir: join(root, "out-study-ios-refused"),
          platforms: ["ios", "android"],
        }),
      (error: unknown) => error instanceof MobileContractError && error.code === "unsupported_ios_sign_in",
    );
    const studyOut = join(root, "out-study-enabled");
    const studyReceipt = scaffoldCommunityApp({
      inputPath: studyEnabledPath,
      outDir: studyOut,
      platforms: ["android"],
    });
    assert.equal(studyReceipt.files.length, 79);
    const studyCfg = JSON.parse(
      readFileSync(join(studyOut, "android/app/src/main/assets/community-app-config.json"), "utf8"),
    ) as Record<string, any>;
    assert.deepEqual(studyCfg.features, { songsListener: true, signIn: true, study: true });
    assert.deepEqual(studyCfg.mobileAuth, {
      callbackPath: "/mobile/callback",
      scopes: ["session:read", "study:private"],
    });
    const studyDebugAuth = readFileSync(
      join(studyOut, "android/app/src/debug/res/values/generated_mobile_auth.xml"),
      "utf8",
    );
    assert.match(studyDebugAuth, /name="pirate_study_enabled">true</);
    const studyDebugManifest = readFileSync(
      join(studyOut, "android/app/src/debug/AndroidManifest.xml"),
      "utf8",
    );
    assert.match(studyDebugManifest, /android\.permission\.RECORD_AUDIO/);
    assert.equal(verifyScaffoldOutput(studyOut).checkedFiles, studyReceipt.files.length);

    // 5. Enabled Android-only input without explicit port omits android:port attribute.
    const defaultPortPath = join(inputDir, "enabled-443.json");
    writeFileSync(
      defaultPortPath,
      JSON.stringify(
        {
          ...base,
          features: { ...base.features, signIn: true },
          mobileAuth: { callbackPath: "/mobile/callback", scopes: ["session:read"] },
        },
        null,
        2,
      ),
    );
    const defaultPortOut = join(root, "out-enabled-443");
    scaffoldCommunityApp({
      inputPath: defaultPortPath,
      outDir: defaultPortOut,
      platforms: ["android"],
    });
    const manifest443 = readFileSync(
      join(defaultPortOut, "android/app/src/debug/AndroidManifest.xml"),
      "utf8",
    );
    assert.doesNotMatch(manifest443, /android:port=/);
    assert.equal(verifyScaffoldOutput(defaultPortOut).checkedFiles, enabledReceipt.files.length);

    // 6. Semantic negative checks on Android debug callback XML in both enabled and disabled modes.
    const mutateDebugAuthXml = (targetDir: string, transform: (xml: string) => string) => {
      const rel = "android/app/src/debug/res/values/generated_mobile_auth.xml";
      const filePath = join(targetDir, rel);
      const receiptPath = join(targetDir, "scaffold-receipt.json");
      const origXml = readFileSync(filePath, "utf8");
      const origReceipt = readFileSync(receiptPath, "utf8");
      const nextXml = transform(origXml);
      writeFileSync(filePath, nextXml, "utf8");
      const mutated = JSON.parse(origReceipt) as {
        files: Array<{ path: string; sha256: string; bytes: number }>;
      };
      const entry = mutated.files.find((f) => f.path === rel)!;
      entry.sha256 = createHash("sha256").update(nextXml, "utf8").digest("hex");
      entry.bytes = Buffer.byteLength(nextXml, "utf8");
      writeFileSync(receiptPath, JSON.stringify(mutated, null, 2) + "\n", "utf8");
      try {
        assert.throws(
          () => verifyScaffoldOutput(targetDir),
          (error: unknown) =>
            error instanceof MobileContractError &&
            error.code === "debug_mobile_auth_resources_mismatch",
        );
      } finally {
        writeFileSync(filePath, origXml, "utf8");
        writeFileSync(receiptPath, origReceipt, "utf8");
      }
    };
    mutateDebugAuthXml(enabledOut, (xml) => xml.replace("listener.test", "evil.test"));
    mutateDebugAuthXml(enabledOut, (xml) => xml.replace('pirate_sign_in_enabled">true<', 'pirate_sign_in_enabled">false<'));
    mutateDebugAuthXml(enabledOut, (xml) => xml.replace('pirate_study_enabled">false<', 'pirate_study_enabled">true<'));
    mutateDebugAuthXml(disabledOut, (xml) => xml.replace("alpha.example.club", "evil.test"));
    mutateDebugAuthXml(disabledOut, (xml) => xml.replace('pirate_sign_in_enabled">false<', 'pirate_sign_in_enabled">true<'));
  });
});

test("shared mobile CI path selector matches all mobile-affecting files and ignores unrelated files", () => {
  for (const relevant of [
    "mobile/scripts/scaffold-community-app.ts",
    "mobile/templates/android/check-apk.mjs",
    "packages/community/mobile-auth.ts",
    "packages/community/blocks.ts",
    "packages/community/ordinary-sign-in.ts",
    "services/community-mobile-auth.ts",
    "services/mobile-auth-bridge.generated.ts",
    "services/mobile-private-session.ts",
    "services/community-application.ts",
    "services/study-v5-http.ts",
    "services/study-community-api.ts",
    "services/study-spoken.ts",
    "apps/web/src/mobile/auth-entry.ts",
    "apps/web/scripts/build-mobile-auth.ts",
    "apps/web/src/listener/model.ts",
    "apps/web/src/telegram/guest-trial-audio/manifest.json",
    "apps/web/src/telegram/guest-trial-audio/song-harbor-lights.mp3",
    "mobile/preview/android/build.gradle.kts",
    "apps/web/package-lock.json",
    "package-lock.json",
    "apps/community-wizard/infra/migrations/0033_mobile_auth.sql",
    "harness/package-migrations.ts",
    "test/fixtures/web2-first-song.ts",
    "harness/ci/mobile-paths.mjs",
    "harness/ci/draft-tests.mjs",
    ".github/workflows/ci.yml",
    ".github/workflows/draft.yml",
    ".github/workflows/mobile.yml",
  ]) {
    assert.equal(isMobileRelevantPath(relevant), true, `expected mobile-relevant: ${relevant}`);
  }
  for (const unrelated of [
    "README.md",
    "contracts/PiratePosts.sol",
    "apps/web/src/live/entry.tsx",
    "apps/community-wizard/infra/migrations/0032_drawing_sender.sql",
    "docs/BARE-SERVER-GUIDE.md",
    ".github/workflows/study.yml",
  ]) {
    assert.equal(isMobileRelevantPath(unrelated), false, `expected unrelated: ${unrelated}`);
  }
  assert.equal(hasMobileChanges(["README.md", "contracts/PiratePosts.sol"]), false);
  assert.equal(hasMobileChanges(["README.md", "services/community-application.ts"]), true);
});

test("mobile CI path selector detects a file renamed out of mobile/ via --no-renames", async () => {
  const mobilePathsScript = resolve(MOBILE_ROOT, "..", "harness", "ci", "mobile-paths.mjs");
  await withScratchDir((root) => {
    const repo = join(root, "rename-repo");
    mkdirSync(join(repo, "mobile/templates/ios/PirateCommunityApp"), { recursive: true });
    mkdirSync(join(repo, "docs/mobile"), { recursive: true });
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "ci@localhost"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "ci_test"]);
    const src = join(repo, "mobile/templates/ios/PirateCommunityApp/PrivacyInfo.xcprivacy");
    writeFileSync(src, readFileSync(join(IOS_TEMPLATE, "PirateCommunityApp/PrivacyInfo.xcprivacy")));
    execFileSync("git", ["-C", repo, "add", "."]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "initial"]);
    execFileSync("git", [
      "-C",
      repo,
      "mv",
      "mobile/templates/ios/PirateCommunityApp/PrivacyInfo.xcprivacy",
      "docs/mobile/PrivacyInfo.xcprivacy",
    ]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "rename out of mobile"]);
    const out = execFileSync(process.execPath, [mobilePathsScript, "check", "HEAD~1", "HEAD"], {
      cwd: repo,
      encoding: "utf8",
    }).trim();
    assert.equal(out, "true");
  });
});
