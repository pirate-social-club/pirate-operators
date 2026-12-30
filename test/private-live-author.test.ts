// The author program over a real socket pair. Accounts, records and the node are stood in for.
// Ways this can fail:
// 1. One failed, unclear or cancelled operation ends the others or the connection.
// 2. An unclear answer to an upload looks like a proven one, so the journal does not read back.
// 3. A node that accepts and never answers ends the author, or keeps the question open for good.
// 4. An operation that arrives too early ends the connection.
// 5. A changed custody, or a request outside the fixed list, no longer ends it.
// 6. A legitimate proxy that has not called accept() yet (inode 0; uid 0 on Linux <= 6.8) is refused at once.
// 7. A stranger account, a root-accepted connection (uid 0 with positive inode), a root/stranger listener,
//    or a non-established state is retried or allowed, or reads right() / sends bytes; or a missing or
//    duplicated /proc/self/net/tcp row is allowed without a clean single-row read or stalls past waitMs.
// 8. A proxy that never calls accept() stalls indefinitely instead of failing within the short wait without reading right().
// 9. Aborting the operation while waiting for accept() fails to stop promptly or still calls right().
// 10. Completed operations leave abort listeners attached to the connection's long-lived signal, retaining
//     every uploaded piece in memory for the lifetime of the author process.
// 11. Cleaning up one operation's abort signal after completion aborts a concurrent operation or nulls its own reply.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { getEventListeners, once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fixedErrors, proxy, serveAuthor } from "../deploy/bee-writer/private-live-author.ts";
import { framed, type Operation } from "../deploy/linux/private-live-author-launcher.ts";

const owner = "5".repeat(40), bootId = "1".repeat(64), hex = (c: string) => c.repeat(64);
const read = (path: string): Operation => ({ method: "GET", path, headers: {}, body: "" });
const upload: Operation = { method: "POST", path: `/soc/${owner}/${hex("b")}?sig=${"c".repeat(130)}`, body: Buffer.from("piece").toString("base64"),
  headers: { "content-type": "application/octet-stream", "swarm-postage-batch-id": hex("b") } };
