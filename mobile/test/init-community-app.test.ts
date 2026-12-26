// Tests for mobile/scripts/init-community-app.ts and mobile/scripts/png-tools.ts.
// Exercises real communityFetch endpoints (bootstrap, community, icon-512.png),
// shared wire-vectors.json accept/reject parity, offline file bootstrap,
// platform-compatible reverse-DNS defaults, Unicode truncation, PNG tRNS & crop-edge
// clamping, error refusals, and end-to-end 1-command init -> scaffold -> verify.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { privateKeyToAccount } from "viem/accounts";
import { validateConfig } from "../../packages/community/config-manifest.ts";
import {
  communityFetch,
  type CommunityDependencies,
  type CommunityEnv,
} from "../../services/community-application.ts";
import { firstSong } from "../../services/first-song-profile.ts";
import { communityRuntime } from "../../test/community-runtime.ts";
import { releasePostsFixture } from "../../test/fixtures/release-posts.ts";
import {
  MobileContractError,
  verifySquarePngIcon,
} from "../contracts/community-app.contract.ts";
import {
  deriveReverseDnsIdentifier,
  initCommunityApp,
} from "../scripts/init-community-app.ts";
import {
  decodePngRgba,
  encodePngRgba,
  resizeSquareRgba,
} from "../scripts/png-tools.ts";
import { verifyScaffoldOutput } from "../scripts/scaffold-community-app.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const MOBILE_ROOT = resolve(TEST_DIR, "..");
const SOURCE_COMMIT = "e6f20c79bee079a8a5ce345e5442d5d1f0ab33ef";
const WIRE_VECTORS_PATH = join(MOBILE_ROOT, "fixtures", "wire-vectors.json");

function buildPngChunk(type: string, body: Buffer): Buffer {
  const out = Buffer.alloc(body.length + 12);
  out.writeUInt32BE(body.length, 0);
  out.write(type, 4, "ascii");
  body.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
  return out;
}

function buildTestPng(options: {
  width: number;
  height: number;
  colorType: number;
  scanlines: Buffer;
  plte?: Buffer;
  trns?: Buffer;
}): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(options.width, 0);
  ihdr.writeUInt32BE(options.height, 4);
  ihdr[8] = 8;
  ihdr[9] = options.colorType;
  const chunks: Buffer[] = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    buildPngChunk("IHDR", ihdr),
  ];
  if (options.plte) chunks.push(buildPngChunk("PLTE", options.plte));
  if (options.trns) chunks.push(buildPngChunk("tRNS", options.trns));
  chunks.push(buildPngChunk("IDAT", deflateSync(options.scanlines)));
  chunks.push(buildPngChunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

async function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "pirate-mobile-init-test-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("deriveReverseDnsIdentifier produces iOS- and Android-valid defaults through full init and verification", async () => {
  const longHost = `https://${"alpha-beta".repeat(6)}.${"gamma-delta".repeat(6)}.example.club`;
  const hosts: readonly [string, string][] = [
    ["https://alpha.example.club", "club.example.alpha.listener"],
    ["https://my-community.example", "example.mycommunity.listener"],
    ["https://new.class.apple.com", "app.apple.classapp.newapp.listener"],
    ["https://123-beats.sound.org:8443", "org.sound.c123beats.listener"],
  ];

  for (const [origin, expected] of hosts) {
    assert.equal(deriveReverseDnsIdentifier(origin), expected);
  }
  const longDerived = deriveReverseDnsIdentifier(longHost);
  assert.ok(longDerived.length <= 128, `derived ID too long: ${longDerived.length}`);
  assert.ok(longDerived.endsWith(".listener"));

  const cid = `0x${"55".repeat(32)}`;
  await withTempDir(async (root) => {
    for (const [idx, origin] of [...hosts.map(([o]) => o), longHost].entries()) {
      const bootstrapFile = join(root, `b-${idx}.json`);
      const communityFile = join(root, `c-${idx}.json`);
      writeFileSync(
        bootstrapFile,
        JSON.stringify({
          schema: "pirate.community-client-config/1",
          communityId: cid,
          canonicalOrigin: origin,
          apiBase: "/api",
          protocolVersions: [1],
          defaultLanguage: "en",
          supportedLanguages: ["en"],
          mirrors: [],
        }),
      );
      writeFileSync(
        communityFile,
        JSON.stringify({
          communityId: cid,
          name: "Default ID Check",
          description: "Verifies both iOS and Android IDs without overrides.",
          posts: [],
        }),
      );
      const outDir = join(root, `input-${idx}`);
      const scaffoldOut = join(root, `apps-${idx}`);
      const result = await initCommunityApp({
        bootstrapFile,
        communityFile,
        outDir,
        scaffoldOutDir: scaffoldOut,
        sourceCommit: SOURCE_COMMIT,
      });
      assert.equal(result.input.ios.bundleId, result.input.android.applicationId);
      assert.equal(result.receipt?.files.length, 105);
      assert.equal(verifyScaffoldOutput(scaffoldOut).checkedFiles, 105);
    }
  });
});

