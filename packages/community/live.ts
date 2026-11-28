/** Community live broadcast setup contract. Times are integer Unix milliseconds. */
export const LIVE_VERSION = "pirate.community-live/1" as const;
export type LiveFundingPhase = "waiting" | "confirming" | "preparing" | "ready";
export interface LiveSetupView {
  readonly schema: typeof LIVE_VERSION;
  readonly id: string;
  readonly communityId: string;
  readonly accountId: string;
  readonly title: string;
  readonly phase: LiveFundingPhase;
  readonly confirmations: number;
  readonly requiredConfirmations: number;
  readonly amountDisplay: string;
  readonly network: "Gnosis";
  readonly paymentAddress: string;
  readonly fundedUntilMs?: number;
  readonly replayHours: 72;
  readonly fundingMode: "local-fixture";
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}
export interface LiveSetupCreateRequest {
  readonly requestId: string;
  readonly title: string;
}
export interface LiveSetupCreateResponse {
  readonly setup: LiveSetupView;
}
export interface LiveSetupReadResponse {
  readonly setup: LiveSetupView;
}
