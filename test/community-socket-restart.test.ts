/** Restarting the host's private sockets after it was killed outright.
 *
 * Ways this can fail, written before the change:
 *  1. A killed host leaves its sockets and the next one stops on EADDRINUSE.
 *  2. The path holds something else (a file, a link, a directory, a socket with
 *     a second name) and the restart deletes it.
 *  3. Another process is serving on the path and loses it.
 *  4. Another process has bound the path but does not listen yet. It refuses
 *     connections exactly as a dead socket does.
 *  5. The dead socket is replaced while it is being checked.
 *  6. The caller does not hold the foreground lease, or loses it meanwhile.
 *  7. The directory is not private, so another user could have put it there. */
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { lstatSync, readdirSync } from "node:fs";
import { chmod, link, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  communityDanceRendererSocket,
  communityPinSocket,
  communitySpeechSocket,
  communityTelegramSocket,
} from "../deploy/linux/community-release-path.ts";
import { listenCommunityRelease } from "../deploy/linux/community-release-socket.ts";
import { listenCommunitySpeech } from "../deploy/linux/community-speech-socket.ts";

const HOST = fileURLToPath(new URL("./fixtures/community-socket-host.ts", import.meta.url));

async function privateRoot(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "csr-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
function get(socketPath: string, path: string) {
  return new Promise<number>((resolve, reject) => {
    const req = request({ socketPath, path, agent: false }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode!));
    });
    req.once("error", reject);
    req.end();
  });
}
async function startHost(t: TestContext, root: string) {
  const child = spawn(process.execPath, [HOST, root], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => child.kill("SIGKILL"));
  let stderr = "";
  child.stderr!.on("data", (chunk) => (stderr += chunk));
  await Promise.race([
    once(child.stdout!, "data"),
    once(child, "exit").then(() => {
      throw new Error("host_did_not_start\n" + stderr);
    }),
  ]);
  return child;
}
async function end(child: ChildProcess, signal: "SIGKILL" | "SIGTERM") {
  const exited = once(child, "exit");
  child.kill(signal);
  return exited;
}

test("a host killed outright restarts on every socket it left behind", async (t) => {
  const root = await privateRoot(t);
  const key = join(root, "readback.key");
  // Each path with a request its listener answers without any provider.
  const served = [
    [communityPinSocket(key), "/", 404],
    [communitySpeechSocket(key), "/", 404],
    [communityTelegramSocket(key), "/v1/active", 404],
    [communityDanceRendererSocket(key), "/health", 200],
  ] as const;
  const answers = async () => {
    for (const [file, path, status] of served) assert.equal(await get(file, path), status, file);
  };

  let host = await startHost(t, root);
  for (let restart = 0; restart < 2; restart++) {
    await answers();
    await end(host, "SIGKILL");
    for (const [file, path] of served) {
      assert(lstatSync(file).isSocket(), file);
      await assert.rejects(get(file, path), { code: "ECONNREFUSED" });
    }
    host = await startHost(t, root);
  }
  await answers();
  for (const [file] of served) assert.equal(lstatSync(file).mode & 0o777, 0o600, file);
  assert.deepEqual(await end(host, "SIGTERM"), [0, null]);
  // A clean stop leaves neither of the two sockets that are bound in place.
  for (const [file] of served.slice(0, 2))
    assert.equal(lstatSync(file, { throwIfNoEntry: false }), undefined, file);
});

/** Binds like a process that has died since, or one that has yet to listen. */
const PYTHON_BIND =
  "import socket,sys\ns=socket.socket(socket.AF_UNIX)\ns.bind(sys.argv[1])\n";
const deadSocket = (file: string) =>
  execFileSync("python3", ["-c", PYTHON_BIND + "s.listen()", file]);
async function boundSocket(t: TestContext, file: string) {
  const child = spawn(
    "python3",
    ["-c", PYTHON_BIND + "print('bound',flush=True)\nsys.stdin.read()", file],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  t.after(() => child.kill("SIGKILL"));
  await once(child.stdout!, "data");
}
async function liveSocket(t: TestContext, file: string) {
  const server = createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(file, resolve));
  t.after(() => server.close());
  return server;
}

const listeners = {
  pin: {
    path: communityPinSocket,
    listen: (key: string, held?: () => Promise<void>) =>
      listenCommunityRelease(key, "https://fixture.test", async () => new Response("ok"), held),
  },
  speech: {
    path: communitySpeechSocket,
    listen: (key: string, held?: () => Promise<void>) =>
      listenCommunitySpeech(key, async () => new Response("ok"), held),
  },
};
const held = async () => {};
/** Closes a listener that should not have opened, so its test fails at once. */
const refused = (opening: Promise<{ close(): Promise<unknown> }>, expected: RegExp | Error) =>
  assert.rejects(opening.then((listener) => listener.close()), expected);
const identity = (file: string) => {
  const { dev, ino, mode, nlink } = lstatSync(file);
  return { dev, ino, mode, nlink };
};

for (const [name, { path, listen }] of Object.entries(listeners)) {
  const kept: Record<string, (t: TestContext, file: string, root: string) => Promise<unknown>> = {
    "a regular file": (_t, file) => writeFile(file, "kept", { mode: 0o600 }),
    "a directory": (_t, file) => mkdir(file, { mode: 0o700 }),
    "a link to a dead socket": async (_t, file, root) => {
      deadSocket(join(root, "other.sock"));
      await symlink(join(root, "other.sock"), file);
    },
    "a dead socket with a second name": async (_t, file, root) => {
      deadSocket(file);
      await link(file, join(root, "other.sock"));
    },
    "a socket another process serves": liveSocket,
    "a socket another process has bound but not opened yet": boundSocket,
  };
  for (const [what, place] of Object.entries(kept))
    test(`${name} listener refuses to replace ${what}`, async (t) => {
      const root = await privateRoot(t), key = join(root, "readback.key"), file = path(key);
      await place(t, file, root);
      const before = identity(file), names = readdirSync(root);
      await refused(listen(key, held), /community_socket_not_reclaimable/);
      assert.deepEqual(identity(file), before);
      assert.deepEqual(readdirSync(root), names);
    });

  test(`${name} listener keeps a dead socket without a held lease or a private directory`, async (t) => {
    const root = await privateRoot(t), key = join(root, "readback.key"), file = path(key);
    deadSocket(file);
    const before = identity(file);
    await refused(listen(key), /EADDRINUSE/);
    const lost = new Error("lease_lost");
    await refused(listen(key, () => Promise.reject(lost)), lost);
    let checks = 0;
    await refused(listen(key, async () => { if (++checks > 1) throw lost; }), lost);
    await chmod(root, 0o755);
    await refused(listen(key, held), /backend_private_directory_required/);
    assert.deepEqual(identity(file), before);
    await chmod(root, 0o700);
    await (await listen(key, held)).close();
  });

  test(`${name} listener keeps a socket that replaces the dead one during the checks`, async (t) => {
    const root = await privateRoot(t), key = join(root, "readback.key"), file = path(key);
    deadSocket(file);
    let checks = 0;
    await refused(
      listen(key, async () => {
        // The last thing awaited before the path is freed.
        if (++checks < 2) return;
        await rename(file, join(root, "moved.sock"));
        deadSocket(file);
      }),
      /community_socket_not_reclaimable/,
    );
    assert.equal(checks, 2);
    assert(lstatSync(file).isSocket());
    assert(lstatSync(join(root, "moved.sock")).isSocket());
  });
}
