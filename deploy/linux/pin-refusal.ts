/** SHA-256 of an empty UTF-8 body. An empty error response proves nothing and
 * counts as in doubt rather than a definite refusal. */
const EMPTY_BODY_SHA256 =
  "0xe3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** Returns the HTTP status from a saved provider receipt when it proves a
 * definite 4xx refusal with a non-empty body (other than 408 Request Timeout),
 * or null otherwise. */
export function pinRefusalStatus(
  receiptJson: string | null | undefined,
): number | null {
  if (!receiptJson) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(receiptJson);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
    return null;
  const { status, bodySha256 } = parsed as Record<string, unknown>;
  if (
    typeof status !== "number" ||
    !Number.isSafeInteger(status) ||
    status < 400 ||
    status > 499 ||
    status === 408
  )
    return null;
  if (
    typeof bodySha256 !== "string" ||
    !/^0x[0-9a-f]{64}$/.test(bodySha256) ||
    bodySha256 === EMPTY_BODY_SHA256
  )
    return null;
  return status;
}
