import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { CommunityMedia, type CommunityMediaPorts } from "../services/community-media.ts";
import type { TestContext } from "node:test";
import { hashJson } from "../packages/community/common.ts";
import { VIDEO_CONSENT } from "../packages/community-media/contracts.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import { actor, fixture } from "./community-media-fixture.ts";
import { ownerSongFixture } from "./fixtures/owner-song-job.ts";

// The posting worker uses the offline chain, a simulated pin store and gateway,
// and the media fixture's persistent database and bucket across service opens.
export async function damagedVideo(t: TestContext) {
  const owner = await ownerSongFixture();
  t.after(owner.dispose);
  const { configuration, posts, ports } = owner;
  const { communityId, postsContract } = configuration;
  const postId = hashJson("source");
  const f = await fixture(t, {
    communityId,
    songKey: songKeyOf({ communityId, chainId: 6343, posts: postsContract, postId }),
    publication: { postId, manifestSha256: hashJson("manifest") },
  });
  await f.db.prepare("INSERT INTO community_accounts VALUES(?,?,?)")
    .bind(actor.accountId, owner.session.author_id, f.now()).run();
  f.allowPublic();
  const stored = new Map<string, Uint8Array<ArrayBuffer>>();
  let pins = 0;
  f.service.ports.video = {
    currentConfiguration: ports.posting.currentConfiguration,
    posting: () => ports.posting,
    reads: {
      client: posts.client,
      profile: posts.profile,
      transport: async (request) => {
        const bytes = stored.get(new URL(request.url).pathname.slice(6));
        return bytes ? new Response(bytes) : new Response(null, { status: 404 });
      },
    },
    async pin(request) {
      const frame = await request.arrayBuffer();
      const offset = 4 + new DataView(frame).getUint32(0);
      const { message: { action, intent } } = JSON.parse(
        new TextDecoder().decode(frame.slice(4, offset)),
      );
      const cid = intent.uri.slice(7);
      if (action === "held" && stored.has(cid)) return Response.json({ storage: "held" });
      assert.equal(action, "pin");
      pins++;
      stored.set(cid, new Uint8Array(frame, offset));
      return Response.json({ retained: intent });
    },
  };
  const { getBalance } = posts.client;
  posts.client.getBalance = async () => 0n;
  const converted = await f.ready({
    purpose: "public-feed", publicConsent: true, publicationConsent: VIDEO_CONSENT,
  });
  posts.client.getBalance = getBalance;
  assert.equal(converted.state, "publishing");
  const { id, sourceKey, renditionKey } = converted;
  assert.ok(sourceKey && renditionKey);
  f.ports.active = async () => false;
  await f.service.process(id);
  assert.equal((await f.repository.get(id)).error, "media_account_inactive");
  const damaged = f.source.slice();
  damaged[0] = damaged[0]! ^ 1;
  await f.media.put(renditionKey, damaged);
  f.ports.active = async () => true;
  await f.service.retry(id, actor);
  return { ...f, id, sourceKey, old: renditionKey, effects: () => [pins, posts.broadcasts()], posts };
}

// Run the sweep with a separate module cache and no access to the writer's
// in-flight set. Forward storage calls to the same D1 and R2 fixture.
export async function recoverInChild(service: CommunityMedia) {
  const { repository, bucket } = service.ports;
  const child = fork(import.meta.filename, ["recover", service.communityId, String(service.ports.now())], {
    execArgv: [], serialization: "advanced",
  });
  child.on("message", async (message: unknown) => {
    const { method, args } = message as { method: string; args: unknown[] };
    try {
      if (method === "get") {
        const copy = await bucket.get(String(args[0]));
        child.send({ value: copy ? await copy.arrayBuffer() : null });
        return;
      }
      const target = ["head", "delete"].includes(method) ? bucket : repository;
      assert.ok(["head", "delete", "records", "save", "storageTurns", "failedFiles"].includes(method));
      const value = await Reflect.apply(Reflect.get(target, method), target, args);
      child.send({ value });
    } catch (error) {
      child.send({ failure: String(error) });
    }
  });
  const [code] = await once(child, "exit");
  assert.equal(code, 0, "independent recovery failed");
}

if (process.argv[2] === "recover" && process.send) {
  const call = async (method: string, ...args: unknown[]) => {
    const response = once(process, "message");
    process.send!({ method, args });
    const [value] = await response;
    if (value?.failure) throw Error(value.failure);
    return value.value;
  };
  const service = new CommunityMedia({
    repository: {
      communityId: process.argv[3],
      records: (...args: unknown[]) => call("records", ...args),
      save: (...args: unknown[]) => call("save", ...args),
      storageTurns: (...args: unknown[]) => call("storageTurns", ...args),
      failedFiles: () => call("failedFiles"),
    },
    bucket: {
      async get(key: string) {
        const bytes = await call("get", key);
        return bytes && { size: bytes.byteLength, arrayBuffer: async () => bytes };
      },
      head: (key: string) => call("head", key),
      delete: (key: string | string[]) => call("delete", key),
    },
    now: () => Number(process.argv[4]),
    enqueue: async () => {},
  } as unknown as CommunityMediaPorts);
  await service.recover();
  process.disconnect();
}
