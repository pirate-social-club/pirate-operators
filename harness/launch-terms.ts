// Compare the accepted launch terms with the two files that carry them, before
// either is signed. Reads private files only. The stock signers enforce the
// product's maximums and authenticate the registration.
import { amount, bytes32, canonical, exact, hashJson, insist, integer, object } from "../packages/community/common.ts";
import { OWNER_POST_FEE_WEI } from "../packages/release/owner-grant.ts";
import { options, pinnedJSON, report } from "./launch-cli.ts";

const count = (value: unknown) => integer(value, 1, Number.MAX_SAFE_INTEGER);
function total(value: unknown) {
  insist(amount(value) > 0n, "terms_total_invalid");
  return value as string;
}

function limitsFrom(value: unknown) {
  const v = object(value);
  exact(v, ["songs", "pinAdds", "pinBytes", "recognitionRequests", "postFeeWei"]);
  return { songs: count(v.songs), pinAdds: count(v.pinAdds), pinBytes: total(v.pinBytes),
    recognitionRequests: count(v.recognitionRequests), postFeeWei: total(v.postFeeWei) };
}
function quotasFrom(value: unknown) {
  const v = object(value);
  exact(v, ["service", "community"]);
  return { service: count(v.service), community: count(v.community) };
}

export async function termsFrom(path: string, sha256: string) {
  const v = await pinnedJSON(path, sha256);
  exact(v, ["schema", "limits", "validFrom", "expiresAt", "requestCap", "quotas"]);
  insist(v.schema === "pirate.managed-launch-terms/1", "terms_schema_invalid");
  const terms = { schema: v.schema, limits: limitsFrom(v.limits), validFrom: count(v.validFrom),
    expiresAt: count(v.expiresAt), requestCap: count(v.requestCap), quotas: quotasFrom(v.quotas) };
  insist(terms.validFrom < terms.expiresAt, "terms_window_invalid");
  return { terms, digest: hashJson(terms) };
}
type Terms = Awaited<ReturnType<typeof termsFrom>>["terms"];

/** A count that is enough for fewer posts a day than this, until the end of the
 * period, can stop the site early, and nothing raises signed terms. */
const POSTS_A_DAY = 1000n;
/** The fee total is judged alone: a post gets back nearly all that it reserves. */
const FEW_FEES = 1000n;
/** How many songs each limit is enough for, if songs were all that used it. A
 * song is charged for three files: its audio of at most 25 MiB, its lyrics of at most
 * 1 MiB and its post record, for which 1 MiB is ample. It uses two song checks
 * (its identification and the check of its own catalog entry), and two
 * recognition effects, its upload and its check. The sum below divides by four,
 * so its warning about the quotas comes early and never late. */
export function lowLimits({ limits, quotas, validFrom, expiresAt }: Terms) {
  const wanted = BigInt(expiresAt - validFrom) * POSTS_A_DAY / 86_400n;
  const enough: [string, bigint][] = [
    ["songs", BigInt(limits.songs)], ["pinAdds", BigInt(limits.pinAdds) / 3n], ["pinBytes", BigInt(limits.pinBytes) / (27n * 1024n ** 2n)],
    ["recognitionRequests", BigInt(limits.recognitionRequests) / 2n], ["postFeeWei", BigInt(limits.postFeeWei) / OWNER_POST_FEE_WEI],
    ["quotas.service", BigInt(quotas.service) / 4n], ["quotas.community", BigInt(quotas.community) / 4n],
  ];
  return enough.filter(([name, songs]) => songs < (name === "postFeeWei" ? FEW_FEES : wanted)).map(([name, songs]) =>
    `${name} is enough for about ${songs} songs${name === "postFeeWei" ? "" : `, fewer than ${POSTS_A_DAY} a day until the period ends`}. After that the site publishes nothing more, and signed terms cannot be raised.`);
}