type Forward = (op: Operation, signal: AbortSignal) => Promise<Response>;
const hang: Forward = (_, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
const health = () => Response.json({ status: "ok" });

async function author(t: TestContext, forward: Forward, bind = true) {
  const folder = await mkdtemp(join(tmpdir(), "author-")), state = { custody: true, refused: 0 };
  const server = createServer(socket => serveAuthor(socket, async () => ({ identity: { feedOwner: owner } as never,
    async custody() { assert(state.custody); }, forward }), async () => { assert(state.custody, "secret"); }, () => { state.refused++; }));
  await once(server.listen(join(folder, "s")), "listening");
  const socket: Socket = connect(join(folder, "s"));
  t.after(async () => { socket.destroy(); server.close(); await rm(folder, { recursive: true, force: true }); });
  let id = 0, nonce = "";
  const waiting = new Map<number, (value: unknown) => void>();
  const send = framed(socket, frame => { nonce = String(frame.nonce); waiting.get(Number(frame.id))!(frame.result); });
  const call = (command: string, args: unknown = null) => {
    const mine = ++id, reply = new Promise<unknown>(resolve => waiting.set(mine, resolve));
    send({ id: mine, nonce, command, args });
    return Object.assign(reply, { id: mine });
  };
  const lifetime = bind ? await call("bind", { records: {}, bootId }) : undefined;
  if (bind) assert.match(String(lifetime), /^0x[0-9a-f]{64}$/);
  return { call, socket, state, lifetime };
}

test("a failed, unclear or cancelled operation ends alone", async t => {
  const release = Promise.withResolvers<void>();
  const { call, socket, lifetime } = await author(t, async (op, signal) => {
    if (op.path === "/health") return health();
    if (op.path === "/peers") { await release.promise; signal.throwIfAborted(); return Response.json({ peers: [] }); }
    if (op.path === "/addresses") throw Error("lost");
    if (op.path === "/chainstate") return new Response(null, { status: 504 });
    if (op.method === "POST") return new Response(null, { status: 502 });
    return hang(op, signal);
  });
  assert.equal(await call("ready"), lifetime);
  const slow = call("operation", read("/peers")), stalled = call("operation", read("/readiness"));
  assert.equal(await call("operation", read("/addresses")), null);
  assert.equal(await call("operation", upload), null, "an upload without a clear answer has no proof");
  assert.deepEqual(await call("operation", read("/chainstate")), { status: 503, headers: {}, body: "" });
  assert.equal(await call("cancel", stalled.id), null);
  assert.equal(await stalled, null);
  release.resolve();
  assert.equal((await slow as { status: number }).status, 200);
  assert.equal(await call("custody"), lifetime);
  assert.equal(socket.destroyed, false);
});

test("a node that never answers is not ready, and the same connection works once it answers", { timeout: 20_000 }, async t => {
  let answers = false;
  const { call, socket, lifetime } = await author(t, (op, signal) => answers ? Promise.resolve(health()) : hang(op, signal));
  const began = Date.now();
  assert.equal(await call("ready"), null);
  assert(Date.now() - began < 8000);
  assert.equal(await call("operation", read("/health")), null, "too early");
  answers = true;
  assert.equal(await call("ready"), lifetime);
  assert.equal((await call("operation", read("/health")) as { status: number }).status, 200);
  assert.equal(socket.destroyed, false);
});

test("a changed custody or a request outside the list ends the connection", async t => {
  for (const change of ["custody", "path", "owner"]) {
    const { call, socket, state, lifetime } = await author(t, async () => health());
    assert.equal(await call("ready"), lifetime);
    const closed = once(socket, "close");
    if (change === "custody") state.custody = false;
    void call("operation", change === "path" ? read("/wallet") : change === "owner" ? read(`/feeds/${"6".repeat(40)}/${hex("b")}`) : read("/health"));
    await closed;
  }
});

test("setup can ask what needs no record, and gets nothing else on that connection", async t => {
  for (const next of ["custody", "ready", "operation", "check", "bind"]) {
    const { call, socket } = await author(t, async () => assert.fail("no request may leave"), false);
    assert.equal(await call("check"), "installed");
    const closed = once(socket, "close");
    void call(next, next === "operation" ? read("/health") : next === "bind" ? { records: {}, bootId } : null);
    await closed;
  }
  const { call, socket, state } = await author(t, async () => health(), false), closed = once(socket, "close");
  state.custody = false;
  void call("check").then(() => assert.fail("a failed check has no answer"));
  await closed;
  assert.equal(state.refused, 1);
});

test("only a refused first message says so, once, and never why", async t => {
  const bound = await author(t, async () => health()), closed = once(bound.socket, "close");
  bound.state.custody = false;
  void bound.call("custody");
  await closed;
  assert.equal(bound.state.refused, 0, "a lost connection is not a refused start");
  const { promise, resolve } = Promise.withResolvers<string>();
  const child = execFile(process.execPath, ["--input-type=module", "-e", `
    const { fixedErrors } = await import(${JSON.stringify(import.meta.resolve("../deploy/bee-writer/private-live-author.ts"))});
    fixedErrors();
    process.emitWarning("secret");
    setTimeout(() => ${"Promise.reject(Error('secret /var/lib/pirate-live-author/x/token'))"}, 20);
    setTimeout(() => {}, 5000);
  `], (_, stdout, stderr) => resolve(stdout + stderr));
  assert.equal(await promise, "private_live_author_refused\n");
  assert.equal(child.exitCode, 1);
});

const proxySite = { serviceIP: "127.0.0.1", writerHost: "writer.example.test" };
const proxySecret = "s".repeat(40);
const tcpAddress = (port: number) => "0100007F:" + port.toString(16).toUpperCase().padStart(4, "0");
const listenerUid = () => {
  const uid = process.getuid!();
  return uid > 0 ? uid : 65534;
};

// Real kernel TCP listener whose accept() waits for a line on stdin (or never runs).
async function startListener(t: TestContext, mode: "gated" | "immediate" | "never") {
  const script = [
    "import socket, sys",
    "mode = sys.argv[1]",
    "s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)",
    "s.bind(('127.0.0.1', 0))",
    "s.listen(16)",
    "print(s.getsockname()[1], flush=True)",
    "if mode == 'never':",
    "    sys.stdin.readline()",
    "else:",
    "    if mode == 'gated':",
    "        sys.stdin.readline()",
    "    conn, _ = s.accept()",
    "    conn.settimeout(2)",
    "    try:",
    "        data = conn.recv(4096)",
    "    except OSError:",
    "        data = b''",
    "    print(len(data), flush=True)",
    "    if data:",
    "        conn.sendall(b'HTTP/1.1 200 OK\\r\\nContent-Length: 2\\r\\nConnection: close\\r\\n\\r\\n{}')",
    "    conn.close()",
    "s.close()",
  ].join("\n");
  const uid = listenerUid();
  const child = spawn("/usr/bin/python3", ["-I", "-B", "-c", script, mode], {
    cwd: "/",
    stdio: ["pipe", "pipe", "inherit"],
    ...(process.geteuid!() === 0 ? { uid, gid: uid } : {}),
  });
  t.after(() => {
    child.stdin.end();
    if (child.exitCode === null) child.kill("SIGKILL");
  });
  let buffer = "";
  const lines: string[] = [];
  const waiters: ((line: string) => void)[] = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const nl = buffer.indexOf("\n");
      if (nl < 0) break;
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      const next = waiters.shift();
      if (next) next(line);
      else lines.push(line);
    }
  });
  const nextLine = () => lines.length ? Promise.resolve(lines.shift()!) : new Promise<string>(resolve => waiters.push(resolve));
  const port = Number(await nextLine());
  assert(Number.isSafeInteger(port) && port > 0);
  return {
    port,
    release: () => { child.stdin.write("\n"); },
    bytesReceived: async () => Number(await nextLine()),
  };
}