test("PNG decoder honors tRNS for grayscale, RGB, and palette PNGs, rejects invalid tRNS, and resizeSquareRgba clamps to crop", () => {
  // RGBA round-trip
  const rgba = new Uint8Array(4 * 4 * 4);
  for (let i = 0; i < 16; i++) {
    rgba[i * 4] = 249;
    rgba[i * 4 + 1] = 115;
    rgba[i * 4 + 2] = 22;
    rgba[i * 4 + 3] = 255;
  }
  const decodedRgba = decodePngRgba(encodePngRgba(4, 4, rgba));
  assert.deepEqual(decodedRgba.rgba, rgba);

  // Indexed palette (colorType 3) with PLTE + tRNS
  const palPng = buildTestPng({
    width: 2,
    height: 1,
    colorType: 3,
    plte: Buffer.from([10, 20, 30, 240, 100, 12]),
    trns: Buffer.from([128]),
    scanlines: Buffer.from([0, 0, 1]),
  });
  assert.deepEqual([...decodePngRgba(palPng).rgba], [10, 20, 30, 128, 240, 100, 12, 255]);

  // 8-bit grayscale (colorType 0) with tRNS key = 42 -> keyed pixel alpha 0, non-keyed alpha 255
  const grayPng = buildTestPng({
    width: 2,
    height: 1,
    colorType: 0,
    trns: Buffer.from([0x00, 42]),
    scanlines: Buffer.from([0, 42, 99]),
  });
  assert.deepEqual([...decodePngRgba(grayPng).rgba], [42, 42, 42, 0, 99, 99, 99, 255]);

  // 8-bit RGB (colorType 2) with tRNS key = (1, 2, 3) -> keyed alpha 0, non-keyed alpha 255
  const rgbPng = buildTestPng({
    width: 2,
    height: 1,
    colorType: 2,
    trns: Buffer.from([0x00, 1, 0x00, 2, 0x00, 3]),
    scanlines: Buffer.from([0, 1, 2, 3, 1, 2, 4]),
  });
  assert.deepEqual([...decodePngRgba(rgbPng).rgba], [1, 2, 3, 0, 1, 2, 4, 255]);

  // Prohibited tRNS on RGBA (colorType 6) must fail closed
  const badTrnsPng = buildTestPng({
    width: 1,
    height: 1,
    colorType: 6,
    trns: Buffer.from([0x00, 0x00]),
    scanlines: Buffer.from([0, 10, 20, 30, 255]),
  });
  assert.throws(() => decodePngRgba(badTrnsPng), /invalid_png_trns/);

  // Non-square crop edge clamping: 4x2 image with white side margins [W, B, B, W]
  // cropped to its 2x2 black center and resized to 4x4 must contain pure black with zero margin bleed.
  const wide = new Uint8Array(4 * 2 * 4);
  for (let y = 0; y < 2; y++) {
    for (let x = 0; x < 4; x++) {
      const idx = (y * 4 + x) * 4;
      const v = x === 0 || x === 3 ? 255 : 0;
      wide[idx] = v;
      wide[idx + 1] = v;
      wide[idx + 2] = v;
      wide[idx + 3] = 255;
    }
  }
  const resized = resizeSquareRgba({ width: 4, height: 2, rgba: wide }, 4);
  assert.equal(resized.width, 4);
  assert.equal(resized.height, 4);
  for (let i = 0; i < 16; i++) {
    assert.deepEqual(
      [resized.rgba[i * 4], resized.rgba[i * 4 + 1], resized.rgba[i * 4 + 2], resized.rgba[i * 4 + 3]],
      [0, 0, 0, 255],
      `unexpected side-margin bleed at pixel ${i}`,
    );
  }
});

