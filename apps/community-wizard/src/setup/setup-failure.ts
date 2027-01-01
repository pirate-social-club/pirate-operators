// Pure failure, polling, and saved-install recovery helpers shared between the
// Wizard UI and unit tests so recovery decisions remain directly testable
// without Solid JSX compilation.

export const SAFE_ERROR_CODE = /^[a-z][a-z0-9_]{2,80}$/;
export const ACTIVATION_OBSERVE_MS = 5_000;
export const ACTIVATION_SAFE_BLOCK_BUDGET_MS = 15 * 60 * 1_000;

/** Typed marker for fetch/reader.read() transport failures thrown by web2-api.ts.
 * Preserves HTTP status when non-OK headers arrived before an interrupted body so
 * 401 still triggers session-ended before transient retry at web2-wizard.tsx:312. */
export class Web2TransportError extends Error {
  readonly web2Transport = true as const;
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "Web2TransportError";
    if (status !== undefined) this.status = status;
  }
}

export function isWeb2TransportError(error: unknown): error is Web2TransportError {
  return error instanceof Web2TransportError;
}

function httpStatus(error: unknown): unknown {
  return error && typeof error === "object" ? (error as { status?: unknown }).status : undefined;
}

export function isWeb2SessionEnded(error: unknown): boolean {
  const status = httpStatus(error);
  if (status === 401) return true;
  if (status !== 403 || !(error instanceof Error) || ("code" in error && error.code !== undefined))
    return false;
  // The pairing proxy and the Wizard's CSRF guard use these uncoded replies.
  return error.message === "operator_authorization_required" ||
    error.message === "Setup session expired. Reload the page.";
}

export function safeErrorCode(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_ERROR_CODE.test(value)
    ? value
    : undefined;
}

function safeStoppedDetail(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim()
    .replace("Give the administrator this code: ", "Check the server log for ")
    .replace("give the administrator this code: ", "check the server log for ");
  return trimmed && trimmed.length <= 320 && !/[\r\n]/.test(trimmed) ? trimmed : undefined;
}

export function isActivationPendingError(error: unknown): boolean {
  if (httpStatus(error) !== 503) return false;
  const code = (error as { code?: unknown }).code;
  return code === "web2_activation_transaction_pending" || code === "web2_activation_safe_block_pending";
}

export function isStaleSafeObserveError(error: unknown): boolean {
  if (httpStatus(error) !== 503) return false;
  const candidate = error as { code?: unknown; cause?: unknown };
  if (
    candidate.code === "web2_safe_block_stale" ||
    candidate.code === "web2_waiting_network_confirmation"
  )
    return true;
  const cause = candidate.cause;
  return Boolean(
    cause &&
      typeof cause === "object" &&
      (cause as { reason?: unknown }).reason === "safe_block_stale",
  );
}

/** A check before Connect wallet that names its own fault. It stops setup with
 * that reason. Any other failure there means the signing window is unavailable. */
export function stopsBeforeWallet(error: unknown): boolean {
  const code = safeErrorCode((error as { code?: unknown } | null)?.code);
  if (httpStatus(error) === 409)
    return code === "unregistered_state_writer" || code === "web2_sign_in_origin_unsupported" ||
      Boolean(code?.startsWith("web2_activation_"));
  return httpStatus(error) === 503 && code === "web2_state_writer_check_unavailable";
}

/** The service answered that it cannot say now. A read may simply ask again. */
export function isTemporaryReadFailure(error: unknown): boolean {
  return httpStatus(error) === 503 && !isWeb2TransportError(error);
}

/** Expected chain lag leaves the bounded observation's outage budget intact. */
export function classifyObserveFailure(input: {
  key: string;
  error: unknown;
  temporaryCount: number;
  temporaryLimit: number;
}): { tolerate: boolean; nextTemporaryCount: number } {
  const { key, error, temporaryCount, temporaryLimit } = input;
  if (isWeb2TransportError(error)) {
    const nextTemporaryCount = temporaryCount + 1;
    // Restrict transport-loss retry (including cut 503 bodies) strictly to audited
    // observation keys safe to repeat on the polling cadence.
    const transportAllowed = key === "register-host" || key === "install-observe";
    return {
      tolerate: transportAllowed && nextTemporaryCount <= temporaryLimit,
      nextTemporaryCount,
    };
  }
  if (
    (key === "activation-reconcile" && isActivationPendingError(error)) ||
    isStaleSafeObserveError(error)
  ) {
    return { tolerate: true, nextTemporaryCount: temporaryCount };
  }
  const nextTemporaryCount = temporaryCount + 1;
  return {
    tolerate: httpStatus(error) === 503 && nextTemporaryCount <= temporaryLimit,
    nextTemporaryCount,
  };
}

