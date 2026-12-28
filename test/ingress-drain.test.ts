// A stop can finish on child exit alone, a second stop can bypass the first
// drain, or a failed launch can return control while phone evidence is pending.
import assert from "node:assert/strict";
import { copyFile, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { lowPortNamespace } from "./fixtures/low-port-namespace.ts";

if (process.argv[2] === "drain") {
  const interfaces = (await readFile("/proc/net/dev", "utf8")).trim().split("\n").slice(2);
  assert.deepEqual(interfaces.map(line => line.split(":")[0].trim()), ["lo"]);
  await import("./fixtures/primary-service-key.ts"); // Disposable trust only. No approval.
  const { startPublicIngress } = await import("../deploy/linux/public-ingress.ts");
  const { ingressFixture } = await import("./fixtures/linux-web2-installation.ts");
  const { sharedLeaf } = await import("./fixtures/shared-ingress.ts");
  const f = await ingressFixture();
  const mode = process.argv[3];
  const events: string[] = [];
  try {
    const hostname = "upstream.test", origin = "https://" + hostname;
    const entrance = await sharedLeaf(f.root, "DNS:" + hostname, hostname);
    const placement = { ipv4: "192.0.2.10", ipv6: null, hostFingerprint: "1".repeat(64) };
    const phone = { ipv4: placement.ipv4, publicKey: "A".repeat(43), revision: 2, origins: ["https://site.test"] };
    const site = { ...f.ingress, origin, httpPort: 80, httpsPort: 443, phone,
      tls: { kind: "hns-primary", entrance, placement } };
    const communityId = "0x" + "42".repeat(32);
    const identity = { communityId, installationId: "0x" + "11".repeat(32), enrollmentId: "0x" + "22".repeat(32) };
    await mkdir(join(f.root, "config", "wizard"), { mode: 0o700 });
    await copyFile(f.ingress.upstreamCaFile, join(f.root, "server.crt"));
    f.setApplicationHandler((_, res) => {
      res.end(JSON.stringify({ schema: "pirate.community-client-config/1", communityId, canonicalOrigin: origin }));
    });
    const lease = {
      ...f.lease,
      async record(phase: string, facts: unknown) {
        if (phase === "phone-reads-closed") {
          // Hold the real write until the isolated event loop has run all
          // runnable stop continuations and closed the listener sockets.
          f.upstream.unref();
          await new Promise<void>(resolve => process.once("beforeExit", () => resolve()));
          const saved = await f.lease.record(phase, facts);
          events.push("saved");
          return saved;
        }
        const saved = await f.lease.record(phase, facts);
        if (mode === "failed-start" && phase === "public-ingress-process") throw Error("lost journal acknowledgement");
        return saved;
      },
    };
    const launch = startPublicIngress(site, lease, lease.assertHeld, communityId, { kind: "client", identity });
    if (mode === "failed-start") {
      await assert.rejects(launch, /lost journal acknowledgement/);
      events.push("failed");
    } else {
      const edge = await launch;
      if (mode === "failed-cleanup") {
        const gate = (await readdir(lease.directory)).find(name => name.startsWith(".primary-"));
        assert(gate);
        await mkdir(join(lease.directory, gate, "retained"));
        await assert.rejects(edge.stop(), { code: "ENOTEMPTY" });
        events.push("rejected");
        await assert.rejects(edge.stop(), { code: "ENOTEMPTY" });
      } else {
        const stop = async () => {
          const result = await edge.stop();
          events.push("stopped");
          return result;
        };
        const first = stop();
        const exit = await edge.terminal;
        assert.deepEqual(await Promise.all([first, stop()]), [exit, exit]);
        assert.deepEqual(await stop(), exit);
      }
    }
    const gates = (await readdir(lease.directory)).filter(name => name.startsWith(".primary-"));
    assert.equal(gates.length, mode === "failed-cleanup" ? 1 : 0);
  } finally {
    await f.close();
    await rm(f.root, { recursive: true, force: true });
  }
  process.stdout.write(JSON.stringify(events));
} else {
  const { default: test } = await import("node:test");
  test("primary ingress drains phone evidence across exit, repeated stop and failed startup", { timeout: 90000 }, async t => {
    const run = await lowPortNamespace(t, 25000, true);
    if (!run) return t.skip("this host does not allow a private network namespace");
    assert.deepEqual(await run(80, import.meta.filename, "drain", "stop"), ["saved", "stopped", "stopped", "stopped"]);
    assert.deepEqual(await run(80, import.meta.filename, "drain", "failed-cleanup"), ["saved", "rejected"]);
    assert.deepEqual(await run(80, import.meta.filename, "drain", "failed-start"), ["saved", "failed"]);
  });
}
