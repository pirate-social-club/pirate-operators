import assert from "node:assert/strict";
import { canonical } from "../../packages/community/common.ts";
import { parseEnsIpnsAssignment, type EnsIpnsAssignment } from "../../packages/community/ens-ipns.ts";
import { verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import type { createManagedKeyClient } from "./managed-key-channel.ts";

type KeyClient = Awaited<ReturnType<typeof createManagedKeyClient>>;
export interface Web2EnsAssignmentInput {
  installationId: string;
  generation: number;
  origin: string;
  ipnsName: string;
  issuedAt: number;
}
export function web2EnsAssignmentBody(input: Web2EnsAssignmentInput): EnsIpnsAssignment {
  return parseEnsIpnsAssignment({
    schema: "pirate.web2-ens-ipns-assignment/1",
    installationId: input.installationId,
    generation: input.generation,
    origin: input.origin,
    ipnsName: input.ipnsName,
    issuedAt: input.issuedAt,
  });
}
export async function issueWeb2EnsAssignment(input: Web2EnsAssignmentInput & {
  channel: Pick<KeyClient, "signWeb2Record">;
  trust: TrustAnchor;
}): Promise<SignedRecord<EnsIpnsAssignment>> {
  const body = web2EnsAssignmentBody(input);
  const signed = await input.channel.signWeb2Record({
    purpose: "ens-ipns-assignment",
    body,
    generation: body.generation,
  }) as SignedRecord<EnsIpnsAssignment>;
  assert.deepEqual(
    Object.keys(signed as unknown as Record<string, unknown>).sort(),
    ["body", "keyId", "schema", "signature"],
    "ens_assignment_signed_shape_changed",
  );
  assert.equal(canonical(verifyRecord(signed, input.trust)), canonical(body), "ens_assignment_signer_changed_body");
  return signed;
}
