/** Child process for wizard-pairing-renewal.test.ts. It runs the real
 * runWeb2Service with the file descriptors its parent gave it. Release
 * verification, the runtime binder and the backend are local stand-ins, as in
 * web2-service-home-indication.test.ts, because none of them decides renewal.
 * The parent moves the wall clock and holds the lease check over IPC. */
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { signRecord } from "../../deploy/linux/installed-records.ts";

const [root, frontPort, innerPort, intervalMs] = process.argv.slice(2) as [string, string, string, string];
const HOME = "/fixture-renewal-home";
const INSTALLATION = "pairing-renewal";

const realNow = Date.now;
let offset = 0;
Date.now = () => realNow() + offset;
let holdLease = false, letThrough = 0;
let release = () => {};
process.on("message", (message: { advance?: number; holdLease?: boolean; letThrough?: number; release?: boolean }) => {
  offset += message.advance ?? 0;
  holdLease = message.holdLease ?? holdLease;
  letThrough = message.letThrough ?? letThrough;
  if (message.release) release();
  process.send!({ applied: true });
});
// Only the service itself may keep this process alive.
process.channel?.unref();

const keys = generateKeyPairSync("ed25519");
const trust = { keyId: INSTALLATION, spki: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64") };
const privateKey = new Uint8Array(keys.privateKey.export({ format: "der", type: "pkcs8" }));
const signedRelease = signRecord({}, trust, privateKey);
const bindingPolicy = signRecord({ target: { environment: { HOME } } }, trust, privateKey);
const wizardDirectory = join(root, "wizard");
const pairingNonceDirectory = join(root, "pairing");
for (const path of [wizardDirectory, pairingNonceDirectory, join(root, "service-secrets")])
  await mkdir(path, { mode: 0o700 });
await writeFile(join(root, "service-secrets", "backend.json"), JSON.stringify({ bindingPolicy }), { mode: 0o600 });

Object.assign(globalThis, {
  __piratePairingRenewal: {
    binding: {
      bootstrap: signedRelease, trust, policy: bindingPolicy,
      lease: {
        installationId: INSTALLATION,
        assertHeld: async () => {
          if (!holdLease || letThrough-- > 0) return;
          process.send!({ leaseWaiting: true });
          await new Promise<void>((resolve) => { release = resolve; });
        },
      },
    },
    closeControl: async () => {},
    async createWizard() {
      const server = createServer((_req, res) => res.end("{}"));
      return {
        server,
        async listen(port: number) { server.listen(port, "127.0.0.1"); await once(server, "listening"); },
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
      };
    },
  },
});
const backend = join(root, "backend.mjs"), releaseShim = join(root, "release.mjs"), binderShim = join(root, "binder.mjs");
await writeFile(backend, "export const createWeb2BootstrapInputs = async () => globalThis.__piratePairingRenewal;\n");
await writeFile(releaseShim, `export const verifyWeb2BootstrapRelease = async () =>
  (${JSON.stringify({ root: join(root, "release"), execution: { nodeVersion: process.version } })});
export const installedExecutionPaths = () =>
  (${JSON.stringify({ backend, node: await realpath(process.execPath), loader: "fixture-loader", wizardDist: root })});\n`);
await writeFile(binderShim, `export * from ${JSON.stringify(new URL("../../deploy/linux/web2-runtime-binding.ts", import.meta.url).href)};
export const createWeb2RuntimeBinder = async () => ({ retained: async () => null });\n`);
const runtimeProfileFile = join(root, "web2-runtime-profile.json");
await writeFile(runtimeProfileFile, JSON.stringify({
  schema: "pirate.linux-web2-runtime/1", installationId: INSTALLATION, backendConfigurationFile: backend,
  wizardDirectory, pairingNonceDirectory, frontPort: Number(frontPort), innerPort: Number(innerPort),
}), { mode: 0o600 });
const configurationFile = join(root, "web2-local-installation.json");
await writeFile(configurationFile, JSON.stringify({
  schema: "pirate.web2-local-installation/1", release: signedRelease, trust, runtimeProfileFile,
}), { mode: 0o600 });

const serviceUrl = new URL("../../deploy/linux/web2-service.ts", import.meta.url).href;
const shims = new Map([
  ["./installed-release.ts", pathToFileURL(releaseShim).href],
  ["./web2-runtime-binding.ts", pathToFileURL(binderShim).href],
]);
registerHooks({
  resolve(specifier, context, next) {
    const url = context.parentURL === serviceUrl ? shims.get(specifier) : undefined;
    return url ? { shortCircuit: true, url } : next(specifier, context);
  },
});
const { runWeb2Service } = (await import(serviceUrl)) as typeof import("../../deploy/linux/web2-service.ts");
process.env.HOME = HOME;
delete process.env.NODE_PATH;
delete process.env.NODE_OPTIONS;
process.execArgv = ["--import", "fixture-loader"];
await runWeb2Service(configurationFile, undefined, Number(intervalMs));