export interface RevertedOperationsInput {
  operations?: ReadonlyArray<{ kind: "registration" | "topup"; state: string; receipt?: unknown }>;
  controllerInitialWei?: string;
  recipients?: ReadonlyArray<{ address: string }>;
  publisherAddress?: string | null;
}

export type RevertedOperationState =
  | "none"
  | "failed-registration"
  | "failed-topup"
  | "recoverable-publisher-topup";

/** Classifies reverted enrollment operations. A failed registration is always
 * terminal. A safely reverted publisher-only top-up after settled registration
 * allows recovery via external funding and a fresh verified balance check,
 * while planned, signed, or dispatched effects stay behind reconciliation. */
export function classifyRevertedOperations(input: RevertedOperationsInput): RevertedOperationState {
  const ops = input.operations ?? [];
  const revertedNonTopup = ops.find((op) => op.kind !== "topup" && op.state === "reverted");
  if (revertedNonTopup) return "failed-registration";
  const topups = ops.filter((op) => op.kind === "topup");
  if (!topups.some((op) => op.state === "reverted")) return "none";
  const registration = ops.find((op) => op.kind === "registration");
  const settlementPending = Boolean(
    registration?.receipt &&
      typeof registration.receipt === "object" &&
      "settlementPending" in registration.receipt &&
      (registration.receipt as { settlementPending?: unknown }).settlementPending === true,
  );
  const publisherOnly =
    input.controllerInitialWei === "0" &&
    typeof input.publisherAddress === "string" &&
    input.publisherAddress.length > 0 &&
    (input.recipients === undefined ||
      input.recipients.length === 0 ||
      input.recipients.every(
        (r) => r.address.toLowerCase() === input.publisherAddress!.toLowerCase(),
      ));
  if (!publisherOnly) return "failed-topup";
  if (
    !registration ||
    registration.state !== "consumed" ||
    settlementPending ||
    topups.some((op) => op.state === "planned" || op.state === "signed" || op.state === "dispatched")
  ) {
    return "none";
  }
  return "recoverable-publisher-topup";
}

export interface StoppedFailureBase {
  kind: "stopped";
  message: string;
  code?: string;
  detail?: string;
}

const PINNED_DOMAIN_DETAIL = "Members can’t sign in at this domain. Change the domain in this server’s setup before trying again.";

/** Converts a thrown step error into a stopped-screen failure while keeping
 * only validated runner error codes and bounded correction text. */
export function stoppedFailureFromError(error: unknown, serverHostname?: string | null): StoppedFailureBase {
  const fromRunner = typeof httpStatus(error) === "number";
  const code = fromRunner
    ? safeErrorCode((error as { code?: unknown }).code)
    : undefined;
  const correction = code === "web2_sign_in_origin_unsupported" && serverHostname
    ? PINNED_DOMAIN_DETAIL
    : fromRunner && error instanceof Error ? safeStoppedDetail(error.message) : undefined;
  // The saved-install screen uses its own short message below.
  const detail = code === "web2_installation_start_timeout" ? undefined : correction;
  return {
    kind: "stopped",
    message: correction ?? "This step did not complete.",
    ...(code ? { code } : {}),
    ...(detail ? { detail } : {}),
  };
}

export interface StoppedStatusPresentation {
  title: string;
  line: string;
  code?: string;
  detail?: string;
}

