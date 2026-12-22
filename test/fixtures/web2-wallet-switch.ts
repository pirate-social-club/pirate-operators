import { createWizardServer } from "../../apps/community-wizard/server/http.ts";
import { createWeb2DnsSetup } from "../../apps/community-wizard/server/web2-dns-setup.ts";
import type { Web2Setup, Web2SetupInputs } from "../../apps/community-wizard/server/web2-setup.ts";
import { a } from "./web2-directory.ts";
import { hostedOriginFixture, roles } from "./web2-hosted-origin.ts";

export const firstWallet = roles.controller;
export const secondWallet = a("6");
export const hostname = "community.example";
export const signingOrigin = "https://signing.fixture.example";

/** The real setup, journal and HTTP server with one verified web domain. DNS
 * answers, the registrar and the provider keys are the only stand-ins. */
export async function walletSwitchFixture(t: { after(cleanup: () => Promise<void>): void }) {
  const f = await hostedOriginFixture(t);
  let txt = "";
  const dns = await createWeb2DnsSetup({
    directory: f.directory,
    resolver: { resolveTxt: async () => [[txt]], resolve4: async () => [], resolve6: async () => [] },
  });
  const open = (extra: Partial<Web2SetupInputs> = {}) =>
    f.open({
      hostedOrigin: undefined,
      dns,
      signingOrigin,
      checkSigningOrigin: async () => {},
      mediaStorage: {
        status: async () => ({
          generation: 1,
          savedAt: 1,
          check: { pinCount: 0, responseSha256: "a".repeat(64), checkedAt: 1 },
          observation: { outcome: "ok", checkedAt: 1 },
        }),
      } as unknown as Web2SetupInputs["mediaStorage"],
      ...extra,
    });
  const first = await open();
  const send = (setup: Web2Setup, action: string, body: object = {}) =>
    setup.send(action, { revision: setup.snapshot().revision, ...body });
  await send(first, "identity-save", { name: "Harbor lights" });
  await send(first, "dns-select", { name: "Harbor lights", hostname });
  txt = dns.snapshot().challenge!.value;
  await send(first, "dns-check");
  const prepare = (setup: Web2Setup, controller: string) =>
    send(setup, "prepare", { controller, publisher: roles.publisher, noticeAccepted: true });
  async function serve(setup: Web2Setup, dist = "/not-served") {
    const server = createWizardServer(undefined, dist, { infisical: false, cloudflare: false }, {
      web2: setup,
      authorizeWeb2: async () => {},
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    t.after(async () => server[Symbol.asyncDispose]());
    const address = server.address();
    if (!address || typeof address === "string") throw Error("No loopback listener");
    return "http://127.0.0.1:" + address.port;
  }
  return { ...f, open, send, prepare, serve };
}
