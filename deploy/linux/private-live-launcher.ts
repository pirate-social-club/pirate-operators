/** The connection to the host supervisor belongs to one native serve
 * process. Losing either end retires the other, including after a kill. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { request } from "node:http";
import { connect } from "node:net";
import { join } from "node:path";
import { hashJson } from "../../packages/community/common.ts";
import type { PrivateLiveServiceConfig } from "./private-live-service.ts";
import { readPrivateText } from "./installed-records.ts";
import type { PrivateWriter } from "./web2-live-release.ts";

type Identity = PrivateLiveServiceConfig["identity"];

export async function openPrivatePlayback(runtime: string, identity: Identity,
  probe: Pick<PrivateWriter, "probeReference" | "probeSha256">) {
  const directory = join(runtime, "private-live");
  const control = connect(join(runtime, "private-live.sock"));
  const lost = new Promise<void>(resolve => control.once("close", () => resolve()));
  control.on("error", () => control.destroy());
  const close = async () => {
    control.destroy();
    await lost;
  };
  try {
    // The peer sends its own boot nonce only after listen and atomic publication.
    const bootId = await new Promise<string>((resolve, reject) => {
      let value = "";
      control.setTimeout(15_000, () => control.destroy());
      control.once("close", () => reject(Error("private_live_peer_lost")));
      control.on("data", chunk => {
        value += chunk.toString("latin1");
        if (value.length > 64 || !/^[a-f0-9]+$/.test(value)) return control.destroy();
        if (value.length === 64) {
          control.setTimeout(0);
          resolve(value);
        }
      });
    });
    const check = await probePrivatePlayback(directory, { ...identity, bootId }, probe, () => {
      assert(!control.destroyed && !control.readableEnded, "private_live_peer_lost");
    });
    return { bootId, lost, check, close };
  } catch (error) {
    await close();
    throw error;
  }
}

// An upgrade checks the running reader without opening a second control
// connection. Both paths require the same lifetime around the whole GET.
export async function probePrivatePlayback(directory: string, reader: Identity & { bootId: string },
  probe: Pick<PrivateWriter, "probeReference" | "probeSha256">, connected?: () => void) {
  const lifetime = hashJson(reader);
  const current = async () => {
    connected?.();
    const raw = await readPrivateText(join(directory, "reader.json"), 16_384);
    assert.deepEqual(JSON.parse(raw), reader, "private_live_identity_changed");
  };
  async function read(method: "HEAD" | "GET") {
    await current();
    const reply = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
      request({ socketPath: join(directory, "community-live-writer.sock"), agent: false, method,
        signal: AbortSignal.timeout(5_000), headers: { host: new URL(reader.nodeUrl).host },
        path: method === "HEAD" ? "/pirate-writer/identity" : "/bzz/" + probe.probeReference + "/",
      }, resolve).once("error", reject).end();
    });
    try {
      assert(reply.statusCode === (method === "GET" ? 200 : 204) &&
        reply.headers["x-pirate-writer-lifetime"] === lifetime, "private_live_probe_refused");
      const digest = createHash("sha256");
      let size = 0;
      for await (const chunk of reply) {
        size += chunk.length;
        assert(size <= 16 * 1024 * 1024);
        digest.update(chunk);
      }
      assert(reply.complete && (method === "HEAD" || (size > 0 && digest.digest("hex") === probe.probeSha256)),
        "private_live_probe_changed");
    } finally { reply.destroy(); }
    await current();
  }
  const check = () => read("HEAD");
  await check();
  await read("GET");
  await check();
  return check;
}
