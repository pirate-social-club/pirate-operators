import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

// With production dependencies only: the state store of the managed tools, both
// Linux runners and the HTTP server load, and the built page is served.
await import("../infra/encrypted-state.ts");
await import("@effect/platform-node/NodeFileSystem");
await import("../server/linux-runtime.ts");
await import("../server/web2-runtime.ts");
const { createWizardServer } = await import("../server/http.ts");
const server = createWizardServer(undefined, fileURLToPath(new URL("../dist", import.meta.url)), {
  infisical: false,
  cloudflare: false,
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
try {
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const get = (path: string) => fetch(origin + path, { signal: AbortSignal.timeout(5_000) });
  const state = await get("/api/linux/state");
  assert.equal(state.status, 200);
  assert.equal((await state.json()).available, false);
  const page = await get("/");
  assert.equal(page.status, 200);
  const script = /src="(\/assets\/[^"]+\.js)"/.exec(await page.text())?.[1];
  assert.ok(script, "the built page names its script");
  assert.equal((await get(script)).status, 200);
  console.log("Runtime imports, loopback server and built UI passed without provider credentials.");
} finally {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
