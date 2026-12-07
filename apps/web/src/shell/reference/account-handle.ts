const HEX_ADDRESS_RE = /^0x[0-9a-f]{6,}$/i;

/** Return a displayable handle/name, rejecting raw hex wallet/account addresses. */
export function safeAccountHandle(
  value?: string | null,
): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || HEX_ADDRESS_RE.test(trimmed)) return undefined;
  return trimmed;
}

/** Single uppercase initial derived only from a real handle/name, never from an address. */
export function handleInitial(value?: string | null): string | undefined {
  const handle = safeAccountHandle(value);
  if (!handle) return undefined;
  const cleaned = handle.replace(/^@+/, "");
  const first = [...cleaned][0];
  return first ? first.toLocaleUpperCase() : undefined;
}
