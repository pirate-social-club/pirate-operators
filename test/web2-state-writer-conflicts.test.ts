// An earlier installation's container keeps its mounts after it stops, and
// installation refuses it. The owner must read its name before approval 1.
// Ways this can fail:
// 1. A stopped container, a parent folder, the whole disk or a folder inside is missed.
// 2. The community's own container, a read-only mount, a tmpfs, an empty source
//    or an unrelated or similarly named folder is reported.
// 3. The names are reported, but installation no longer refuses.
// 4. The Wizard reaches a wallet step first, saves something, or remembers a refusal.
// 5. A failed read passes, or is shown as a conflict.
// 6. The check blocks recovery after the owner approved installation.
// 7. A refusal after that approval has no names.
// 8. The text is too long for the setup page, which would then drop it.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { createServer } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { createWizardServer } from "../apps/community-wizard/server/http.ts";
import {
  stoppedFailureFromError,
  stoppedStatusPresentation,
  stopsBeforeWallet,
} from "../apps/community-wizard/src/setup/setup-failure.ts";
import { createWeb2WizardClient } from "../apps/community-wizard/src/web2-api.ts";
import type { Web2Setup } from "../apps/community-wizard/server/web2-setup.ts";
import { acquireOperation, hash, processIdentity } from "../deploy/linux/backend-state.ts";
import { createLocalController, type InstalledTarget } from "../deploy/linux/local-target-controller.ts";
import { stateWriterMessage } from "../packages/community-setup/state-writer-conflicts.ts";
import { approval, host, rpc, selection, SIGNATURE } from "./fixtures/web2-activation-community.ts";

type Row = { Id: string; Name: string; Mounts: Array<{ Type: string; Source: string; Destination: string; RW: boolean }> };
const id = (n: string) => n.repeat(64);
const row = (n: string, name: string, ...mounts: Array<[source: string, writable: boolean, type?: string]>): Row => ({
  Id: id(n),
  Name: "/" + name,
  Mounts: mounts.map(([Source, RW, Type = "bind"]) => ({ Type, Source, Destination: "/mounted", RW })),
});

/** The real controller with a stand-in Docker client that lists these rows. */
async function controllerFixture(t: TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "writers-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ["control", "docker-config", "resources", "output"])
    await mkdir(join(root, name), { mode: 0o700 });
  const socket = join(root, "docker.sock"),
    server = createServer();
  server.listen(socket);
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const state = join(root, "containers.json"),
    log = join(root, "commands.jsonl"),
    docker = join(root, "docker.mjs");
  await writeFile(docker, `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
while (args[0] === "--host" || args[0] === "--config") args.splice(0, 2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const rows = JSON.parse(readFileSync(${JSON.stringify(state)}, "utf8"));
if (args[0] === "info") console.log(JSON.stringify({ ID: "ENGINE", Name: ${JSON.stringify(hostname())}, OSType: "linux", Architecture: "x86_64", Driver: "overlay2" }));
else if (args[0] === "container" && args[1] === "ls") {
  if (!args.includes("--all")) process.exit(1);
  console.log(rows.map((r) => r.Id).join("\\n"));
} else if (args[0] === "inspect") for (const r of rows) console.log(JSON.stringify(r));
else process.exit(1);
`, { mode: 0o700 });
  const holder = await processIdentity(process.pid);
  assert(holder);
  const lease = await acquireOperation(join(root, "control"), "writers", "writers", {}, holder.pidNamespace);
  const data = "/var/lib/pirate-community/data",
    native = "/var/lib/pirate-community/native",
    plans = "/var/lib/pirate-community/plans";
  const target: InstalledTarget = {
    installationId: "writers", daemonId: "ENGINE", docker, dockerSha256: hash(await readFile(docker)), socket,
    dockerConfig: join(root, "docker-config"), stateRoot: root, maintenanceDirectory: join(root, "maintenance"),
    resourceDirectory: join(root, "resources"), outputDirectory: join(root, "output"), cwd: root,
    environment: { HOME: process.env.HOME }, hostWriters: [], allowedReadOnlyRoots: [], allowedWritableRoots: [],
    containers: [{
      key: "application", name: "pirate-community", imageId: "sha256:" + hash("image"), configurationDigest: hash("configuration"),
      ingress: true, user: "1000:1000", argv: ["fixture"], roles: ["application"], network: hash("network"), ports: [],
      mounts: [{ source: data, target: data, readOnly: false }, { source: native, target: native, readOnly: false },
        { source: plans, target: plans, readOnly: true }],
    }],
  };
  const controller = await createLocalController(target, lease);
  t.after(() => controller.dispose());
  const put = (...rows: Row[]) => writeFile(state, JSON.stringify(rows));
  const commands = async () =>
    (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as string[]);
  return { controller, put, commands, data, native, plans };
}
const soon = () => AbortSignal.timeout(90_000);

