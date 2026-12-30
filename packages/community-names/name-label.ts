// Shared display/address/visual-length parser for member names and TLDs.
// Never use byte length as the length of a name: one emoji (`xn--qg8h`) is 8 ASCII bytes
// yet visually 1 character. A name is accepted only when browser URL parsing (WHATWG/UTS46)
// and ENS normalization (`viem/ens`) agree, and every non-[a-z0-9-] grapheme is an emoji.
// For TLDs, any valid `xn--` punycode label is accepted because the community proves ownership on Handshake.
import { domainToUnicode } from "node:url";
import { normalize as ensNormalize } from "viem/ens";

export interface ParsedNameLabel {
  /** Canonical DNS ASCII form (lowercase `[a-z0-9-]` or `xn--...`, 1..63 bytes). */
  readonly ascii: string;
  /** Canonical display form shown to people (Unicode emoji or ASCII). */
  readonly display: string;
  /** Number of visual characters (grapheme clusters) seen by people — NEVER byte length. */
  readonly visualLength: number;
  /** True when the label contains emoji and uses `xn--` punycode on the wire. */
  readonly isEmoji: boolean;
}

const ASCII_LABEL_RE = /^[a-z0-9-]{1,63}$/;
const ASCII_CHAR_RE = /^[a-z0-9-]$/;
// Matches single-grapheme emoji accepted by both browser URL parsing and ENS normalize
// (excludes ZWJ sequences like family/pirate-flag which browsers refuse, and excludes
// non-Latin letters like Cyrillic/Arabic which are not emoji).
const ALLOWED_EMOJI_GRAPHEME_RE =
  /^(?:\p{Extended_Pictographic}(?:\p{Emoji_Modifier})?|\p{Regional_Indicator}{2}|[0-9]\u20e3)$/u;

const graphemeSegmenter = new Intl.Segmenter("en", { granularity: "grapheme" });

const isEmojiModifier = (cp: number | undefined): boolean =>
  cp !== undefined && cp >= 0x1f3fb && cp <= 0x1f3ff;
const isRegionalIndicator = (cp: number): boolean => cp >= 0x1f1e6 && cp <= 0x1f1ff;

/** Restore emoji colour presentation (U+FE0F) stripped by DNS/UTS46 punycode encoding,
 * without a lookup table: put U+FE0F after every code point > 0x7f that is not a flag
 * letter, not a skin tone modifier, not U+FE0F itself, and not followed by a skin tone
 * modifier; put U+FE0F before U+20E3 instead of after it. */
export function restoreEmojiColour(input: string): string {
  const cps = Array.from(input, (ch) => ch.codePointAt(0)!).filter((cp) => cp !== 0xfe0f);
  let out = "";
  for (let i = 0; i < cps.length; i += 1) {
    const c = cps[i]!;
    if (c === 0x20e3) {
      out += "\ufe0f\u20e3";
    } else {
      out += String.fromCodePoint(c);
      if (c > 0x7f && !isRegionalIndicator(c) && !isEmojiModifier(c) && !isEmojiModifier(cps[i + 1])) {
        out += "\ufe0f";
      }
    }
  }
  return out;
}

function isValidDnsWireLabel(ascii: string, allowPunycode: boolean): boolean {
  if (!ASCII_LABEL_RE.test(ascii)) return false;
  if (ascii.startsWith("-") || ascii.endsWith("-")) return false;
  if (ascii.slice(2, 4) === "--") {
    return allowPunycode && ascii.startsWith("xn--") && ascii.length > 4;
  }
  return true;
}

/** Turn user input (ASCII, Unicode emoji, or `xn--` punycode) into canonical
 * `{ ascii, display, visualLength, isEmoji }`, or return `null` if invalid. */
