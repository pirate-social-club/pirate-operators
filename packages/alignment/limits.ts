// Complete persisted fields stay well below D1's 2,000,000-byte row limit.
// https://developers.cloudflare.com/d1/platform/limits/
// The provider answers with about 67 bytes for each character of the lyrics, so
// this is enough for about 15,000. Storing an answer as JSON adds about a fifth;
// one that needs more than the receipt's share of the row cannot be stored.
export const ALIGNMENT_RESPONSE_BYTES = 1024 * 1024;
export const ALIGNMENT_REQUEST_BYTES = 64 * 1024;
export const ALIGNMENT_RESULT_BYTES = 256 * 1024;
export const ALIGNMENT_ROW_BYTES = 1800000;
export const ALIGNMENT_RECEIPT_BYTES =
  ALIGNMENT_ROW_BYTES - ALIGNMENT_REQUEST_BYTES - ALIGNMENT_RESULT_BYTES - 4096;
export const utf8Bytes = (value: string) =>
  new TextEncoder().encode(value).byteLength;