test("other containers that can write to the storage are named, and installation still refuses them", async (t) => {
  const { controller, put, commands, data, native, plans } = await controllerFixture(t);
  const conflicts: Array<[Row, string[]]> = [
    [row("a", "old-community", [native, true], [data, true], [plans, false]), [data, native]],
    [row("b", "whole-folder", ["/var/lib/pirate-community", true]), ["/var/lib/pirate-community"]],
    [row("c", "one-database", [data + "/db", true, "volume"]), [data + "/db"]],
    [row("1", "whole-disk", ["/", true]), ["/"]],
  ];
  const harmless = [
    row("d", "backup-reader", [data, false]),
    row("e", "similar-name", ["/var/lib/pirate-community/data-old", true], ["/var/lib/pirate-community-2/data", true]),
    row("f", "plans-writer", [plans, true]),
    row("0", "no-mounts"),
    row("2", "memory-only", ["", true, "tmpfs"], [data, true, "tmpfs"]),
    row("3", "empty-source", ["", true, "volume"], ["", true]),
    row("4", "disk-reader", ["/", false]),
  ];
  await put(row("9", "pirate-community", [data, true], [native, true]), ...harmless, ...conflicts.map(([value]) => value));
  assert.deepEqual(
    await controller.inspectStateWriterConflicts(soon()),
    conflicts.map(([value, paths]) => ({ id: value.Id, name: value.Name.slice(1), paths })),
  );
  // It only looked.
  for (const args of await commands())
    assert(args[0] === "info" || args[0] === "inspect" || (args[0] === "container" && args[1] === "ls"), args.join(" "));

  for (const [value] of conflicts) {
    await put(value);
    await assert.rejects(controller.inspectHost(soon()), { message: "unregistered_state_writer" }, value.Name);
  }
  await put(row("9", "pirate-community", [data, true], [native, true]), ...harmless);
  assert.deepEqual(await controller.inspectStateWriterConflicts(soon()), []);
  await put(...harmless);
  await controller.inspectHost(soon());
  await put();
  assert.deepEqual(await controller.inspectStateWriterConflicts(soon()), []);
});

const OLD = { id: id("a"), name: "old-community", paths: ["/var/lib/pirate-community/data"] };
const SENTENCE =
  "Another container on this server uses this community’s storage: old-community. If you no longer need it, stop and remove it, then try again.";

/** The browser's own client over the real server, as the page uses them. */
async function browser(t: TestContext, setup: Web2Setup) {
  const server = createWizardServer(undefined, "/nonexistent", { infisical: false, cloudflare: false },
    { web2: setup, authorizeWeb2: async () => {} });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = createWeb2WizardClient((path, init) => {
    const headers = new Headers(init?.headers);
    if (init?.method === "POST") headers.set("origin", origin);
    return fetch(origin + String(path), { ...init, headers });
  });
  /** What the stopped page shows for the refusal, or undefined after a pass. */
  return async (action: Parameters<typeof client.send>[0], input: Record<string, unknown>) => {
    try {
      await client.send(action, input, await client.state());
      return undefined;
    } catch (error) {
      const { code, detail } = stoppedStatusPresentation(stoppedFailureFromError(error));
      return { code, detail, beforeWallet: stopsBeforeWallet(error) };
    }
  };
}
const opener = { openerOrigin: "http://127.0.0.1:4173" };

