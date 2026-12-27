// Stand in for the running reader's transport only. Never open a socket.
import assert from "node:assert/strict";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { Readable } from "node:stream";

http.request = (options, receive) => {
  const dir = process.env.FIXTURE_READER;
  const get = options.method === "GET";
  assert.equal(options.socketPath, join(dir, "community-live-writer.sock"));
  assert.equal(options.headers.host, "writer.example");
  assert.equal(options.path, get ? "/bzz/" + "4".repeat(64) + "/" : "/pirate-writer/identity");
  const reply = Readable.from(get ? [Buffer.from(process.env.FIXTURE_PIECE)] : []);
  reply.statusCode = get ? 200 : 204;
  reply.headers = { "x-pirate-writer-lifetime": process.env.FIXTURE_LIFETIME };
  reply.complete = true;
  return { once() { return this; }, end() { receive(reply); } };
};
syncBuiltinESMExports();
