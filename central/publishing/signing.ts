import { canonical, insist } from "../../packages/community/common.ts";
import worker, { operatorSigningClosure, operatorSigningClosureSha256, type OperatorSigningClosure }
  from "../../services/managed-publishing-worker.ts";

// Mount independently. Only the public closure and static assets cross this boundary.
export function createSigningPage(profile: OperatorSigningClosure, expectedDigest: string,
  assets: Fetcher, publishingOrigin: string) {
  const closure = operatorSigningClosure(profile);
  insist(closure.origin !== new URL(publishingOrigin).origin && operatorSigningClosureSha256(closure) === expectedDigest,
    "operator_signing_closure_mismatch", 503);
  const json = canonical(closure);
  return (request: Request) => worker.fetch(request as Parameters<typeof worker.fetch>[0], {
    MANAGED_PUBLISHING_PROFILE: "operator-signing-only", ASSETS: assets, OPERATOR_SIGNING_PROFILE_JSON: json,
  });
}