/** Shown when the runner's own text is missing or too long for the page. */
const STOPPED_MESSAGES: Record<string, string> = {
  web2_installation_start_timeout: "Your community didn’t answer in time. Wait a moment, then try again.",
  insufficient_publisher_balance: "The server’s posting wallet needs test ETH before this paid step can run. Add funds to the address below, then try again.",
  insufficient_controller_balance: "Your connected wallet needs test ETH before this paid step can run. Add funds, then try again.",
  web2_balance_registration_unreconciled: "Registration isn’t confirmed on the network yet. Wait a moment, then try again.",
  web2_balance_safe_block_stale: "Waiting for network confirmation before checking the wallet balance. Try again in a moment.",
  web2_balance_reorg_detected: "The network changed while checking the wallet balance. Try again.",
  web2_balance_unreadable: "Couldn’t check the wallet balance on the network. Try again in a minute.",
};

const GENERIC_RUNNER_DETAILS = new Set([
  "This step didn't finish. Try again. If this message returns, ask the administrator.",
  "This step didn't finish. Try again. If this message returns, check the setup log on this server.",
  "This step didn't finish. Try again.",
  "This step didn't finish.",
  "This step did not complete.",
]);

const AR_BUCKET_FULL = "خطة التخزين ممتلئة. ارفع الخطة في نفس حساب Filebase.";
const AR_STORAGE_CHECK = "تعذّر التحقّق من تخزين Filebase. حاول مرة أخرى أو غيّر مفتاح التخزين.";
const AR_APPROVAL_EXPIRED = "انتهت صلاحية هذه الموافقة.";
const AR_PUBLISHING_EXPIRED = "انتهت صلاحية النشر. جدّدها قبل المحاولة مرة أخرى.";
const AR_WAITING_NETWORK = "بانتظار تأكيد الشبكة.";
const AR_CONFIRMING_APPROVAL = "لا تزال الشبكة تؤكّد الموافقة. انتظر ثم حاول مرة أخرى.";

/** Arabic words for refusals the owner can act on (keys, storage, account,
 * address, wallet approval, or time run out). Every other coded refusal uses
 * the one server sentence with its code. */
