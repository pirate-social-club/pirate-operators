/** `--import` loader for a disposable child running the real
 * `deploy/linux/web2-service.ts`.
 *
 * A packaged host runs the pinned Node, loader and backend of its signed
 * release. The fixture release holds inert stand-ins for those three files, so
 * this names the test's own instead. The signature and every installed byte are
 * still verified by the real module, and nothing else is replaced: the control
 * lease, the community sockets, the key channel, the installation and the
 * ingress are the shipped ones. */
import { realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import {
  installedExecutionPaths as realInstalledExecutionPaths,
  verifyWeb2BootstrapRelease as realVerifyWeb2BootstrapRelease,
} from "../../deploy/linux/installed-release.ts";

const PINNED_NODE_VERSION = "v24.18.1";
const SERVICE_URL = new URL(
  "../../deploy/linux/web2-service.ts",
  import.meta.url,
).href;

export async function verifyWeb2BootstrapRelease(
  ...input: Parameters<typeof realVerifyWeb2BootstrapRelease>
) {
  const release = await realVerifyWeb2BootstrapRelease(...input);
  return {
    ...release,
    execution: { ...release.execution, nodeVersion: process.version },
  };
}

export function installedExecutionPaths(
  release: Awaited<ReturnType<typeof verifyWeb2BootstrapRelease>>,
) {
  return {
    ...realInstalledExecutionPaths({
      ...release,
      execution: { ...release.execution, nodeVersion: PINNED_NODE_VERSION },
    }),
    node: realpathSync(process.execPath),
    loader: fileURLToPath(import.meta.url),
    backend:
      process.env.PIRATE_TEST_BACKEND ??
      fileURLToPath(new URL("./web2-kill-restart-backend.ts", import.meta.url)),
  };
}

// A start waits ten minutes for a chain that is too old. SIGUSR2 moves this
// process's clock on by that time. Without the signal the clock is the real one.
const realNow = Date.now;
let aheadMs = 0;
Date.now = () => realNow() + aheadMs;
process.on("SIGUSR2", () => { aheadMs += 601_000; });

registerHooks({
  resolve(specifier, context, next) {
    if (
      context.parentURL === SERVICE_URL &&
      specifier === "./installed-release.ts"
    )
      return { shortCircuit: true, url: import.meta.url };
    return next(specifier, context);
  },
});