test("the owner reads the container's name before Connect wallet and approval 1, and can continue once it is gone", async (t) => {
  const { open, service } = await host(t);
  const wizard = await open(rpc()),
    act = await browser(t, wizard.setup),
    before = wizard.view();
  assert.equal(before.stateWritersChecked, true);
  service.stateWriters = [OLD];
  const refused = { code: "unregistered_state_writer", detail: SENTENCE, beforeWallet: true };
  assert.deepEqual(await act("signing-preflight", opener), refused);
  // A page that skipped the check cannot start enrollment either.
  assert.deepEqual(await act("prepare", selection), refused);
  assert.deepEqual(wizard.view(), before);
  assert.deepEqual([service.probes, service.hostedRequests], [0, 0]);

  service.stateWriters = [];
  assert.equal(await act("signing-preflight", opener), undefined);
  assert.equal(await act("prepare", selection), undefined);

  // It can appear between two approvals, also across a restart.
  service.stateWriters = [OLD];
  const again = await open(rpc()),
    later = await browser(t, again.setup);
  assert.deepEqual(await later("signing-preflight", opener), refused);
  assert.deepEqual(await later("authorize", { signature: SIGNATURE }), refused);
  assert.equal(again.view().controllerAuthorized, false);
});

test("a failed container read stops with its own reason, and two pages can check at once", async (t) => {
  const { open } = await host(t);
  let fail = true,
    running = 0,
    reads = 0;
  const installation = {
    // As the host does, refuse a second operation while one runs.
    stateWriterConflicts: async () => {
      assert.equal(running++, 0, "overlapping host operations");
      reads++;
      await new Promise((resolve) => setTimeout(resolve, 20));
      running--;
      if (fail) throw new Error("docker unavailable at /private/path");
      return [];
    },
    prepare: async () => assert.fail("unexpected"), apply: async () => assert.fail("unexpected"),
    status: async () => assert.fail("unexpected"), close: async () => {},
  };
  const wizard = await open(rpc(), undefined, { installation }),
    act = await browser(t, wizard.setup);
  assert.deepEqual(await act("signing-preflight", opener), {
    code: "web2_state_writer_check_unavailable",
    detail: "Couldn’t check the other containers on this server. Try again.",
    beforeWallet: true,
  });
  fail = false;
  reads = 0;
  await Promise.all([wizard.preflight(), wizard.preflight()]);
  assert.equal(reads, 1);
  assert.equal(wizard.view().busy, false);
});

test("after the owner approved installation the check steps aside, and the host's own refusal gets the names", async (t) => {
  const { open, service } = await host(t);
  const first = await open(rpc());
  await first.send("prepare", selection);
  await first.send("authorize", { signature: SIGNATURE });
  await first.send("installation-prepare");
  service.applyRefusal = "unregistered_state_writer";
  const act = await browser(t, first.setup);
  // The container appears while the approved installation starts.
  service.onApply = () => { service.stateWriters = [OLD]; };
  const refused = await act("install", { ...approval, installationSignature: SIGNATURE });
  assert.deepEqual([refused?.code, refused?.detail], ["unregistered_state_writer", SENTENCE]);
  assert.equal(first.view().installationApproved, true);

  // Still there, but the approved installation is how this recovers.
  await first.preflight();
  service.applyRefusal = undefined;
  service.registration = "dispatched";
  assert.equal(await act("install", approval), undefined);
});

test("the text always fits the setup page and never repeats an unusable name", () => {
  const named = (...names: unknown[]) => stateWriterMessage({ containers: names.map((name) => ({ name })) });
  assert.match(named("a", "b"), /storage: a and b\. /);
  assert.match(named("a", "b", "c"), /storage: a, b and c\. /);
  const long = named(...Array.from({ length: 40 }, () => "x".repeat(200)));
  assert.match(long, / and 37 more\. /);
  for (const text of [long, named(), stateWriterMessage(), stateWriterMessage({ containers: null }), named("bad\nname", 7, null)]) {
    assert(!text.includes("\n") && !text.includes("bad"));
    const error = Object.assign(new Error(text), { status: 409, code: "unregistered_state_writer" });
    assert.equal(stoppedFailureFromError(error).detail, text);
  }
});