test("initCommunityApp enforces all wire-vectors.json bootstrap and community accept/reject cases", async () => {
  const vectors = JSON.parse(readFileSync(WIRE_VECTORS_PATH, "utf8")) as {
    pinned: { communityId: string; canonicalOrigin: string };
    bootstrapCases: Array<{ id: string; expect: "accept" | "reject"; body: Record<string, unknown> }>;
    communityCases: Array<{ id: string; expect: "accept" | "reject"; body: Record<string, unknown> }>;
  };
  const validBootstrap = vectors.bootstrapCases.find((c) => c.id === "valid_v1")!.body;
  const validCommunity = vectors.communityCases.find((c) => c.id === "valid_inline_posts_and_older")!.body;

  await withTempDir(async (root) => {
    for (const bc of vectors.bootstrapCases) {
      const bPath = join(root, `bc-${bc.id}.json`);
      const cPath = join(root, `bc-${bc.id}-comm.json`);
      writeFileSync(bPath, JSON.stringify(bc.body));
      writeFileSync(cPath, JSON.stringify(validCommunity));
      const outDir = join(root, `bc-out-${bc.id}`);
      const scaffoldOut = join(root, `bc-apps-${bc.id}`);
      if (bc.expect === "accept") {
        const res = await initCommunityApp({
          origin: vectors.pinned.canonicalOrigin,
          bootstrapFile: bPath,
          communityFile: cPath,
          outDir,
          scaffoldOutDir: scaffoldOut,
          sourceCommit: SOURCE_COMMIT,
        });
        assert.equal(res.receipt?.files.length, 105, `bootstrap accept vector ${bc.id}`);
      } else {
        await assert.rejects(
          initCommunityApp({
            origin: vectors.pinned.canonicalOrigin,
            bootstrapFile: bPath,
            communityFile: cPath,
            outDir,
            sourceCommit: SOURCE_COMMIT,
          }),
          (err: unknown) => err instanceof MobileContractError,
          `bootstrap reject vector ${bc.id} was unexpectedly accepted`,
        );
      }
    }

    for (const cc of vectors.communityCases) {
      const bPath = join(root, `cc-${cc.id}-boot.json`);
      const cPath = join(root, `cc-${cc.id}.json`);
      writeFileSync(bPath, JSON.stringify(validBootstrap));
      writeFileSync(cPath, JSON.stringify(cc.body));
      const outDir = join(root, `cc-out-${cc.id}`);
      const scaffoldOut = join(root, `cc-apps-${cc.id}`);
      if (cc.expect === "accept") {
        const res = await initCommunityApp({
          origin: vectors.pinned.canonicalOrigin,
          bootstrapFile: bPath,
          communityFile: cPath,
          outDir,
          scaffoldOutDir: scaffoldOut,
          sourceCommit: SOURCE_COMMIT,
        });
        assert.equal(res.receipt?.files.length, 105, `community accept vector ${cc.id}`);
      } else {
        await assert.rejects(
          initCommunityApp({
            origin: vectors.pinned.canonicalOrigin,
            bootstrapFile: bPath,
            communityFile: cPath,
            outDir,
            sourceCommit: SOURCE_COMMIT,
          }),
          (err: unknown) => err instanceof MobileContractError,
          `community reject vector ${cc.id} was unexpectedly accepted`,
        );
      }
    }
  });
});

test("initCommunityApp truncates display and short names on Unicode boundaries without lone surrogates", async () => {
  const cid = `0x${"66".repeat(32)}`;
  await withTempDir(async (root) => {
    const bPath = join(root, "b.json");
    const cPath = join(root, "c.json");
    writeFileSync(
      bPath,
      JSON.stringify({
        schema: "pirate.community-client-config/1",
        communityId: cid,
        canonicalOrigin: "https://beats.example.club",
        apiBase: "/api",
        protocolVersions: [1],
        defaultLanguage: "en",
        supportedLanguages: ["en"],
        mirrors: [],
      }),
    );
    writeFileSync(
      cPath,
      JSON.stringify({
        communityId: cid,
        name: "123456789012345🎵",
        description: "Emoji boundary test.",
        posts: [],
      }),
    );
    const res = await initCommunityApp({
      bootstrapFile: bPath,
      communityFile: cPath,
      outDir: join(root, "out"),
      sourceCommit: SOURCE_COMMIT,
    });
    assert.equal(res.input.displayName, "123456789012345🎵");
    assert.equal(res.input.shortName, "123456789012345");
    assert.equal(res.input.shortName.isWellFormed(), true);
  });
});

