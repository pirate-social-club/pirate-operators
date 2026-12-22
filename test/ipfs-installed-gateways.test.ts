// An installed community keeps [Pinata, Filebase] in its signed deployment, and
// both transports below map the public gateways to that list by position. A new
// file is held only by Filebase, so Filebase must get the first and longest look.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fetchPublicIpfs, preparePin } from "../packages/community/ipfs.ts";
import { validateCommunityDeploymentProfile, communityIpfsTransport } from "../services/community-deployment-profile.ts";
import { firstSong } from "../services/first-song-profile.ts";
import { communityDanceRendererService } from "../deploy/linux/community-dance-renderer-service.ts";

const PINATA = "https://gateway.pinata.cloud", FILEBASE = "https://ipfs.filebase.io";
const installed = [PINATA, FILEBASE];

/** Pinata lacks the file and Filebase needs twelve seconds to serve it. No real
 * timer runs: each look is allowed the shortest timeout set since the last one. */
function network(t: TestContext, bytes: Uint8Array<ArrayBuffer>) {
  let timeouts: number[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    timeouts.push(ms);
    return new AbortController().signal;
  });
  const looks: [string, number][] = [];
  const send = async (request: Request) => {
    const { origin } = new URL(request.url), allowedMs = Math.min(...timeouts);
    timeouts = [];
    looks.push([origin, allowedMs]);
    if (origin !== FILEBASE) return new Response("missing", { status: 404 });
    if (allowedMs < 12_000) throw new DOMException("simulated_timeout", "TimeoutError");
    return new Response(bytes);
  };
  return { looks, send };
}

test("an installed community reads a slow new file from Filebase, Pinata, then Filebase for thirty seconds", async (t) => {
  const bytes = new TextEncoder().encode('{"kind":"installed-community-test"}');
  const pin = await preparePin(bytes, "application/json");
  const deployment = validateCommunityDeploymentProfile({ ...firstSong, ipfsGateways: installed });
  const { looks, send } = network(t, bytes);
  const read = await fetchPublicIpfs(pin.uri, pin.sha256, bytes.length, communityIpfsTransport(deployment, send));
  assert.deepEqual(read.bytes, bytes);
  assert.deepEqual(looks, [[FILEBASE, 2_000], [PINATA, 2_000], [FILEBASE, 30_000]]);
});

test("the dance renderer reads a slow new song from Filebase, Pinata, then Filebase for its full allowance", async (t) => {
  const audio = new TextEncoder().encode("simulated song audio");
  const pin = await preparePin(audio, "audio/mpeg");
  const audioSha256 = pin.sha256.slice(2);
  const tempRoot = await mkdtemp(join(tmpdir(), "pirate-renderer-gateways-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const { looks, send } = network(t, audio);
  const renderer = communityDanceRendererService({
    tempRoot,
    ffmpeg: {} as never,
    ipfsGateways: installed,
    ipfsTransport: send,
    // Only the song download is under test, so its bytes stand in for the video.
    renderWithProcessor: async (_source, _media, song, loadSong) => ({
      bytes: await loadSong(song),
      facts: {} as never,
    }),
  });
  const identity = { communityId: "community", songKey: "song", songRevision: 1, audioSha256 };
  const meta = new TextEncoder().encode(
    JSON.stringify({ media: { ...identity, recordingSha256: "0".repeat(64) }, song: identity, audioUri: pin.uri }),
  );
  const body = new Uint8Array(4 + meta.length + 1);
  new DataView(body.buffer).setUint32(0, meta.length);
  body.set(meta, 4);
  const response = await renderer.dispatch(new Request("http://renderer/render", { method: "POST", body }));
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), audio);
  assert.deepEqual(looks, [[FILEBASE, 2_000], [PINATA, 2_000], [FILEBASE, 15_000]]);
});
