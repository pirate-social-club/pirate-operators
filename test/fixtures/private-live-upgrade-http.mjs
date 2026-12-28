// Model the running reader and the files seen by a fresh helper. Never open a socket.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { Readable } from "node:stream";

// Only this process sees the fault. The host sees the same bytes and startup stamp.
const { access, open, realpath, lstat, readFile } = fs;
const root = process.env.FIXTURE_ROOT;
const [fault, target] = JSON.parse(process.env.FIXTURE_FAULT);
const localPath = path => path.replace(/^\/opt\/pirate-writer\//, root + "/lib/")
  .replace(/^\/opt\/pirate-live-author\/[^/]+\//, root + "/author/")
  .replace(/^\/etc\/pirate-writer\//, root + "/etc/")
  .replace(/^\/etc\/systemd\/system\//, root + "/system/");
// A link in a parent directory changes resolution but leaves opens and reads intact.
fs.realpath = async (path, ...args) => {
  const local = localPath(path);
  if (local === path) return realpath(path, ...args);
  return local === target && fault === "relocated" ? local : path;
};
fs.access = (path, ...args) => access(localPath(path), ...args);
fs.open = async (path, ...args) => {
  const local = localPath(path);
  if (local === target && (fault === "ENOENT" || fault === "EACCES"))
    throw Object.assign(new Error(fault), { code: fault });
  const file = await open(local, ...args);
  if (local === target && fault === "changed")
    file.readFile = async () => Buffer.from(local.endsWith(".hex") ? "0x" + "2".padStart(64, "0") : "e".repeat(64));
  return file;
};

// The temporary control file models the socket pathname. An accepted
// connection can remain in the kernel table after the listener goes away.
const control = join(process.env.FIXTURE_READER, "../private-live.sock");
fs.lstat = async (path, ...args) => {
  const info = await lstat(path, ...args);
  if (path === control) info.isSocket = () => true;
  return info;
};
fs.readFile = async (path, ...args) => {
  if (path !== "/proc/self/net/unix") return readFile(path, ...args);
  const accepted = "00000000: 00000003 00000000 00000000 0001 03 41 " + control + "\n";
  const listener = "00000000: 00000002 00000000 00010000 0001 01 42 " + control + "\n";
  return accepted + (fault === "no listener" ? "" : listener);
};

http.request = (options, receive) => {
  process.stderr.write("probe " + options.method + "\n");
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
