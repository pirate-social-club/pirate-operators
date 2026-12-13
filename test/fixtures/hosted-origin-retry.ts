import { readFileSync } from "node:fs";
import { deserialize } from "node:v8";
import { signRecord } from "../../deploy/linux/installed-records.ts";
import {
  createHostedOriginIssuer,
  verifyOriginRestore,
} from "../../services/hosted-origin-issuer.ts";
import { fixtureCheckpoints } from "./origin-checkpoints.ts";

// New process. Only the ephemeral installation fixture key arrives over stdin.
// Recovery must read the original receipt without calling an issuer signer.
const { scope, directory, custody, now, binding, proof, key } = deserialize(
  readFileSync(0),
);
const issuer = createHostedOriginIssuer({
  scope,
  // The parent is paused for this offline restart simulation.
  ledger: await verifyOriginRestore(
    directory,
    scope,
    fixtureCheckpoints(custody),
    () => true,
  ),
  clock: () => now,
  prove: async (challenge) =>
    signRecord(challenge, scope.installation.trust, key),
  sign() {
    throw Error("unexpected reissue");
  },
});
const receipt = await issuer.allocate(
  binding,
  proof,
  new AbortController().signal,
);
process.stdout.write(JSON.stringify(receipt));
