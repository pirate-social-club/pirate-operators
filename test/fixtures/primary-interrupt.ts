// The parent stops this disposable Wizard without running its shutdown hooks.
// Only the disk, not a drained task or a browser retry, can recover the request.
import assert from "node:assert/strict";
import { once } from "node:events";
import { registerHooks } from "node:module";

const [input] = await once(process, "message");
process.channel!.ref();
registerHooks({ resolve(name, context, resolve) {
  if (name.endsWith("/primary-registrar.ts")) return { shortCircuit: true,
    url: "data:text/javascript," + encodeURIComponent("export const primaryRegistrarKeys = " + JSON.stringify(input.trust)) };
  return resolve(name, context);
} });
const { createWeb2Setup } = await import("../../apps/community-wizard/server/web2-setup.ts");
let submitted = false;
const wizard = await createWeb2Setup(input.directory, {
  ...input.settings, clock: () => input.now, settlementReadMs: 1000,
  async pinConfiguration() { assert.fail("unexpected pin"); },
  async transport(url, init) {
    const path = new URL(String(url)).pathname;
    if (path === "/status" && (!submitted || input.mode === "sent"))
      return Response.json(input.status);
    process.send!({ path, bytes: init?.body });
    return new Promise<Response>(() => {});
  },
});
await wizard.refreshRegistrationService();
const view = wizard.snapshot();
const challenge = view.primaryRecheck?.challenge;
assert(challenge);
process.send!({ prompt: challenge.message });
submitted = true;
await wizard.send("primary-recheck", { revision: view.revision,
  nonce: challenge.message.nonce, controllerSignature: "0x1234" });
