/** A community with 1,000 songs with lyrics is upgraded, and its web service
 * starts again. The start asks the real application over TLS, whose answer
 * carries the newest 100 songs with their lyrics. An upgraded installation has
 * no signed setup answer to ask for instead. */
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createBranchBInstallation } from "./fixtures/web2-branch-b-installation.ts";
import { httpsCall, runOperatorCli } from "./fixtures/web2-upgrade-installation.ts";

const LINE = "A line that somebody really sings\n";
const lyrics = (length: number) => LINE.repeat(Math.ceil(length / LINE.length)).slice(0, length).trim();

test("an upgraded community with 1,000 songs with lyrics opens its public address at every start", {
  timeout: 900_000,
}, async (t) => {
  const f = await createBranchBInstallation(t);
  /** The whole answer, once it has 100 songs with lyrics and passes 2 MiB. */
  const listed = async (port: number, ca: Buffer, serverName: string) => {
    const deadline = Date.now() + 120_000;
    for (;;) {
      const { status, body } = await httpsCall({ port, ca, serverName, host: f.originHost, path: "/api/public/community" });
      const posts = status === 200 ? (JSON.parse(body.toString("utf8")) as { posts: { lyricsText?: string }[] }).posts : [];
      const words = posts.filter((post) => post.lyricsText).length;
      if (words === 100 && body.length > 2 * 1024 ** 2) return;
      assert(Date.now() < deadline, `status ${status}, ${posts.length} songs, ${words} with lyrics, ${body.length} bytes`);
      await delay(500);
    }
  };
  // Song 1 is already there. The newest hundred pass 2 MiB together.
  await f.publishSongs(Array.from({ length: 999 }, (_, i) => lyrics(i < 899 ? 2_500 : 30_000)));
  await f.freshSafeBlock();
  await listed(f.upstreamPort, f.upstreamCa, f.upstreamServerName);

  const upgraded = await runOperatorCli(await f.writeOperation(), "upgrade");
  assert.equal(upgraded.exitCode, 0, upgraded.stderr);

  for (const _start of ["first", "second"]) {
    const service = await f.restartControlService(f.gen5Bootstrap, f.gen5Policy);
    try {
      await listed(f.ingress.httpsPort, f.ingressCa, f.originHost);
    } finally {
      await service.close();
    }
  }
});