async function acceptedTerms(args: { terms: string; "terms-sha256": string; "terms-digest": string }) {
  const accepted = await termsFrom(args.terms, args["terms-sha256"]);
  insist(accepted.digest === bytes32(args["terms-digest"]), "terms_digest_mismatch", 409);
  return accepted;
}

function checkGrant(grant: Record<string, unknown>, moderation: unknown, terms: Terms) {
  const cap = object(moderation);
  exact(cap, ["budgetPeriod", "requestCap"]);
  insist(canonical(limitsFrom(grant.limits)) === canonical(terms.limits), "terms_limits_mismatch", 409);
  insist(grant.validFrom === terms.validFrom && grant.expiresAt === terms.expiresAt, "terms_window_mismatch", 409);
  insist(cap.requestCap === terms.requestCap, "terms_request_cap_mismatch", 409);
}

async function registration(argv: string[]) {
  const args = options(argv, ["terms", "terms-sha256", "terms-digest", "registration", "registration-sha256"]);
  const { terms, digest } = await acceptedTerms(args);
  const input = await pinnedJSON(args.registration, args["registration-sha256"]);
  insist(input.schema === "pirate.managed-registration-input/1", "terms_registration_schema_invalid");
  const grant = object(input.grant);
  // The registration command fills in a missing date and also accepts a clock
  // adjustment or an early replacement. None of those belongs in launch terms.
  insist(Object.keys(grant).sort().join() === "expiresAt,limits,validFrom", "terms_grant_not_explicit", 409);
  checkGrant(grant, input.moderation, terms);
  return { ok: true, check: "registration-input", termsDigest: digest,
    compared: ["limits", "validFrom", "expiresAt", "requestCap"], notInThisFile: ["quotas"] };
}

async function recognition(argv: string[]) {
  const args = options(argv, ["terms", "terms-sha256", "terms-digest", "configuration", "configuration-sha256"]);
  const { terms, digest } = await acceptedTerms(args);
  const body = await pinnedJSON(args.configuration, args["configuration-sha256"]);
  // The daily number of songs is the service's own setting, not a signed term.
  exact(body, ["schema", "profile", "binding", "journal", "quotas", "communities",
    ...["dailySongs", "collector"].filter(key => Object.hasOwn(body, key))]);
  if (Object.hasOwn(body, "collector")) {
    const slots = object(body.collector);
    exact(slots, Object.hasOwn(slots, "practice") ? ["original", "practice"] : ["original"]);
    for (const record of Object.values(slots)) exact(object(record), ["schema", "keyId", "body", "signature"]);
  }
  insist(body.schema === "pirate.shared-recognition-service/1" && Array.isArray(body.communities) &&
    body.communities.length === 1, "terms_configuration_invalid");
  insist(canonical(quotasFrom(body.quotas)) === canonical(terms.quotas), "terms_quotas_mismatch", 409);
  const record = object(body.communities[0]);
  exact(record, ["schema", "keyId", "body", "signature"]);
  const signed = object(record.body), grant = object(signed.grant);
  insist(signed.schema === "pirate.managed-publishing-registration/1" &&
    !Object.hasOwn(grant, "earlySupersession"), "terms_registration_invalid");
  checkGrant(grant, signed.moderation, terms);
  return { ok: true, check: "recognition-configuration", termsDigest: digest,
    compared: ["quotas", "limits", "validFrom", "expiresAt", "requestCap"], notInThisFile: [] };
}

if (import.meta.main) await report(async () => {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "registration") return registration(rest);
  if (command === "recognition") return recognition(rest);
  insist(command === "record", "launch_arguments_invalid");
  const args = options(rest, ["terms", "terms-sha256"]);
  const { terms, digest } = await termsFrom(args.terms, args["terms-sha256"]);
  return { ok: true, termsDigest: digest, terms, windowSeconds: terms.expiresAt - terms.validFrom, warnings: lowLimits(terms) };
});