const AR_OWNER_STOPPED: Record<string, string> = {
  community_storage_access_unconfirmed: AR_STORAGE_CHECK,
  media_storage_credential_missing: AR_STORAGE_CHECK,
  pin_credentials_missing: AR_STORAGE_CHECK,
  pin_provider_unavailable: "رفض Filebase الرفع. حاول مرة أخرى أو غيّر مفتاح التخزين.",
  ipfs_unavailable: "تعذّر الوصول إلى تخزين Filebase. حاول مرة أخرى أو غيّر مفتاح التخزين.",
  pin_not_retained: "لم يحفظ التخزين الملف. حاول مرة أخرى أو غيّر مفتاح التخزين.",
  public_ipfs_unavailable: "تعذّرت قراءة الملف من التخزين. حاول مرة أخرى أو غيّر مفتاح التخزين.",
  web2_configuration_pin_uncertain: "تعذّر تأكيد الملف في التخزين. حاول مرة أخرى أو غيّر مفتاح التخزين.",
  media_storage_bucket_gone: "لم يعد يُستخدم مخزن الملفات هذا. غيّر مفتاح التخزين.",
  media_storage_generation_changed: "تغيّر مفتاح التخزين في نافذة أخرى. أدخل مفتاحاً جديداً لاستبداله.",
  web2_controller_not_selected: "أُعدّ هذا الخادم لمحفظة أخرى. اربط تلك المحفظة للمتابعة.",
  web2_controller_address_invalid: "عنوان المحفظة غير صالح. اربط المحفظة مرة أخرى.",
  web2_wallet_change_unavailable: "لم يعد بالإمكان تغيير المحفظة. تابع بالمحفظة التي ربطتها.",
  hosted_authorization_refused: "رفضت خدمة التسجيل الموافقة. وافق مرة أخرى.",
  web2_activation_approval_mismatch: "لم تطابق الموافقة السجلّ المحفوظ. توقّف وراجع سجلّ الإعداد على الخادم.",
  web2_activation_readback_pending: "حُفظت موافقتك. لم يردّ المجتمع بعد. حاول مرة أخرى.",
  web2_activation_readback_refused: "تعذّر التحقّق من المجتمع. توقّف وراجع سجلّ الإعداد على الخادم.",
  web2_private_practice_capabilities_inactive: "حُفظت موافقتك. الأنشطة غير جاهزة بعد. حاول مرة أخرى.",
  web2_original_authorization_changed: "حُفظت موافقتك بالفعل. أعد تحميل الصفحة.",
  web2_revision_changed: "تواصل الإعداد في نافذة أخرى. أعد تحميل الصفحة.",
  web2_verified_domain_selected: "تم التحقّق من نطاق في نافذة أخرى. راجعه في النطاقات.",
  web2_sign_in_origin_unsupported: "لا يمكن للأعضاء تسجيل الدخول عبر هذا النطاق. اختر نطاقاً آخر.",
  web2_community_address_invalid: "تحقّق من كتابة الاسم في النطاقات.",
  web2_name_verification_invalid: "تعذّر تأكيد تحكّم هذه المحفظة في الاسم. تحقّق من المحفظة ثم حاول مرة أخرى.",
  web2_origin_already_reserved: "هذا الاسم محجوز بالفعل. اختر اسماً آخر في النطاقات.",
  web2_approval_expired: AR_APPROVAL_EXPIRED,
  install_enrollment_authorization_expired: AR_APPROVAL_EXPIRED,
  owner_grant_outside_window: AR_PUBLISHING_EXPIRED,
  owner_authorization_outside_window: AR_PUBLISHING_EXPIRED,
  web2_safe_block_stale: AR_WAITING_NETWORK,
  web2_waiting_network_confirmation: AR_WAITING_NETWORK,
  web2_balance_safe_block_stale: AR_WAITING_NETWORK,
  web2_balance_registration_unreconciled: AR_WAITING_NETWORK,
  insufficient_publisher_balance: "تحتاج محفظة النشر على الخادم إلى رصيد تجريبي قبل هذه الخطوة. أضف رصيداً إلى العنوان أدناه ثم حاول مرة أخرى.",
  web2_activation_transaction_pending: AR_CONFIRMING_APPROVAL,
  web2_activation_safe_block_pending: AR_CONFIRMING_APPROVAL,
  web2_installation_start_timeout: "لم يردّ مجتمعك في الوقت المحدّد. انتظر لحظة ثم حاول مرة أخرى.",
  community_return_too_early: "قرأ هذا الخادم حسابات المجتمع قبل أقل من خمس دقائق. انتظر خمس دقائق ثم حاول مرة أخرى.",
  community_return_old_site_answers: "لا يزال الخادم القديم يردّ على عنوان المجتمع. لم يتغيّر شيء. لا تحاول مجدداً حتى يتم تدمير الخادم القديم.",
  community_return_keys_in_use: "لا يزال الخادم القديم يعمل ويرسل معاملات بمفاتيح المجتمع. لا تحاول قبل تدمير الخادم القديم، ثم انتظر خمس دقائق.",
  community_return_address_unread: "تعذّر البحث عن عنوان المجتمع. حاول مرة أخرى بعد دقيقة.",
  community_return_other_release: "يعمل هذا الخادم بإصدار مختلف عن الخادم المفقود. لم يتغيّر شيء. توقّف وراجع سجلّ الإعداد على الخادم.",
  web2_telegram_not_connected: "لا يوجد بوت تيليجرام متّصل.",
  pilot_notice_required: "اقبل الإشعار أولاً.",
  invalid_invite: "أدخل رمز الدعوة كاملاً.",
  hosted_invitation_refused: "لم يعمل رمز الدعوة. تحقّق منه وأدخله مرة أخرى.",
  invalid_community_image: "تعذّر حفظ الصورة. اختر صورة أخرى أو أزلها وتابع.",
};

