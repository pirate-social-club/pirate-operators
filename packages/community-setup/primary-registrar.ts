// Release pins for the hosted registrar's dedicated Ed25519 approval key and
// one successor. Keep the old key for saved approvals. Never load from setup,
// an enrollment reply, the community issuer or the transaction signer.
export const primaryRegistrarKeys: readonly { keyId: string; spki: string }[] = Object.freeze([]);

/** A controller requests a fresh observation, never supplies the observed
 * address or certificate key. The registrar consumes its own one-use nonce
 * and checks the installation commitment and current sequence before reading.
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