test("initCommunityApp bootstraps from real mounted communityFetch (including icon-512.png) and scaffolds 98 verified files", async (t) => {
  const runtime = await communityRuntime();
  t.after(() => runtime.dispose());

  const publisher = privateKeyToAccount(`0x${"12".repeat(32)}`);
  const deploymentDoc = JSON.parse(
    await readFile(
      new URL("../../docs/deployments/first-song-managed-20261105.configuration.json", import.meta.url),
      "utf8",
    ),
  );
  const origin = "https://harbor.example.club";
  const config = validateConfig({
    ...deploymentDoc.configuration,
    publisher: publisher.address.toLowerCase(),
    app: { ...deploymentDoc.configuration.app, origin },
    feed: { ...deploymentDoc.configuration.feed, endpoint: `${origin}/api/feed` },
  });
  const posts = releasePostsFixture(publisher, config);
  const env = {
    DB: runtime.db,
    MEDIA: runtime.media,
    JOBS: { send: async () => {} },
    ASSETS: { fetch: async () => new Response("asset") },
    COMMUNITY_NAME: "Harbor Sound Collective",
    PUBLIC_REPORT_URL: "https://harbor.example.club/report",
    PLAN_ID: firstSong.planId,
    APPLICATION_PROFILE_HASH: `0x${"a".repeat(64)}`,
    CREATOR_PROFILE_HASH: `0x${"b".repeat(64)}`,
  } as unknown as CommunityEnv;
  const ports: CommunityDependencies = {
    deployment: { ...firstSong, origin },
    configuration: async () => config,
    publicReads: { client: posts.client, profile: posts.profile },
    verifyLogin: async () => false,
    creatorHealth: async () => false,
  };

  const mountedFetch = (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    communityFetch(new Request(String(input), init), env, ports);

  await withTempDir(async (root) => {
    const inputOut = join(root, "harbor-input");
    const scaffoldOut = join(root, "harbor-apps");
    const res = await initCommunityApp({
      origin,
      outDir: inputOut,
      scaffoldOutDir: scaffoldOut,
      sourceCommit: SOURCE_COMMIT,
      fetchImpl: mountedFetch as typeof fetch,
    });

    assert.equal(res.iconSource, "fetched_png");
    assert.equal(res.input.canonicalOrigin, origin);
    assert.equal(res.input.communityId, firstSong.directoryProfile.communityId);
    assert.equal(res.input.displayName, "Harbor Sound Collective");
    assert.equal(res.input.shortName, "Harbor Sound Col");
    assert.equal(res.input.android.applicationId, "club.example.harbor.listener");
    assert.equal(res.input.ios.bundleId, "club.example.harbor.listener");
    assert.equal(res.input.legal.supportUrl, "https://harbor.example.club/report");
    assert.equal(res.input.legal.privacyPolicyUrl, "https://harbor.example.club/privacy");
    assert.equal(res.input.features.signIn, undefined);
    assert.deepEqual(verifySquarePngIcon(readFileSync(res.iconPath)), { width: 1024, height: 1024 });
    assert.deepEqual(verifySquarePngIcon(readFileSync(res.adaptiveForegroundPath)), { width: 1024, height: 1024 });

    assert.ok(res.receipt);
    assert.equal(res.receipt.files.length, 105);
    assert.equal(verifyScaffoldOutput(scaffoldOut).checkedFiles, 105);
    assert.equal(existsSync(join(scaffoldOut, "android/app/src/debug/AndroidManifest.xml")), false);
  });
});

test("initCommunityApp offline CLI synthesizes deterministic 1024px icons and rejects invalid inputs", async () => {
  await withTempDir(async (root) => {
    const bootstrapPath = join(root, "pirate-client.json");
    const communityPath = join(root, "community.json");
    const cid = `0x${"42".repeat(32)}`;
    writeFileSync(
      bootstrapPath,
      JSON.stringify({
        schema: "pirate.community-client-config/1",
        communityId: cid,
        canonicalOrigin: "https://synth.example.radio",
        apiBase: "/api",
        protocolVersions: [1],
        defaultLanguage: "en",
        supportedLanguages: ["en"],
        mirrors: [],
      }),
    );
    writeFileSync(
      communityPath,
      JSON.stringify({
        communityId: cid,
        name: "Synth Radio Club",
        description: "Independent songs released by Synth Radio Club.",
        posts: [],
      }),
    );

    const script = join(MOBILE_ROOT, "scripts", "init-community-app.ts");
    const run1Dir = join(root, "out-1");
    const run2Dir = join(root, "out-2");
    const out1 = JSON.parse(
      execFileSync(
        process.execPath,
        [
          script,
          "--bootstrap-file",
          bootstrapPath,
          "--community-file",
          communityPath,
          "--source-commit",
          SOURCE_COMMIT,
          "--out-dir",
          run1Dir,
        ],
        { encoding: "utf8" },
      ),
    ) as { iconSource: string; androidApplicationId: string };
    execFileSync(
      process.execPath,
      [
        script,
        "--bootstrap-file",
        bootstrapPath,
        "--community-file",
        communityPath,
        "--source-commit",
        SOURCE_COMMIT,
        "--out-dir",
        run2Dir,
      ],
      { encoding: "utf8" },
    );

    assert.equal(out1.iconSource, "synthesized");
    assert.equal(out1.androidApplicationId, "radio.example.synth.listener");
    for (const rel of ["community-app.json", "icon-1024.png", "adaptive-foreground.png"]) {
      const h1 = createHash("sha256").update(readFileSync(join(run1Dir, rel))).digest("hex");
      const h2 = createHash("sha256").update(readFileSync(join(run2Dir, rel))).digest("hex");
      assert.equal(h1, h2, `non-deterministic output for ${rel}`);
    }

    // Mismatched communityId between bootstrap and community must fail closed.
    const badCommunity = join(root, "bad-community.json");
    writeFileSync(
      badCommunity,
      JSON.stringify({ communityId: `0x${"99".repeat(32)}`, name: "Bad", description: "Bad" }),
    );
    await assert.rejects(
      initCommunityApp({
        bootstrapFile: bootstrapPath,
        communityFile: badCommunity,
        sourceCommit: SOURCE_COMMIT,
        outDir: join(root, "out-bad"),
      }),
      (err: unknown) => err instanceof MobileContractError && err.code === "community_id_mismatch",
    );

    // 3xx redirect from live origin must fail closed.
    await assert.rejects(
      initCommunityApp({
        origin: "https://redirect.example.club",
        sourceCommit: SOURCE_COMMIT,
        outDir: join(root, "out-redirect"),
        fetchImpl: (async () =>
          new Response(null, { status: 302, headers: { location: "https://other.example" } })) as typeof fetch,
      }),
      (err: unknown) => err instanceof MobileContractError && err.code === "bootstrap_fetch_failed",
    );

    // Plain http:// and loopback origins must remain refused.
    for (const badOrigin of ["http://plain.example.club", "https://127.0.0.1:8443", "https://localhost"]) {
      await assert.rejects(
        initCommunityApp({
          origin: badOrigin,
          sourceCommit: SOURCE_COMMIT,
          outDir: join(root, "out-bad-origin"),
          fetchImpl: (async () => {
            throw new Error("should not fetch");
          }) as typeof fetch,
        }),
        (err: unknown) => err instanceof MobileContractError,
      );
    }

    // Mismatched canonicalOrigin between requested origin and bootstrap must fail closed.
    await assert.rejects(
      initCommunityApp({
        origin: "https://expected.example.club",
        sourceCommit: SOURCE_COMMIT,
        outDir: join(root, "out-origin-mismatch"),
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              schema: "pirate.community-client-config/1",
              communityId: cid,
              canonicalOrigin: "https://other.example.club",
              apiBase: "/api",
              protocolVersions: [1],
              defaultLanguage: "en",
              supportedLanguages: ["en"],
              mirrors: [],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )) as typeof fetch,
      }),
      (err: unknown) => err instanceof MobileContractError && err.code === "bootstrap_origin_mismatch",
    );
  });
});
