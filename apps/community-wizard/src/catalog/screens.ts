// Frame names on the approved Community setup board in Paper (PaK, a1A1Q).
const domains = [
  "domains",
  "handshake-home",
  "verify-home",
  "connect-home",
  "confirm-home",
  "add-domain",
  "connect-domain",
  "eth-add",
  "eth-connect",
  "eth-confirming",
  "domains-added",
  "handshake-records",
  "add-domain-invalid",
  "connect-domain-not-found",
  "connect-domain-mismatch",
  "connect-domain-check-failed",
  "connect-domain-value-changed",
  "connect-domain-points-elsewhere",
  "handshake-record-mismatch",
  "eth-not-registered",
  "eth-not-found",
  "eth-points-elsewhere",
] as const;

export type DomainScreen = (typeof domains)[number];

export function isDomain(screen: Screen): screen is DomainScreen {
  return domains.some((name) => name === screen);
}

export type Screen =
  | DomainScreen
  | "code"
  | "name"
  | "usernames"
  | "verify-usernames"
  | "username-pricing"
  | "storage"
  | "speech"
  | "telegram"
  | "connect-wallet"
  | "register"
  | "install-preparing"
  | "install-approve"
  | "installing"
  | "registering"
  | "publish-approve"
  | "activate-approve"
  | "activating"
  | "live"
  | "edit-first-year-prices"
  | "review-paid-usernames"
  | "usernames-awaiting-approval"
  | "usernames-need-handshake"
  | "edit-renewal"
  | "reserve-usernames"
  | "moss-window"
  | "review-telegram-skipped"
  | "settings"
  | "settings-telegram-skipped"
  | "connect-telegram"
  | "telegram-bot"
  | "telegram-not-confirmed"
  | "telegram-reply-lost"
  | "telegram-refused"
  | "telegram-disconnect-error"
  | "telegram-cleanup-pending"
  | "name-empty"
  | "usernames-proof-mismatch"
  | "invalid-length-price"
  | "key-rejected"
  | "storage-not-checked"
  | "storage-saved-not-checked"
  | "speech-key-rejected"
  | "speech-key-missing-permissions"
  | "speech-key-no-credits"
  | "speech-not-checked"
  | "speech-save-unconfirmed"
  | "speech-key-revoked"
  | "speech-saved-not-checked"
  | "telegram-token-rejected"
  | "telegram-not-reached"
  | "telegram-save-unconfirmed"
  | "approval-not-finished"
  | "popup-blocked"
  | "wrong-wallet"
  | "publish-approval-expired"
  | "stopped"
  | "code-wrong"
  | "code-locked"
  | "code-expired"
  | "connection-lost"
  | "session-ended"
  | "resuming"
  | "cant-continue"
  | "transaction-failed";
