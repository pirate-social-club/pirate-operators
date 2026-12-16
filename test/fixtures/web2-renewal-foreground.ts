// Disposable Linux fixture for the pre-binding cutover path. A private socket
// and an inspect-only program replace the daemon. No container can start.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  writeFile,
  chmod,
  stat,
  rm,
} from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import type { TestContext } from "node:test";
import {
  canonicalDigest,
  evidenceId,
} from "../../deploy/linux/installed-records.ts";
import {
  createImmutableReleaseTree,
  restoreWritable,
} from "./web2-upgrade-installation.ts";
import { web2PrivatePracticeActorModules } from "../../deploy/linux/web2-private-practice-release.ts";

export async function foregroundFixture(
  t: TestContext,
  root: string,
  installationId: string,
) {
  const identity = process.env.PAIRED_TEST_MACHINE_ID_FILE;
  assert(identity);
  const privateId = await stat(identity);
  const mounted = await stat("/etc/machine-id");
  assert.equal(privateId.dev, mounted.dev);
  assert.equal(privateId.ino, mounted.ino);
  const machineId = (await readFile(identity, "utf8")).trim();
  assert.match(machineId, /^[a-f0-9]{32}$/);
  const stage = await mkdtemp(join("/tmp", "renewal-release-"));
  t.after(async () => {
    await restoreWritable(stage);
    await rm(stage, { recursive: true, force: true });
  });
  const release = join(stage, "immutable");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const imageId = "sha256:" + "c".repeat(64);
  const inventory = await createImmutableReleaseTree(
    release,
    "a".repeat(40),
    "b".repeat(40),
    imageId,
    {},
    "renewal",
    {
      keyId: "fixture-inventory",
      spki: publicKey
        .export({ type: "spki", format: "der" })
        .toString("base64"),
    },
    privateKey.export({ type: "pkcs8", format: "der" }),
    undefined,
    Object.fromEntries(
      web2PrivatePracticeActorModules({
        study: true,
        karaoke: true,
        dance: true,
      }).map((x) => [x.output, "// offline fixture\n"]),
    ),
  );
  for (const d of ["docker-config", "resources", "commands", "runtime"])
    await mkdir(join(root, d), { mode: 0o700 });
  const socket = join(root, "docker.sock");
  const server = createServer((connection) => connection.destroy());
  server.listen(socket);
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await chmod(socket, 0o600);
  const daemonId = "renewal-fixture";
  const state = join(root, "observed.json");
  const calls = join(root, "commands.log");
  const docker = join(root, "inspect-only");
  const program = `#!${process.execPath}
const fs=require("node:fs"),os=require("node:os");
const args=process.argv.slice(2);
if (args[0]!=="--host" || args[1]!=="unix://"+${JSON.stringify(socket)} || args[2]!=="--config")process.exit(2);
const cmd=args.slice(4);
fs.appendFileSync(${JSON.stringify(calls)},cmd.slice(0,2).join(" ")+"\\n");
const rows=JSON.parse(fs.readFileSync(${JSON.stringify(state)},"utf8"));
if(cmd[0]==="info")console.log(JSON.stringify({ID:"renewal-fixture",Name:os.hostname(),Driver:"overlay2"}));
else if(cmd[0]==="container" && cmd[1]==="ls")for(const r of rows)console.log(r.Id);
else if(cmd[0]==="inspect")for(const r of rows)console.log(JSON.stringify(r));
else process.exit(3);
`;
  await writeFile(docker, program, { mode: 0o700 });
  const resourceDirectory = join(root, "resources");
  const containers = await Promise.all(
    ["app", "jobs"].map(async (key, i) => {
      const name = "renewal-" + key;
      const id = (i ? "b" : "a").repeat(64);
      const config = {
        Image: imageId,
        Labels: {
          "io.pirate.installation": installationId,
          "io.pirate.resource": key,
        },
      };
      await writeFile(
        join(resourceDirectory, evidenceId(key) + ".json"),
        JSON.stringify({ id, key }),
        { mode: 0o600 },
      );
      return {
        key,
        name,
        imageId,
        configurationDigest: canonicalDigest(config),
        mounts: [],
      };
    }),
  );
  const target = {
    installationId,
    daemonId,
    docker,
    dockerSha256: createHash("sha256").update(program).digest("hex"),
    socket,
    dockerConfig: join(root, "docker-config"),
    stateRoot: root,
    resourceDirectory,
    outputDirectory: join(root, "commands"),
    cwd: root,
    environment: { HOME: process.env.HOME },
    hostWriters: [],
    allowedReadOnlyRoots: [],
    allowedWritableRoots: [root],
    containers,
  };
  const runtime = join(root, "runtime");
  return {
    bootstrap: inventory.body,
    target,
    hostFingerprint: canonicalDigest({
      machineId,
      daemonId,
      installationId,
      stateRoot: root,
    }),
    graph: {
      schemaPath: join(release, "workerd.capnp"),
      socket: join(runtime, "control.sock"),
      queueConfiguration: { scope: "3".repeat(64) },
      maintenanceConfiguration: { scope: "3".repeat(64) },
      allowedOrigins: [],
      listenAddress: "127.0.0.1:8443",
      tls: { keyFile: join(root, "key"), certificateFile: join(root, "ca") },
      migrationPlanFile: join(release, "migration-plan.json"),
      probePlanFile: join(root, "probe-plan.json"),
      readbackKeyFile: join(root, "readback-key.json"),
      requiredRoles: ["application"],
      stateRoots: {
        configuration: join(root, "plan"),
        database: runtime,
        objects: runtime,
        jobs: runtime,
        scheduler: runtime,
        readiness: runtime,
      },
    },
    async observe(rows: { actual: { Id: string; State: unknown } }[]) {
      await writeFile(
        state,
        JSON.stringify(
          rows.map(({ actual }, i) => ({
            ...actual,
            Name: "/" + containers[i].name,
            Image: imageId,
            Mounts: [],
            Config: {
              Image: imageId,
              Labels: {
                "io.pirate.installation": installationId,
                "io.pirate.resource": containers[i].key,
              },
            },
            HostConfig: {
              Privileged: false,
              ReadonlyRootfs: true,
              PidMode: "",
              RestartPolicy: { Name: "no" },
              CapDrop: ["ALL"],
            },
          })),
        ),
        { mode: 0o600 },
      );
    },
    async verify() {
      const lines = (await readFile(calls, "utf8")).trim().split("\n");
      assert(lines.length > 0);
      assert.deepEqual([...new Set(lines)].sort(), [
        "container ls",
        "info --format",
        "inspect --type",
      ]);
      return lines.length;
    },
  };
}
