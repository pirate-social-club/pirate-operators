/** The address comes from the settled site configuration and the packed
 * page respectively. Neither party takes it from the other one's message. */
export const addressPath = "/.well-known/pirate-address.json";
export const addressSchema = "pirate.address/1";

export function addressBytes(communityId: string, revision: number, origin: string, nonce: string) {
  const url = new URL(origin);
  if (!/^0x[0-9a-f]{64}$/.test(communityId) || !Number.isSafeInteger(revision) || revision < 1 ||
      url.origin !== origin || url.protocol !== "https:" || !/^\d+(?:\.\d+){3}$/.test(url.hostname) ||
      !/^[0-9a-f]{64}$/.test(nonce)) throw new Error("invalid_address_question");
  return new TextEncoder().encode([addressSchema, communityId, revision, origin, nonce].join("\n"));
}

export function addressBinary(value: unknown, length: 32 | 64) {
  if (typeof value !== "string" || value.length !== (length === 32 ? 43 : 86) ||
      !/^[a-zA-Z0-9_-]+$/.test(value)) throw new Error("invalid_address_encoding");
  const raw = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  if (btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") !== value)
    throw new Error("invalid_address_padding");
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}

export async function checkAddressAnswer(
  value: unknown, expected: { communityId: string; origin: string; nonce: string; minimum: number },
  verify: (signature: Uint8Array<ArrayBuffer>, message: Uint8Array<ArrayBuffer>) => Promise<boolean>,
) {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 6)
    throw new Error("invalid_address_answer");
  const { schema, communityId, origin, nonce, revision, signature } = value as Record<string, unknown>;
  if (schema !== addressSchema || communityId !== expected.communityId || origin !== expected.origin ||
      nonce !== expected.nonce || typeof revision !== "number" || revision < expected.minimum ||
      !await verify(addressBinary(signature, 64), addressBytes(communityId, revision, origin, nonce)))
    throw new Error("address_not_confirmed");
  return revision;
}