function rewritePeerRow(table: string, port: number, transform: (cols: string[]) => string[] | null) {
  const local = tcpAddress(port);
  return table.split("\n").map(line => {
    const cols = line.trim().split(/\s+/);
    if (cols[1] !== local || cols[2] === "00000000:0000") return line;
    const next = transform(cols);
    return next ? next.join(" ") : "";
  }).filter(Boolean).join("\n");
}

function duplicatePeerRow(table: string, port: number, secondTransform?: (cols: string[]) => string[]) {
  const local = tcpAddress(port);
  return table.split("\n").flatMap(line => {
    const cols = line.trim().split(/\s+/);
    if (cols[1] !== local || cols[2] === "00000000:0000") return [line];
    const extra = secondTransform ? secondTransform([...cols]) : cols;
    return [line, extra.join(" ")];
  }).join("\n");
}

function rewriteListenerUid(table: string, port: number, newUid: number) {
  const local = tcpAddress(port);
  return table.split("\n").map(line => {
    const cols = line.trim().split(/\s+/);
    if (cols[1] === local && cols[2] === "00000000:0000" && cols[3] === "0A") {
      const copy = [...cols];
      copy[7] = String(newUid);
      return copy.join(" ");
    }
    return line;
  }).join("\n");
}

test("proxy waits briefly when the writer proxy accepts late, including Linux 6.8 uid 0", async t => {
  const selfUid = listenerUid();
  assert(selfUid > 0);

  // 1. Real kernel accept queue: server does not call accept() until after the first /proc/self/net/tcp read.
  const delayed = await startListener(t, "gated");
  let rightCalls = 0, reads = 0;
  const reply = await proxy(read("/health"), AbortSignal.timeout(5000), proxySite, async () => {
    rightCalls++;
    return proxySecret;
  }, {
    port: delayed.port,
    uid: async () => selfUid,
    tcp: async () => {
      const table = await readFile("/proc/self/net/tcp", "utf8");
      reads++;
      if (reads === 1) delayed.release();
      return table;
    },
    waitMs: 1000,
    pollMs: 10,
  });
  assert.equal(reply.status, 200);
  assert.equal(await reply.text(), "{}");
  assert.equal(rightCalls, 1);
  assert(reads >= 2, "must wait until accept() assigns a socket inode");
  assert((await delayed.bytesReceived()) > 0);

  // 2. Exact Linux 6.8 pre-accept shape: state 01, uid 0, inode 0 while listener belongs to proxy uid.
  const accepted = await startListener(t, "immediate");
  let rightCalls68 = 0, reads68 = 0;
  const reply68 = await proxy(read("/health"), AbortSignal.timeout(5000), proxySite, async () => {
    rightCalls68++;
    return proxySecret;
  }, {
    port: accepted.port,
    uid: async () => selfUid,
    tcp: async () => {
      const table = await readFile("/proc/self/net/tcp", "utf8");
      reads68++;
      if (reads68 <= 2) {
        return rewritePeerRow(table, accepted.port, cols => {
          const copy = [...cols];
          copy[3] = "01";
          copy[7] = "0";
          copy[9] = "0";
          return copy;
        });
      }
      return table;
    },
    waitMs: 1000,
    pollMs: 10,
  });
  assert.equal(reply68.status, 200);
  assert.equal(rightCalls68, 1);
  assert(reads68 >= 3);
  assert((await accepted.bytesReceived()) > 0);
});

