/** One page for the owner, outside the installed service: the Wizard's own
 * pairing, cookie, origin and request checks on two loopback ports. The link
 * goes to a private file only, never to output that is logged. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile, rename, unlink } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import { createWizardServer } from "../../apps/community-wizard/server/http.ts";
import { syncDirectory } from "./backend-state.ts";
import { startPairedOperator, type PairedOperatorInputs } from "./bootstrap-local-target.ts";
import { forwardingOutput, sshForwardingHint } from "./operator-forwarding.ts";
import { defaultPairedOperatorClock, type PairedOperatorClock } from "./paired-operator-session.ts";

export const OWNER_ACCESS_FILE = "owner-access.txt";

/** Complete bytes first, then the name that others read. Both the file and its
 * name are on disk when this returns, and a failure leaves no draft behind. */
export async function replacePrivateFile(directory: string, name: string, text: string) {
  const draft = join(directory, "draft-" + randomBytes(8).toString("hex"));
  try {
    const file = await open(draft, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try { await file.writeFile(text); await file.sync(); } finally { await file.close(); }
    await rename(draft, join(directory, name));
  } catch (error) {
    await unlink(draft).catch(() => {});
    throw error;
  }
  await syncDirectory(directory);
}

type Authorize = (request: IncomingMessage, action: "read" | "write") => Promise<void>;

export async function servePairedPage(input: {
  installationId: string;
  setup: NonNullable<PairedOperatorInputs["setup"]>;
  /** Private folder for the access file and the pairing record. */
  directory: string;
  frontPort: number;
  innerPort: number;
  /** The built Wizard. */
  dist: string;
  ssh?: { destination: string; port: number };
  clock?: PairedOperatorClock;
  /** Only for an upgrade with an older signing window. */
  numericOpener?: boolean;
  integrations(authorize: Authorize): NonNullable<Parameters<typeof createWizardServer>[3]>;
}) {
  const { directory, dist, frontPort } = input;
  const secret = randomBytes(32);
  let closed = false;
  const paired = await startPairedOperator({
    installationId: input.installationId, frontPort, innerPort: input.innerPort, setup: input.setup,
    pairingSecret: secret, pairingNonceDirectory: directory, clock: input.clock ?? defaultPairedOperatorClock,
    assertHeld: async () => { assert(!closed, "web2_paired_page_closed"); },
    createRuntime: async ({ authorize }: { authorize: Authorize }) => {
      const server = createWizardServer(undefined, dist, { infisical: false, cloudflare: false }, input.integrations(authorize));
      return {
        server,
        async listen(port: number) {
          await readFile(join(dist, "index.html"));
          await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(port, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); });
          });
        },
        close: () => new Promise<void>((resolve, reject) => {
          if (!server.listening) return resolve();
          server.close((error) => (error ? reject(error) : resolve()));
        }),
      };
    },
  });
  const origin = input.numericOpener ? "http://127.0.0.1:" + frontPort : paired.origin;
  async function writeAccess(code: string) {
    const hint = sshForwardingHint(frontPort, input.ssh
      ? { PIRATE_SSH_DESTINATION: input.ssh.destination, PIRATE_SSH_PORT: String(input.ssh.port) } : {});
    await replacePrivateFile(directory, OWNER_ACCESS_FILE, forwardingOutput({ ...hint, url: origin }, code));
  }
  let renewal: ReturnType<typeof setInterval> | undefined;
  const close = async () => {
    clearInterval(renewal);
    closed = true;
    await unlink(join(directory, OWNER_ACCESS_FILE)).catch(() => {}); // Its link is dead now.
    await paired.close();
  };
  try {
    await writeAccess(secret.toString("base64url"));
  } catch (error) { await close(); throw error; }
  finally { secret.fill(0); }
  /** Nobody types at this process, so an unused code is replaced when it ends. */
  const renew = async () => {
    const issued = await paired.renewExpiredPairing(() => !closed);
    if (issued) await writeAccess(issued.pairingCode);
  };
  renewal = setInterval(() => void renew().catch(() => {}), 15_000);
  renewal.unref();
  return { origin, accessFile: join(directory, OWNER_ACCESS_FILE), renew, close };
}
