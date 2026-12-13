import { readFileSync } from "node:fs";
import { deserialize } from "node:v8";
import { signRecord } from "../../deploy/linux/installed-records.ts";
import { createHostedOriginIssuer } from "../../services/hosted-origin-issuer.ts";

// New process. Only the ephemeral installation fixture key arrives over stdin.
// Recovery must read the original receipt without calling an issuer signer.
const { scope, directory, now, binding, proof, key } = deserialize(
  readFileSync(0),
);
const issuer = createHostedOriginIssuer({
  scope,
  directory,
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