test("proxy refuses a stranger account, root listener or root-accepted socket, or bad state at once", async t => {
  const selfUid = listenerUid();

  // Stranger account (real accepted socket owned by selfUid when proxy expects selfUid + 1).
  const stranger = await startListener(t, "immediate");
  let rightCalls = 0, reads = 0;
  const began = Date.now();
  await assert.rejects(proxy(read("/health"), AbortSignal.timeout(5000), proxySite, async () => {
    rightCalls++;
    return proxySecret;
  }, {
    port: stranger.port,
    uid: async () => selfUid + 1,
    tcp: async () => { reads++; return readFile("/proc/self/net/tcp", "utf8"); },
    waitMs: 2000,
    pollMs: 10,
  }));
  assert.equal(reads, 1, "stranger account must refuse on the first read without waiting");
  assert(Date.now() - began < 500);
  assert.equal(rightCalls, 0);
  assert.equal(await stranger.bytesReceived(), 0);

  // Root-accepted (uid 0, positive inode), root-listening unaccepted (listener uid 0, peer uid 0 inode 0),
  // and non-established state (08) all refuse on the first read without reading right().
  const cases: { name: string; transform: (table: string, port: number) => string }[] = [
    {
      name: "root-accepted",
      transform: (table, port) => rewritePeerRow(table, port, cols => {
        const copy = [...cols];
        copy[3] = "01";
        copy[7] = "0";
        copy[9] = "99999";
        return copy;
      }),
    },
    {
      name: "root-listener-unaccepted",
      transform: (table, port) => rewriteListenerUid(rewritePeerRow(table, port, cols => {
        const copy = [...cols];
        copy[3] = "01";
        copy[7] = "0";
        copy[9] = "0";
        return copy;
      }), port, 0),
    },
    {
      name: "non-established-state",
      transform: (table, port) => rewritePeerRow(table, port, cols => {
        const copy = [...cols];
        copy[3] = "08";
        copy[7] = "0";
        copy[9] = "0";
        return copy;
      }),
    },
  ];

  for (const item of cases) {
    const srv = await startListener(t, "immediate");
    let caseRights = 0, caseReads = 0;
    await assert.rejects(proxy(read("/health"), AbortSignal.timeout(5000), proxySite, async () => {
      caseRights++;
      return proxySecret;
    }, {
      port: srv.port,
      uid: async () => selfUid,
      tcp: async () => {
        caseReads++;
        return item.transform(await readFile("/proc/self/net/tcp", "utf8"), srv.port);
      },
      waitMs: 2000,
      pollMs: 10,
    }), item.name);
    assert.equal(caseReads, 1, item.name + " must refuse at once");
    assert.equal(caseRights, 0, item.name + " must not read right()");
    assert.equal(await srv.bytesReceived(), 0, item.name + " must send no bytes");
  }
});

