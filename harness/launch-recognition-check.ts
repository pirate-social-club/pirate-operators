// Separate check of the saved recognition record for launch step 26.5. It reads
// two private files, needs no key or network, and writes nothing.
import { canonicalDigest, readPrivateJSON, type SignedRecord, type TrustAnchor } from "../deploy/linux/installed-records.ts";
import { bytes32, exact, hashJson, insist, object } from "../packages/community/common.ts";
import { trustedRecognitionConfiguration, type SharedRecognitionConfiguration } from "../services/shared-recognition-configuration.ts";
import { options, report } from "./launch-cli.ts";

await report(async () => {
  const args = options(process.argv.slice(2), ["record", "trust", "trust-digest", "record-digest", "body-digest"]);
  const trustDigest = bytes32(args["trust-digest"]), recordDigest = bytes32(args["record-digest"]);
  const bodyDigest = args["body-digest"];
  insist(/^[0-9a-f]{64}$/.test(bodyDigest), "recognition_check_body_digest_invalid");

  // A signature proves only that a record fits a trust record, so first
  // establish that this is the reviewed one.
  const trust = object(await readPrivateJSON<unknown>(args.trust));
  exact(trust, ["keyId", "spki"]);
  insist(hashJson(trust) === trustDigest, "recognition_check_trust_mismatch", 409);

  // The same read limit as the signing command.
  const record = await readPrivateJSON<SignedRecord<SharedRecognitionConfiguration>>(args.record, 2 * 1024 * 1024);
  insist(hashJson(record) === recordDigest, "recognition_check_record_mismatch", 409);
  const body = trustedRecognitionConfiguration(record, trust as unknown as TrustAnchor);
  insist(canonicalDigest(body) === bodyDigest, "recognition_check_body_mismatch", 409);
  return { ok: true, check: "recognition-record", trustDigest, recordDigest, bodyDigest };
});
