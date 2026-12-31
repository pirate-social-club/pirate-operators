/** Input files of the setup command, in the forms that its own tools write. No
 * value belongs to a real account. */
import { hash } from "../../deploy/linux/backend-state.ts";
import { hashJson } from "../../packages/community/common.ts";
import { emptyStartAnchor } from "../../harness/launch-journal-values.ts";
import { accessKey, catalogReads, readbackOf } from "./launch-installation.ts";
import { disposableIssuer } from "./synthetic-launch-signing.ts";

const id = "0x" + "1".repeat(64);
const journal = (service: "publishing" | "recognition", epoch: `0x${string}`) => ({ epoch, restoreAnchorSha256: emptyStartAnchor(service, epoch) });
export const projects = { projectId: "11111111-1111-4111-8111-111111111111", automationProject: "22222222-2222-4222-8222-222222222222" };
/** Text of a private file, as every test here saves it. */
export const saved = (value: unknown) => JSON.stringify(value) + "\n";

export function setupInputs(prefix: string, now: number, change: { songs?: number } = {}) {
  const reads = catalogReads(), project = reads[0]!.response.data, seconds = Math.floor(now / 1000);
  // As `launch-evidence-capture.ts catalog` saves it.
  delete project.access_key;
  project.accessKeySha256 = hashJson({ accessKey });
  reads[1]!.response.data.num = change.songs ?? 0;
  const catalog = readbackOf(reads, now), service = disposableIssuer("synthetic-service").trust, inputs = disposableIssuer("synthetic-inputs").trust;
  const at = (secretName: string) => ({ secretPath: "/services/" + prefix + "/bootstrap", secretName });
  const rolePlan = { schema: "pirate.install-role-plan/2", prefix, projectId: projects.projectId, automationProjectId: projects.automationProject,
    roles: { managedInputs: { ...at("MANAGED_INPUTS_KEY"), keyId: inputs.keyId }, serviceIssuer: { ...at("SERVICE_ISSUER_KEY"), keyId: service.keyId },
      moderationSigner: at("MODERATION_KEY"), recognitionSigner: at("RECOGNITION_KEY") } };
  return {
    policy: { noticeSha256: id }, rolePlan, serviceTrust: service, inputsTrust: inputs, catalog,
    identities: { schema: "pirate.install-role-identities/1", approval: hashJson(rolePlan), roles: { managedInputs: { trust: inputs }, serviceIssuer: { trust: service },
      moderationSigner: { address: "0x" + "6".repeat(40) }, recognitionSigner: { address: "0x" + "7".repeat(40) } } },
    services: { recognition: {}, learning: { contract: "learning" } },
    binding: { schema: "pirate.managed-recognition-binding/1", namespace: id, catalogOrigin: "https://api-v2.acrcloud.com", projectId: "1", bucketId: "2",
      identifyHost: "identify-eu-west-1.acrcloud.com", accessKeySha256: project.accessKeySha256, associationEvidenceSha256: "0x" + hash(saved(catalog)) },
    values: { publishing: journal("publishing", `0x${"1".repeat(64)}`), recognition: journal("recognition", `0x${"2".repeat(64)}`) },
    terms: { schema: "pirate.managed-launch-terms/1", limits: { songs: 2, pinAdds: 10, pinBytes: "16777216", recognitionRequests: 8, postFeeWei: "90000000000000" },
      quotas: { service: 1000, community: 500 }, requestCap: 1, validFrom: seconds - 60, expiresAt: seconds + 86400 * 7 },
    others: { otherCatalogs: [] as unknown[] },
  };
}