test("proxy refuses a listener that never accepts after the short wait without reading right()", async t => {
  const selfUid = listenerUid();
  const stuck = await startListener(t, "never");
  const waitMs = 400;
  let clock = 10_000, rightCalls = 0, reads = 0;
  const nowMock = t.mock.method(performance, "now", () => clock);
  try {
    await assert.rejects(proxy(read("/health"), AbortSignal.timeout(5000), proxySite, async () => {
      rightCalls++;
      return proxySecret;
    }, {
      port: stuck.port,
      uid: async () => selfUid,
      tcp: async () => {
        const table = await readFile("/proc/self/net/tcp", "utf8");
        reads++;
        // Just before waitMs on read 1 must still poll; just after waitMs on read 2 must refuse.
        clock = reads === 1 ? 10_000 + waitMs - 1 : reads === 2 ? 10_000 + waitMs + 1 : clock + 1000;
        return table;
      },
      waitMs,
      pollMs: 10,
    }), error => error instanceof assert.AssertionError);
  } finally {
    nowMock.mock.restore();
  }
  assert.equal(reads, 2, "must poll once just before waitMs and refuse just after");
  assert.equal(rightCalls, 0);
});

test("proxy retries when /proc/self/net/tcp skips or duplicates the peer row once", async t => {
  const selfUid = listenerUid();

  await t.test("missing row once, then the real table: 200", async st => {
    const missingOnce = await startListener(st, "immediate");
    let missingRights = 0, missingReads = 0;
    const missingReply = await proxy(read("/health"), AbortSignal.timeout(5000), proxySite, async () => {
      missingRights++;
      return proxySecret;
    }, {
      port: missingOnce.port,
      uid: async () => selfUid,
      tcp: async () => {
        const table = await readFile("/proc/self/net/tcp", "utf8");
        missingReads++;
        return missingReads === 1 ? rewritePeerRow(table, missingOnce.port, () => null) : table;
      },
      waitMs: 1000,
      pollMs: 10,
    });
    assert.equal(missingReply.status, 200);
    assert.equal(await missingReply.text(), "{}");
    assert.equal(missingRights, 1);
    assert(missingReads >= 2);
    assert((await missingOnce.bytesReceived()) > 0);
  });

  await t.test("duplicated row once, then the real table: 200", async st => {
    const duplicateOnce = await startListener(st, "immediate");
    let duplicateRights = 0, duplicateReads = 0;
    const duplicateReply = await proxy(read("/health"), AbortSignal.timeout(5000), proxySite, async () => {
      duplicateRights++;
      return proxySecret;
    }, {
      port: duplicateOnce.port,
      uid: async () => selfUid,
      tcp: async () => {
        const table = await readFile("/proc/self/net/tcp", "utf8");
        duplicateReads++;
        return duplicateReads === 1 ? duplicatePeerRow(table, duplicateOnce.port) : table;
      },
      waitMs: 1000,
      pollMs: 10,
    });
    assert.equal(duplicateReply.status, 200);
    assert.equal(await duplicateReply.text(), "{}");
    assert.equal(duplicateRights, 1);
    assert(duplicateReads >= 2);
    assert((await duplicateOnce.bytesReceived()) > 0);
  });
});

