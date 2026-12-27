import assert from "node:assert/strict";
import { renameSync } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { sha256 } from "viem";
import { communityQueue } from "../../services/community-application.ts";
import { communityIpfsTransport } from "../../services/community-deployment-profile.ts";
import { createDancePublishedSongProjection } from "../../services/dance-song-projection.ts";
import { publicPostsProfile } from "../../services/first-song-runtime.ts";
import { communityMediaRender } from "../../packages/community-media/processor-transport.ts";
import { FFmpegMediaProcessor } from "../../packages/community-media/ffmpeg.ts";
import { MediaRepository } from "../../packages/community-media/repository.ts";
import { enableClips } from "./published-clips.ts";
import type { ingressFixture } from "./linux-web2-installation.ts";
import type { web2FirstSongFixture } from "./web2-first-song.ts";

export async function mountMemberApp(f: Awaited<ReturnType<typeof ingressFixture>>,
  app: Awaited<ReturnType<typeof web2FirstSongFixture>>, marker: string) {
  const { db, env, deployment, liveConfiguration, fetch, jobs } = app.application;
  const config = app.application.configuration();
  await enableClips(app);
  const media = new MediaRepository(db, config.communityId);
  const project = createDancePublishedSongProjection({
    db, config, currentConfiguration: liveConfiguration,
    reads: { client: app.chain.client, profile: publicPostsProfile(deployment), transport: communityIpfsTransport(deployment) },
  });
  const processor = new FFmpegMediaProcessor({
    tempRoot: f.root,
    async loadSong(song) {
      assert(song.publication);
      const response = await fetch("/api/public/posts/" + song.publication.postId + "/audio");
      assert.equal(response.status, 200);
      const bytes = new Uint8Array(await response.arrayBuffer());
      assert.equal(sha256(bytes).slice(2), song.audioSha256);
      return bytes;
    },
  });
  env.DANCE_PRIVATE_V2_INPUTS!.renderer = {
    async fetch(input: RequestInfo | URL, init?: RequestInit) {
      const request = new Request(input, { ...init, body: await new Response(init?.body).arrayBuffer() });
      return communityMediaRender(request, processor, {
        authorize: async () => request.url === "https://community-media.internal/render",
        current: async (_, id) => media.get(id),
        song: async (_, key, revision) => project(key, revision),
        now: Date.now,
      });
    },
  };
  const interruption = Promise.withResolvers<number>();
  const uploads = { audio: 0, seals: 0, video: 0 };
  let interrupted = false;
  mountMemberRequests(f, app, (req, method, path) => {
    // Count requests reaching the application, independently of browser retries.
    if (method === "PUT" && path.endsWith("/audio")) uploads.audio++;
    if (method === "POST" && path.endsWith("/seal")) uploads.seals++;
    if (method === "PUT" && path.endsWith("/upload")) uploads.video++;
    if (!interrupted && method === "PUT" && path.endsWith("/audio")) {
      req.once("data", () => {
        // Drop access at Caddy between pieces. Leave the application's
        // one in-flight PUT alone, as in a temporary client outage.
        interrupted = true;
        const start = performance.now();
        renameSync(marker, marker + ".away");
        setTimeout(() => {
          renameSync(marker + ".away", marker);
          interruption.resolve(performance.now() - start);
        }, 20001);
      });
    }
  });
  return {
    uploads,
    outage: interruption.promise,
    async publishSong(jobId: string, submissionId: string) {
      assert(jobs.some(m => "jobId" in m && m.jobId === jobId));
      const { job } = await app.finishPublication(jobId, submissionId);
      assert.equal(job.phase, "published");
    },
    async publishVideo(id: string) {
      const body = jobs.find(m => "mediaId" in m && m.mediaId === id);
      assert(body);
      for (let i = 0; i < 12; i++) {
        await communityQueue({ messages: [{ body, ack() {}, retry() {} }] } as never, env);
        await app.chain.rpc("anvil_mine", ["0x2", "0x0"]);
        const record = await media.get(id);
        if (record.state === "ready") return;
        console.error("video job", record.state);
        await delay(1000);
      }
      assert.fail("video did not publish");
    },
  };
}

export function mountMemberRequests(f: Awaited<ReturnType<typeof ingressFixture>>,
  app: Awaited<ReturnType<typeof web2FirstSongFixture>>,
  observe?: (req: import("node:http").IncomingMessage, method: string, path: string) => void) {
  const { deployment, fetch } = app.application;
  f.setApplicationHandler(async (req, res) => {
    try {
      assert.equal("https://" + req.headers.host, deployment.origin);
      const path = req.url!, method = req.method!;
      const headers = new Headers();
      for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
      observe?.(req, method, path);
      const body = method === "PUT" || method === "POST" ? Readable.toWeb(req) : undefined;
      const response = await fetch(path, { method, headers, body, duplex: "half" } as RequestInit);
      if (response.status >= 400) {
        const error = await response.clone().json().catch(() => null) as { error?: string } | null;
        console.error(method, path.split("?")[0], response.status, error?.error);
      }
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) await pipeline(Readable.fromWeb(response.body as never), res);
      else res.end();
    } catch (error) {
      if (!res.destroyed) { console.error(error); res.destroy(); }
    }
  });
}
