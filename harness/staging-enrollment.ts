// Only for the first grant of a new staging directory on chain 6343.
// Keep the wallet and publisher unfunded by enrollment. Gas is handled separately.
export const stagingEnrollment = Object.freeze({
  registrarRevision: "1",
  inviteMaxSeconds: 7 * 86400,
  challengeSeconds: 7 * 86400,
  maxSafeBlockAgeSeconds: 600,
  maxBroadcastAttempts: 1,
  maxPriorityFeePerGas: "0",
  controllerInitialWei: "0",
  publisherInitialWei: "0",
});
