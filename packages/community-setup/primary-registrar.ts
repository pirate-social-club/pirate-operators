// Release pins for the hosted registrar's dedicated Ed25519 approval key and
// one successor. Keep the old key for saved approvals. Never load from setup,
// an enrollment reply, the community issuer or the transaction signer.
export const primaryRegistrarKeys: readonly { keyId: string; spki: string }[] = Object.freeze([
  { keyId: "primary-v1-20261228-01", spki: "MCowBQYDK2VwAyEARVoE2QIjWmz0KLqUFz1Ee8+ogZBRb7IEujkf+oXd7Zg=" },
]);

/** A controller requests a fresh observation, never supplies the observed
 * address or certificate key. The site generates a random nonce per request.
 * The registrar consumes the previous sequence once per installation.
 * EIP-712 domain "Pirate Handshake Primary", version "1", chainId and
 * verifyingContract from the site's directory profile, type PrimaryRecheck.
 * The order below is the signed order. IDs, fingerprint and nonce are
 * bytes32, origin is string, previousSequence and validUntil are uint64.
 * The signature and schema are envelope fields. */
export interface PrimaryRecheckRequest {
  schema: "pirate.hns-primary-recheck/1";
  message: {
    origin: string;
    communityId: string;
    installationId: string;
    enrollmentId: string;
    hostFingerprint: string;
    previousSequence: string;
    nonce: string;
    validUntil: string;
  };
  controllerSignature: string;
}
