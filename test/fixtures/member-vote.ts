// Run only inside the phone namespace. Keep the installation alive until
// both browser visits have finished and Setup has rechecked its originals.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { firstInstall } from "./web2-first-install.ts";

for (const feature of ["live", "all"])
test(`the approved installation keeps one upvote with ${feature}`, { timeout: 335000 }, async t => {
  const interfaces = (await readFile("/proc/net/dev", "utf8")).trim().split("\n").slice(2);
  assert.deepEqual(interfaces.map(line => line.split(":")[0].trim()), ["lo"]);
  await firstInstall(t, "member-approved", feature, async (provision, issuer, choices, identities) => {
    const { installedVote } = await import("./member-vote-journey.ts");
    t.diagnostic(JSON.stringify(await installedVote(t, provision, issuer, choices, identities)));
  });
});
