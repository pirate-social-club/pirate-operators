import test from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { once } from "node:events";
import { mkdtemp, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { communityPinSocket } from "../deploy/linux/community-release-path.ts";
import { listenCommunityRelease } from "../deploy/linux/community-release-socket.ts";
import { VIDEO_PIN_PATH } from "../packages/community-media/video-pin.ts";

for (const outcome of ["confirmed", "refused"]) {
  test("pin host drains disconnected dispatch before closing journal on " + outcome,
    { timeout: 5000 }, async () => {
      const dir = await mkdtemp(join(tmpdir(), "drain-"));
      const key = join(dir, "readback");
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const order: string[] = [];
      const listener = await listenCommunityRelease(key, "https://fixture.test", async () => {
        started.resolve();
        await release.promise;
        order.push(outcome);
        if (outcome === "refused") throw new Error("before_purchase_refused");
        return new Response("ok");
      });
      const req = request({ socketPath: communityPinSocket(key), host: "fixture.test",
        method: "POST", path: VIDEO_PIN_PATH, agent: false });
      const disconnected = once(req, "close").catch(() => {});
      req.end("fixture");
      await started.promise;
      req.destroy();
      await disconnected;
      const closing = listener.close().then(() => { order.push("journal closed"); });
      try {
        await setImmediate();
        await setImmediate();
        assert.deepEqual(order, []);
      } finally {
        release.resolve();
        await closing;
        await rmdir(dir);
      }
      assert.deepEqual(order, [outcome, "journal closed"]);
    });
}