const OTHER_RELEASE_COMMITS = /^This server runs release ([a-f0-9]{40}|unknown), not the lost server[’']s ([a-f0-9]{40}|unknown)\./;
const OTHER_RELEASE_NOTE = /^This server runs release ([a-f0-9]{40}|unknown), and the copy[’']s release note is (missing|damaged)\./;

function arabicOtherRelease(raw?: string): string {
  if (raw) {
    const commits = OTHER_RELEASE_COMMITS.exec(raw);
    if (commits) {
      return `يعمل هذا الخادم بالإصدار ${commits[1]} وليس إصدار الخادم المفقود ${commits[2]}. لم يتغيّر شيء. توقّف وراجع سجلّ الإعداد على الخادم.`;
    }
    const note = OTHER_RELEASE_NOTE.exec(raw);
    if (note) {
      const state = note[2] === "missing" ? "مفقودة" : "تالفة";
      return `يعمل هذا الخادم بالإصدار ${note[1]}، وملاحظة إصدار النسخة ${state}. لم يتغيّر شيء. توقّف وراجع سجلّ الإعداد على الخادم.`;
    }
  }
  return AR_OWNER_STOPPED.community_return_other_release!;
}

export function serverStoppedMessage(code: string, arabic = false): string {
  return arabic
    ? `توقّف الإعداد. ابحث في سجلّ الخادم عن ${code}`
    : `Setup stopped. Check the server log for ${code}`;
}

/** Projects stopped-screen props into terse display strings for StatusPage.
 * Refusals the owner can act on keep their own words; every other coded
 * refusal shows the general server sentence with the code itself. */
export function stoppedStatusPresentation(input: {
  code?: string;
  detail?: string;
  lang?: string;
}): StoppedStatusPresentation {
  const code = safeErrorCode(input.code);
  const raw = safeStoppedDetail(input.detail);
  let detail: string | undefined;
  if (code) {
    if (input.lang === "ar") {
      detail =
        (code === "pin_provider_unavailable" && (raw?.includes("plan is full") || raw?.includes("bucket is full"))
          ? AR_BUCKET_FULL
          : code === "community_return_other_release"
            ? arabicOtherRelease(raw)
            : code === "web2_sign_in_origin_unsupported" && raw === PINNED_DOMAIN_DETAIL
              ? "لا يمكن للأعضاء تسجيل الدخول عبر هذا النطاق. غيّر النطاق المُعدّ لهذا الخادم."
              : raw === "Waiting for network confirmation."
                ? AR_WAITING_NETWORK
                : AR_OWNER_STOPPED[code]) ??
        serverStoppedMessage(code, true);
    } else {
      detail =
        (raw && !GENERIC_RUNNER_DETAILS.has(raw.replaceAll("’", "'")) ? raw : undefined) ??
        STOPPED_MESSAGES[code] ??
        serverStoppedMessage(code, false);
    }
  } else {
    detail = raw;
  }
  return {
    title: "Setup stopped",
    line: "Your progress is saved.",
    ...(code ? { code } : {}),
    ...(detail ? { detail } : {}),
  };
}

/** Read-only state polling runs while the server is busy (when not failed),
 * while setup is stopped on a saved-install recovery (so external completion
 * reconciles directly to the live page), or while a storage action stopped
 * with the server still busy (so polling clears viewBusy once it finishes).
 * Every other stopped screen stays quiet with zero background requests. */
export function shouldPollWeb2State(input: {
  viewBusy: boolean;
  localBusy: boolean;
  failureKind?: "stopped" | "connection-lost" | "session-ended" | "approval";
  savedInstallStopped?: boolean;
  storageBusyStopped?: boolean;
}): boolean {
  if (input.localBusy) return false;
  if (input.failureKind === "stopped")
    return Boolean(input.savedInstallStopped || (input.viewBusy && input.storageBusyStopped));
  return Boolean(input.viewBusy && !input.failureKind);
}

/** How often the page checks an approval that another tab can give, or renews an expired one. */
export const PUBLISHING_DELIVERY_POLL_MS = 15_000;
/** How often it looks for the operator's registration step (hosted Worker). */
export const OPERATOR_STEP_POLL_MS = 3_000;
/** How often it looks for local server publishing-delivery state. */
export const PUBLISHING_GAP_POLL_MS = 1_000;
/** A little more than the minute for which the server keeps its last read. */
export const POSTING_WALLET_POLL_MS = 62_000;

/** True when an approved install plan is durably saved and its apply has not
 * yet been confirmed running, so Try again can observe once and finish the
 * same approved plan without another wallet signature or transaction. */
export function isRecoverableSavedInstallView(view: {
  installationApproved?: boolean;
  installationUnconfirmed?: boolean;
  installPlan?: { planId: string; planDigest: string } | null;
  observation?: { state: string } | null;
}): boolean {
  return Boolean(
    view.installationApproved &&
      view.installationUnconfirmed &&
      view.installPlan &&
      view.observation?.state !== "running",
  );
}
