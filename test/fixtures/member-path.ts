// Inside the same offline namespace as the other pinned Caddy tests. Anvil
// replaces the public chain. The first-song fixture supplies local stores,
// simulated IPFS and recognition provider, and the actual queue handlers.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { parseSiweMessage } from "viem/siwe";
import { partBytes } from "../../packages/community/member-actions.ts";
import { ingressFixture } from "./linux-web2-installation.ts";
import { memberSite, pageOrigin, service } from "./member-path-site.ts";
import { mountMemberApp } from "./member-path-application.ts";
import { web2FirstSongFixture } from "./web2-first-song.ts";
import { web2Owner } from "./web2-first-song-chain.ts";

// Keep provider diagnostics separate from the one JSON result.
console.log = console.info = console.error;
const interfaces = (await readFile("/proc/net/dev", "utf8")).trim().split("\n").slice(2);
assert.deepEqual(interfaces.map(line => line.split(":")[0].trim()), ["lo"]);
const f = await ingressFixture();
try {
  const song = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo",
    "-t", "60", "-b:a", "320k", "-write_xing", "0", "-id3v2_version", "0", "-f", "mp3", "pipe:1"],
    { maxBuffer: 4 * 1024 * 1024 });
  assert(song.length > partBytes);
  const movie = join(f.root, "clip.mp4");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc=size=360x640:rate=30:duration=7",
    "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-t", "7", "-c:v", "libx264", "-threads", "1",
    "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart", movie]);
  const audio = new Uint8Array(song);
  const app = await web2FirstSongFixture({ memberOrigins: [pageOrigin], http: true, authorizationVersion: 2,
    localStorage: true, evidenceDirectory: f.root, allowsDerivatives: true,
    song: { title: "Night crossing", audio, instrumental: audio, vocals: audio } });
  try {
    const { communityId, app: { origin } } = app.application.configuration();
    const site = await memberSite(f, communityId, origin);
    try {
      const application = await mountMemberApp(f, app, site.marker);
      // The web workspace type-checks the browser driver with DOM support.
      const { visitMember } = await import(new URL("../../apps/web/live-e2e/fixtures/member-path.ts", import.meta.url).href);
      const result = await visitMember({ ...application, pageOrigin, service, port: site.port,
        song, video: await readFile(movie), address: web2Owner.address,
        async sign(message: string) {
          const login = parseSiweMessage(message);
          assert.equal(login.uri, pageOrigin);
          assert.equal(login.domain, new URL(pageOrigin).hostname);
          assert.equal(login.chainId, 6343);
          assert(message.includes(communityId) && message.includes(origin));
          return web2Owner.signMessage({ message });
        },
      });
      assert.deepEqual(application.uploads, { audio: 1, seals: 1, video: 1 });
      process.stdout.write(JSON.stringify({ rootCid: site.rootCid, uploads: application.uploads, ...result }));
    } finally { await site.close(); }
  } finally { await app.close(); }
} finally {
  await f.close();
  await rm(f.root, { recursive: true, force: true });
}