test("proxy refuses persistent missing or duplicated peer rows past waitMs, and a wrong-user single row after a duplicate", async t => {
  const selfUid = listenerUid();

  // Persistent missing row or persistent duplicated row: still polls just before waitMs,
  // refuses at waitMs, never calls right(), and sends zero bytes.
  const persistentCases: { name: string; transform: (table: string, port: number) => string }[] = [
    { name: "persistent-missing-row", transform: (table, port) => rewritePeerRow(table, port, () => null) },
    { name: "persistent-duplicate-row", transform: (table, port) => duplicatePeerRow(table, port) },
  ];
  for (const item of persistentCases) {
    const srv = await startListener(t, "immediate");
    const waitMs = 400;
    let clock = 10_000, caseRights = 0, caseReads = 0;
    const nowMock = t.mock.method(performance, "now", () => clock);
    try {
      await assert.rejects(proxy(read("/health"), AbortSignal.timeout(5000), proxySite, async () => {
        caseRights++;
        return proxySecret;
      }, {
        port: srv.port,
        uid: async () => selfUid,
        tcp: async () => {
          const table = await readFile("/proc/self/net/tcp", "utf8");
          caseReads++;
          // Just before waitMs on read 1 must still poll; at waitMs on read 2 must refuse.
          clock = caseReads === 1 ? 10_000 + waitMs - 1 : caseReads === 2 ? 10_000 + waitMs : clock + 1000;
          return item.transform(table, srv.port);
        },
        waitMs,
        pollMs: 10,
      }), error => error instanceof assert.AssertionError);
    } finally {
      nowMock.mock.restore();
    }
    assert.equal(caseReads, 2, item.name + " must still poll just before waitMs and refuse at waitMs");
    assert.equal(caseRights, 0, item.name + " must not read right()");
    assert.equal(await srv.bytesReceived(), 0, item.name + " must send no bytes");
  }

  // Twice, of which one has a wrong user, then a single row with the wrong user: refused at once on the second read.
  const wrongUser = await startListener(t, "immediate");
  let wrongRights = 0, wrongReads = 0;
  await assert.rejects(proxy(read("/health"), AbortSignal.timeout(5000), proxySite, async () => {
    wrongRights++;
    return proxySecret;
  }, {
    port: wrongUser.port,
    uid: async () => selfUid,
    tcp: async () => {
      const table = await readFile("/proc/self/net/tcp", "utf8");
      wrongReads++;
      if (wrongReads === 1) {
        return duplicatePeerRow(table, wrongUser.port, cols => {
          cols[3] = "01";
          cols[7] = String(selfUid + 1);
          cols[9] = "99999";
          return cols;
        });
      }
      return rewritePeerRow(table, wrongUser.port, cols => {
        const copy = [...cols];
        copy[3] = "01";
        copy[7] = String(selfUid + 1);
        copy[9] = "99999";
        return copy;
      });
    },
    waitMs: 2000,
    pollMs: 10,
  }), error => error instanceof assert.AssertionError);
  assert.equal(wrongReads, 2, "must retry the duplicated read and refuse at once on the single wrong-user row");
  assert.equal(wrongRights, 0);
  assert.equal(await wrongUser.bytesReceived(), 0);
});

test("proxy stops waiting at once when aborted while the listener has not accepted", async t => {
  const selfUid = listenerUid();
  const stuck = await startListener(t, "never");
  const controller = new AbortController();
  const abortReason = Error("cancelled-while-waiting");
  let rightCalls = 0, reads = 0, abortedAt = 0;
  let timer: NodeJS.Timeout | undefined;
  t.after(() => clearTimeout(timer));
  await assert.rejects(proxy(read("/health"), controller.signal, proxySite, async () => {
    rightCalls++;
    return proxySecret;
  }, {
    port: stuck.port,
    uid: async () => selfUid,
    tcp: async () => {
      const table = await readFile("/proc/self/net/tcp", "utf8");
      reads++;
      if (reads === 1) timer = setTimeout(() => { abortedAt = performance.now(); controller.abort(abortReason); }, 50);
      return table;
    },
    waitMs: 10_000,
    pollMs: 4000,
  }), error => error === abortReason || (error instanceof Error && error.name === "AbortError" && error.cause === abortReason));
  const afterAbort = performance.now() - abortedAt;
  assert.equal(reads, 1, "must stop during the long poll wait without polling again");
  assert(abortedAt > 0 && afterAbort < 500, `abort took too long: ${afterAbort}ms`);
  assert.equal(rightCalls, 0);

  // An abort during the read that would have returned the proven row must not call right().
  const hasAcceptedRow = (table: string, port: number) => {
    const local = tcpAddress(port);
    return table.split("\n").some(line => {
      const cols = line.trim().split(/\s+/);
      return cols[1] === local && cols[2] !== "00000000:0000" && cols[3] === "01" && /^[1-9][0-9]*$/.test(cols[9] ?? "");
    });
  };
  const proven = await startListener(t, "immediate");
  const abortDuringRead = new AbortController();
  const readAbortReason = Error("cancelled-during-read");
  let duringRightCalls = 0;
  await assert.rejects(proxy(read("/health"), abortDuringRead.signal, proxySite, async () => {
    duringRightCalls++;
    return proxySecret;
  }, {
    port: proven.port,
    uid: async () => selfUid,
    tcp: async () => {
      let table = await readFile("/proc/self/net/tcp", "utf8");
      for (let i = 0; i < 40 && !hasAcceptedRow(table, proven.port); i++) {
        await new Promise(resolve => setTimeout(resolve, 5));
        table = await readFile("/proc/self/net/tcp", "utf8");
      }
      assert(hasAcceptedRow(table, proven.port), "expected proven row before abort");
      abortDuringRead.abort(readAbortReason);
      return table;
    },
    waitMs: 5000,
    pollMs: 10,
  }), error => error === readAbortReason);
  assert.equal(duringRightCalls, 0);
  assert.equal(await proven.bytesReceived(), 0);

  // A proven row returned after the wait deadline has elapsed still passes.
  const late = await startListener(t, "gated");
  const lateWaitMs = 1000;
  let lateRightCalls = 0, lateReads = 0, lateFirstReadAt = 0;
  const lateStarted = performance.now();
  const lateReply = await proxy(read("/health"), AbortSignal.timeout(5000), proxySite, async () => {
    lateRightCalls++;
    return proxySecret;
  }, {
    port: late.port,
    uid: async () => selfUid,
    tcp: async () => {
      lateReads++;
      if (lateReads === 1) {
        lateFirstReadAt = performance.now();
        const table = await readFile("/proc/self/net/tcp", "utf8");
        late.release();
        return table;
      }
      // Measure from after verifyProxyPeer sets its deadline (before read 1) so the deadline has truly passed.
      const pastDeadline = Math.max(lateStarted, lateFirstReadAt) + lateWaitMs + 50;
      for (let wait = pastDeadline - performance.now(); wait > 0; wait = pastDeadline - performance.now()) {
        await new Promise(resolve => setTimeout(resolve, Math.ceil(wait)));
      }
      let table = await readFile("/proc/self/net/tcp", "utf8");
      for (let i = 0; i < 200 && !hasAcceptedRow(table, late.port); i++) {
        await new Promise(resolve => setTimeout(resolve, 5));
        table = await readFile("/proc/self/net/tcp", "utf8");
      }
      assert(hasAcceptedRow(table, late.port), "expected proven row after wait deadline");
      return table;
    },
    waitMs: lateWaitMs,
    pollMs: 10,
  });
  assert.equal(lateReply.status, 200);
  assert.equal(lateRightCalls, 1);
  assert.equal(lateReads, 2);
  assert((await late.bytesReceived()) > 0);
});