export function parseNameLabel(rawInput: string): ParsedNameLabel | null {
  if (typeof rawInput !== "string" || rawInput.length === 0) return null;
  if (/[\s./\\@:?#%\x00-\x1f\x7f]/.test(rawInput)) return null;

  // 1. Browser WHATWG URL / IDNA parser.
  let host: string;
  try {
    const parsed = new URL(`https://${rawInput}.harbor`);
    if (parsed.pathname !== "/" || parsed.search || parsed.hash) return null;
    host = parsed.hostname;
  } catch {
    return null;
  }
  if (!host.endsWith(".harbor")) return null;
  const ascii = host.slice(0, -".harbor".length);
  if (!isValidDnsWireLabel(ascii, true)) return null;

  // Fast path: pure ASCII label (no punycode).
  if (!ascii.startsWith("xn--")) {
    let ensOut: string;
    try {
      ensOut = ensNormalize(rawInput);
    } catch {
      return null;
    }
    if (ensOut !== ascii) return null;
    return { ascii, display: ascii, visualLength: ascii.length, isEmoji: false };
  }

  // 2. Decode browser punycode back to Unicode and verify ENS normalization agrees.
  const unicodeHost = domainToUnicode(host);
  if (!unicodeHost.endsWith(".harbor")) return null;
  const browserDisplay = unicodeHost.slice(0, -".harbor".length);
  if (!browserDisplay || browserDisplay === ascii) return null;

  // Enforce UTS 46 decoded hyphen rules matching NameLabel.sol: no leading/trailing
  // hyphen and no `--` at code-point positions 3 and 4 of the decoded name.
  const decodedCps = Array.from(browserDisplay, (ch) => ch.codePointAt(0)!);
  if (
    decodedCps.length === 0 ||
    decodedCps[0] === 45 ||
    decodedCps[decodedCps.length - 1] === 45 ||
    (decodedCps.length > 3 && decodedCps[2] === 45 && decodedCps[3] === 45)
  ) {
    return null;
  }

  let ensFromDisplay: string;
  try {
    ensFromDisplay = ensNormalize(browserDisplay);
  } catch {
    return null;
  }
  if (ensFromDisplay !== browserDisplay) return null;

  // When the user typed Unicode directly (not raw `xn--...`), ENS normalize of raw input must also agree.
  if (!rawInput.toLowerCase().startsWith("xn--")) {
    let ensFromRaw: string;
    try {
      ensFromRaw = ensNormalize(rawInput);
    } catch {
      return null;
    }
    if (ensFromRaw !== browserDisplay) return null;
  }

  // 3. Every grapheme outside `[a-z0-9-]` MUST be an allowed emoji (rejects Cyrillic, Arabic, etc.).
  const graphemes = Array.from(graphemeSegmenter.segment(browserDisplay), (s) => s.segment);
  if (graphemes.length === 0) return null;
  let hasEmoji = false;
  for (const g of graphemes) {
    if (ASCII_CHAR_RE.test(g)) continue;
    if (ALLOWED_EMOJI_GRAPHEME_RE.test(g)) {
      hasEmoji = true;
      continue;
    }
    return null;
  }
  if (!hasEmoji) return null;

  // 4. Restore emoji colour presentation (U+FE0F) and re-verify browser URL round-trip matches wire ASCII.
  const display = restoreEmojiColour(browserDisplay);
  let roundTripHost: string;
  try {
    roundTripHost = new URL(`https://${display}.harbor`).hostname;
  } catch {
    return null;
  }
  if (roundTripHost !== host) return null;

  return {
    ascii,
    display,
    visualLength: graphemes.length,
    isEmoji: true,
  };
}

/** Compute the visual character length of a label (never raw ASCII byte length). */
export function visualLabelLength(label: string): number {
  const parsed = parseNameLabel(label);
  if (!parsed) throw new Error(`invalid_label: ${label}`);
  return parsed.visualLength;
}

/** Format a TLD label for human display using the same picture rule as `formatShownName`. */
export function formatShownTld(tld: string): string {
  return parseNameLabel(tld)?.display ?? tld;
}

/** Format `<label>.<tld>` as people read it, matching the contract's picture rule:
 * `parseNameLabel(part)?.display ?? part` for both the label and the TLD, so plain
 * and emoji parts show their colour display form while other `xn--` TLDs stay as is. */
export function formatShownName(label: string, tld: string): string {
  const shownLabel = parseNameLabel(label)?.display ?? label;
  const shownTld = formatShownTld(tld);
  return `${shownLabel}.${shownTld}`;
}

/** Parse and validate a Handshake TLD label. Any valid `xn--` punycode TLD is accepted
 * because the community proves ownership on Handshake. */
export function parseTldLabel(rawInput: string): string | null {
  if (typeof rawInput !== "string") return null;
  const trimmed = rawInput.trim().toLowerCase().replace(/\.$/, "");
  if (!trimmed || /[\s./\\@:?#%\x00-\x1f\x7f]/.test(trimmed)) return null;
  let host: string;
  try {
    const parsed = new URL(`https://a.${trimmed}`);
    if (parsed.pathname !== "/" || parsed.search || parsed.hash) return null;
    host = parsed.hostname;
  } catch {
    return null;
  }
  if (!host.startsWith("a.")) return null;
  const ascii = host.slice(2);
  if (!isValidDnsWireLabel(ascii, true)) return null;
  if (ascii.startsWith("xn--")) {
    const decoded = domainToUnicode(`a.${ascii}`);
    if (!decoded.startsWith("a.") || decoded === `a.${ascii}`) return null;
  }
  return ascii;
}
