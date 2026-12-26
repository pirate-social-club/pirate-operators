// Child process running the real launchWeb2LocalInstallation / shutdownService
// from deploy/linux/web2-service.ts with a real Chain pointed at a local mock
// JSON-RPC server. Used by test/community-coin-proofs.test.ts to prove that
// host shutdown signals coin.beginShutdown() first, ends in-flight receipt
// waits immediately, and signs nothing new during host teardown.
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Address, Hex } from "viem";
import { communityCoinSocket } from "../../deploy/linux/community-release-path.ts";
import { signRecord } from "../../deploy/linux/installed-records.ts";
import { Chain } from "../../packages/community-coin/chain.ts";
import { networks } from "../../packages/community-coin/network.ts";

interface ShutdownHostConfig {
  root: string;
  wizardDirectory: string;
  configDirectory: string;
  readbackKeyFile: string;
  communityId: Hex;
  owner: Address;
  rpcUrl: string;
  frontPort: number;
  innerPort: number;
  setupCloseDelayMs: number;
}

const raw = process.argv[2];
if (!raw) throw new Error("missing_shutdown_host_config");
const cfg = JSON.parse(raw) as ShutdownHostConfig;

const INSTALLATION = "coin-shutdown-proof";
const HOME = "/fixture-coin-shutdown-home";
const keys = generateKeyPairSync("ed25519");
const trust = {
  keyId: INSTALLATION,
  spki: keys.publicKey
    .export({ format: "der", type: "spki" })
    .toString("base64"),
};
const privateKey = new Uint8Array(
  keys.privateKey.export({ format: "der", type: "pkcs8" }),
);
const signedRelease = signRecord({}, trust, privateKey);
const bindingPolicy = signRecord(
  {
    installationId: INSTALLATION,
    target: { environment: { HOME }, stateRoot: cfg.root },
    graph: {
      readbackKeyFile: cfg.readbackKeyFile,
      stateRoots: { configuration: cfg.configDirectory },
    },
    privatePractice: { dance: {} },
  },
  trust,
  privateKey,
);

const pairingNonceDirectory = join(cfg.root, "pairing");
const secretsDir = join(cfg.root, "service-secrets");
for (const dir of [pairingNonceDirectory, secretsDir]) {
  await mkdir(dir, { mode: 0o700, recursive: true });
}
await writeFile(
  join(secretsDir, "backend.json"),
  JSON.stringify({ bindingPolicy }),
  { mode: 0o600 },
);

Object.assign(globalThis, {
  __pirateCoinShutdownHost: {
    binding: {
      bootstrap: signedRelease,
      trust,
      policy: bindingPolicy,
      lease: {
        installationId: INSTALLATION,
        assertHeld: async () => {},
      },
    },
    communityCoin: {
      communityId: cfg.communityId,
      resolveOwner: () => cfg.owner,
      createChain: () => new Chain({ ...networks.test, rpc: cfg.rpcUrl }),
    },
    closeControl: async () => {},
    async createWizard(args: { coin?: { read(): Promise<{ available: boolean }> } }) {
      if (!args.coin) throw new Error("coin_owner_port_missing");
      const view = await args.coin.read();
      if (!view.available) throw new Error("coin_degraded_unexpectedly");
      const server = createServer((_req, res) => res.end("{}"));
      return {
        server,
        async listen(port: number) {
          server.listen(port, "127.0.0.1");
          await once(server, "listening");
        },
        async close() {
          process.stderr.write(
            JSON.stringify({ event: "setup-close-start" }) + "\n",
          );
          if (cfg.setupCloseDelayMs > 0) {
            await new Promise((resolve) =>
              setTimeout(resolve, cfg.setupCloseDelayMs),
            );
          }
          await new Promise<void>((resolve) => server.close(() => resolve()));
        },
      };
    },
  },
});

const backend = join(cfg.root, "backend.mjs");
const releaseShim = join(cfg.root, "release.mjs");
const binderShim = join(cfg.root, "binder.mjs");
await writeFile(
  backend,
  "export const createWeb2BootstrapInputs = async () => globalThis.__pirateCoinShutdownHost;\n",
);
await writeFile(
  releaseShim,
  `export const verifyWeb2BootstrapRelease = async () => (${JSON.stringify({
    root: join(cfg.root, "release"),
    execution: { nodeVersion: process.version },
  })});
export const installedExecutionPaths = () => (${JSON.stringify({
    backend,
    node: await realpath(process.execPath),
    loader: "fixture-loader",
    wizardDist: cfg.root,
  })});\n`,
);
await writeFile(
  binderShim,
  `export * from ${JSON.stringify(
    new URL("../../deploy/linux/web2-runtime-binding.ts", import.meta.url).href,
  )};
export const createWeb2RuntimeBinder = async () => ({ retained: async () => null });\n`,
);

const runtimeProfileFile = join(cfg.root, "web2-runtime-profile.json");
await writeFile(
  runtimeProfileFile,
  JSON.stringify({
    schema: "pirate.linux-web2-runtime/1",
    installationId: INSTALLATION,
    backendConfigurationFile: backend,
    wizardDirectory: cfg.wizardDirectory,
    pairingNonceDirectory,
    frontPort: cfg.frontPort,
    innerPort: cfg.innerPort,
  }),
  { mode: 0o600 },
);
const configurationFile = join(cfg.root, "web2-local-installation.json");
await writeFile(
  configurationFile,
  JSON.stringify({
    schema: "pirate.web2-local-installation/1",
    release: signedRelease,
    trust,
    runtimeProfileFile,
  }),
  { mode: 0o600 },
);

const serviceUrl = new URL(
  "../../deploy/linux/web2-service.ts",
  import.meta.url,
).href;
const shims = new Map([
  ["./installed-release.ts", pathToFileURL(releaseShim).href],
  ["./web2-runtime-binding.ts", pathToFileURL(binderShim).href],
]);
registerHooks({
  resolve(specifier, context, next) {
    const url =
      context.parentURL === serviceUrl ? shims.get(specifier) : undefined;
    return url ? { shortCircuit: true, url } : next(specifier, context);
  },
});

const { launchWeb2LocalInstallation } = (await import(
  serviceUrl
)) as typeof import("../../deploy/linux/web2-service.ts");
process.env.HOME = HOME;
delete process.env.NODE_PATH;
delete process.env.NODE_OPTIONS;
process.execArgv = ["--import", "fixture-loader"];

const session = await launchWeb2LocalInstallation(
  {
    schema: "pirate.web2-local-installation/1",
    release: signedRelease as never,
    trust,
    runtimeProfileFile,
  },
  configurationFile,
);

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  await session.shutdownService();
  process.exit(0);
};
process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => void stop());

process.stdout.write(
  JSON.stringify({
    ready: true,
    pid: process.pid,
    socketPath: communityCoinSocket(cfg.readbackKeyFile),
  }) + "\n",
);
