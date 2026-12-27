// Model the running reader and the files seen by a fresh helper. Never open a socket.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { Readable } from "node:stream";

// Only this process loses access. The host sees the same bytes and startup stamp.
const { open } = fs;
const root = process.env.FIXTURE_ROOT;
const [fault, target] = JSON.parse(process.env.FIXTURE_FAULT);
fs.open = async (path, ...args) => {
  const local = path.replace(/^\/opt\/pirate-writer\//, root + "/lib/")
    .replace(/^\/etc\/pirate-writer\//, root + "/etc/")
    .replace(/^\/etc\/systemd\/system\//, root + "/system/");
  if (local === target && fault !== "changed")
    throw Object.assign(new Error(fault), { code: fault });
  const file = await open(local, ...args);
  if (local === target)
    file.readFile = async () => Buffer.from(local.endsWith(".hex") ? "0x" + "2".padStart(64, "0") : "e".repeat(64));
  return file;
};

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
