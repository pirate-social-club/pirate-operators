import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chmod, mkdtemp, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keccak256 } from "viem";
import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { communityFetch } from "../services/community-application.ts";
import { firstSong } from "../services/first-song-profile.ts";
import test from "node:test";
import { communityTelegramService } from "../deploy/linux/community-telegram-service.ts";
import type {
  CommunityEnv,
  CommunityDependencies,
} from "../services/community-application.ts";

// Real public handlers and SQLite. The offline chain fixture has a confirmed,
// already indexed empty feed. The replay is admitted locally without a login.
test("public report metadata is opt-in for community, post and slug reads", async () => {
  const destination = "https://reports.invalid/intake";
  const DB = openSqliteD1(":memory:");
  try {
    for (const file of [
      "0001_setup",
      "0002_first_song",
      "0026_live_broadcast_admission",
    ])
      await DB.exec(
        readFileSync(
          new URL(
            "../apps/community-wizard/infra/migrations/" + file + ".sql",
            import.meta.url,
          ),
          "utf8",
        ),
      );
    const origin = "https://community.invalid",
      communityId = "0x" + "1".repeat(64);
    const postId = "0x" + "a".repeat(64),
      slug = "public-post";
    const config = {
      communityId,
      chainId: 6343,
      app: { origin },
      postsContract: firstSong.posts.address,
      directory: firstSong.directoryProfile.directory,
    };
    const deployment = {
      ...firstSong,
      origin,
      directoryProfile: { ...firstSong.directoryProfile, communityId },
    };
    const broadcast = {
      schema: "pirate.community-live-broadcast/1",
      communityId,
      postId,
      slug,
      id: "broadcast",
      setupId: "setup",
      accountId: "internal-only",
      title: "Live",
      state: "ended",
      startedAtMs: 1,
      endedAtMs: 2,
      replayUntilMs: 3,
      playlistPath: "live.m3u8",
    };
    await DB.prepare(
      "INSERT INTO live_broadcasts (community_id,broadcast_id,setup_id,account_id,post_id,slug,admission_state,broadcast_json,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?,1,2)",
    )
      .bind(
        communityId,
        broadcast.id,
        broadcast.setupId,
        broadcast.accountId,
        postId,
        slug,
        "ended",
        JSON.stringify(broadcast),
      )
      .run();
    await DB.prepare("INSERT INTO chain_scan_state VALUES (6343,?,'2',NULL)")
      .bind(config.postsContract)
      .run();
    const ports = {
      deployment,
      configuration: async () => config,
      freshConfiguration: async () => config,
      releaseRuntime: () => ({}),
      publicReads: {
        client: {
          getChainId: async () => 6343,
          getBlockNumber: async () => 2n,
          getCode: async () => "0x00",
          readContract: async () => config.directory,
        },
        profile: {
          address: config.postsContract,
          deploymentBlock: 1n,
          runtimeCodeHash: keccak256("0x00"),
        },
      },
    };
    for (const path of [
      "/api/public/community",
      "/api/public/live/" + postId,
      "/api/public/live-post/" + slug,
    ]) {
      const read = async (extra: { PUBLIC_REPORT_URL?: string }) => {
        const response = await communityFetch(
          new Request(origin + path),
          {
            DB,
            COMMUNITY_NAME: "Community",
            ...extra,
          } as unknown as CommunityEnv,
          ports as unknown as CommunityDependencies,
        );
        const raw = await response.text();
        assert.equal(response.status, 200, raw);
        assert(!raw.includes("internal-only"));
        return raw;
      };
      const baseline = await read({});
      assert(!baseline.includes("reportUrl"));
      for (const invalid of [
        destination + "?id=1",
        destination + "#private",
        "http://reports.invalid",
      ])
        assert.equal(await read({ PUBLIC_REPORT_URL: invalid }), baseline);
      const present = await read({ PUBLIC_REPORT_URL: destination }),
        payload = JSON.parse(present);
      const view =
        path === "/api/public/community" ? payload : payload.broadcast;
      assert.equal(view.reportUrl, destination);
      delete view.reportUrl;
      assert.equal(JSON.stringify(payload), baseline);
    }
    // The same page names the connected bot, through the real host service.
    const secretDir = await realpath(await mkdtemp(join(tmpdir(), "public-report-tg-")));
    await chmod(secretDir, 0o700);
    try {
      const tokenPath = (gen: number) => join(secretDir, `bot-token-g${gen}.secret`);
      const secretPath = (gen: number) => join(secretDir, `webhook-secret-g${gen}.secret`);
      await writeFile(tokenPath(7), "9121969577:PublicReportFixtureToken_0123456789\n", { mode: 0o600 });
      await chmod(tokenPath(7), 0o600);
      await writeFile(secretPath(7), "PublicReportWebhookSecret_0123456789abcdef0\n", { mode: 0o600 });
      await chmod(secretPath(7), 0o600);
      await writeFile(tokenPath(8), "9121969577:PublicReportFixtureToken_0123456789\n", { mode: 0o600 });
      await chmod(tokenPath(8), 0o600);
      await writeFile(secretPath(8), "PublicReportWebhookSecret_0123456789abcdef1\n", { mode: 0o600 });
      await chmod(secretPath(8), 0o600);
      type BotView = Awaited<ReturnType<Parameters<typeof communityTelegramService>[0]["setup"]["read"]>>;
      let bot: BotView | undefined;
      const host = communityTelegramService({
        setup: {
          async read() {
            if (!bot) throw new Error("fixture_host_unreadable");
            return bot;
          },
          generationTokenPath: tokenPath,
          generationSecretPath: secretPath,
        },
      });
      const community = async (extra: object) => {
        const response = await communityFetch(
          new Request(origin + "/api/public/community"),
          { DB, COMMUNITY_NAME: "Community", ...extra } as unknown as CommunityEnv,
          ports as unknown as CommunityDependencies,
        );
        assert.equal(response.status, 200);
        return response.text();
      };
      const telegram = { TELEGRAM_SIGNUP_FREE: {}, COMMUNITY_TELEGRAM_SERVICE: { fetch: host } };
      const plain = await community({});
      assert.equal(await community(telegram), plain, "an unreadable host only leaves the link out");
      bot = { state: "connected", botId: "9121969577", generation: 7, username: "@harborlightsbot" };
      const named = JSON.parse(await community(telegram));
      assert.equal(named.telegramBot, "@harborlightsbot");
      delete named.telegramBot;
      assert.equal(JSON.stringify(named), plain, "only the name is published");
      // An open page learns it from the feed it reads anyway.
      const feedBot = async () => {
        const response = await communityFetch(
          new Request(origin + "/api/feed"),
          { DB, MEDIA: { list: async () => ({ objects: [], delimitedPrefixes: [], truncated: false }) }, COMMUNITY_NAME: "Community", ...telegram } as unknown as CommunityEnv,
          ports as unknown as CommunityDependencies,
        );
        assert.equal(response.status, 200, await response.clone().text());
        return ((await response.json()) as { telegramBot?: string }).telegramBot;
      };
      assert.equal(await feedBot(), "@harborlightsbot");
      // If state.json says connected while either secret file is missing, empty, or
      // foreign/invalid, /v1/active returns 404 and the site hides the bot everywhere.
      const goodToken = "9121969577:PublicReportFixtureToken_0123456789\n";
      const goodSecret = "PublicReportWebhookSecret_0123456789abcdef0\n";
      for (const [path, bad, restore] of [
        [secretPath(7), null, goodSecret],
        [secretPath(7), "", goodSecret],
        [secretPath(7), "wrong-secret\n", goodSecret],
        [tokenPath(7), null, goodToken],
        [tokenPath(7), "", goodToken],
        [tokenPath(7), "9999999999:ForeignReportFixtureToken_0123456789\n", goodToken],
      ] as const) {
        if (bad === null) await unlink(path);
        else {
          await writeFile(path, bad, { mode: 0o600 });
          await chmod(path, 0o600);
        }
        assert.equal((await host(new Request("https://telegram.internal/v1/active"))).status, 404);
        assert.equal(await community(telegram), plain);
        assert.equal(await feedBot(), undefined);
        await writeFile(path, restore, { mode: 0o600 });
        await chmod(path, 0o600);
      }
      bot = { ...bot, state: "disconnecting" };
      assert.equal(await community(telegram), plain);
      bot = { state: "disconnected", generation: 7 };
      assert.equal(await community(telegram), plain, "the next read has no bot");
      assert.equal(await feedBot(), undefined);
      bot = { state: "connected", botId: "9121969577", generation: 8, username: "@bad/name" };
      assert.equal(await community(telegram), plain);
    } finally {
      await rm(secretDir, { recursive: true, force: true });
    }
  } finally {
    DB.close();
  }
});