test("completed operations release their abort signals and proxy listeners without affecting concurrent work", async t => {
  const releaseSlow = Promise.withResolvers<void>();
  const seen = new Map<string, AbortSignal>();
  const { call, lifetime } = await author(t, async (op, signal) => {
    seen.set(op.path, signal);
    if (op.path === "/peers") {
      await releaseSlow.promise;
      signal.throwIfAborted();
      return Response.json({ peers: [] });
    }
    return health();
  });
  assert.equal(await call("ready"), lifetime);
  assert.equal(seen.get("/health")?.aborted, true, "ready must detach its signal after answering");

  const slow = call("operation", read("/peers"));
  const fast = await call("operation", read("/chainstate")) as { status: number } | null;
  assert.equal(fast?.status, 200, "cleaning up the signal must not null the operation's own answer");
  assert.equal(seen.get("/chainstate")?.aborted, true, "finished operation must detach its signal from the connection");
  assert.equal(seen.get("/peers")?.aborted, false, "finishing one operation must not abort a concurrent operation");

  releaseSlow.resolve();
  assert.equal((await slow as { status: number } | null)?.status, 200);
  assert.equal(seen.get("/peers")?.aborted, true);

  // proxy() itself must leave zero abort listeners on a long-lived caller signal.
  const selfUid = listenerUid();
  const shared = new AbortController();
  for (let i = 0; i < 3; i++) {
    const srv = await startListener(t, "immediate");
    const res = await proxy(read("/health"), shared.signal, proxySite, async () => proxySecret, {
      port: srv.port,
      uid: async () => selfUid,
    });
    assert.equal(res.status, 200);
    assert((await srv.bytesReceived()) > 0);
  }
  // Allow libuv's socket close phase to emit ClientRequest close and detach its abort listener.
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(getEventListeners(shared.signal, "abort").length, 0, "proxy() must not leak abort listeners");
});
