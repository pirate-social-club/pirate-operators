// Closed wire protocol shared by the packed page, phone entrance and application.
// No feature router, prefix or server capability can grant a new method.
export const actionPrefix = "/api/named/actions/";
const id = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", post = "0x[0-9a-f]{64}";
const upload = "uploads/" + id, stem = upload + "/stems/(instrumental|vocals)";
const media = "media/" + id, song = "media/songs/" + post;
const json = "application/json", account = "x-media-account", revision = "x-pirate-song-revision";
const mib = 1024 * 1024;
export const partBytes = 256 * 1024, partHeader = "x-pirate-upload";
const partPattern = new RegExp("^" + id + " (0|[1-9][0-9]{0,7}) [1-9][0-9]{0,7}$");
function rule(method: string, path: string, type = "", field = "", limit = type ? 65536 : 0, login = false) {
  return { method, path: new RegExp("^" + (login ? "/api/named/" : actionPrefix) + path + "$"),
    type, field, limit, upload: limit > 65536, bearer: !login || path === "(session|logout)" };
}
const routes = [
  rule("POST", "(challenge|verify)", json, "", 65536, true),
  rule("POST", "(session|logout)", json, "", 65536, true),
  rule("GET", "profile/owner"),
  rule("GET", "uploads"),
  rule("POST", "uploads", json, "idempotency-key"),
  rule("GET", upload),
  rule("PUT", upload + "/audio", "audio/mpeg", "", 25 * mib),
  rule("PUT", upload + "/artist", json),
  rule("PUT", upload + "/artwork", "image/jpeg", "", 2 * mib),
  rule("DELETE", upload + "/artwork"),
  rule("GET", upload + "/stems"),
  rule("POST", stem, json),
  rule("PUT", stem, "audio/mpeg", "", 25 * mib),
  rule("POST", upload + "/seal", json),
  rule("GET", "jobs/publication%3A" + id, "", "x-pirate-posting-steps"),
  rule("POST", "jobs/publication%3A" + id + "/resume", json),
  rule("GET", "media(?:\\?cursor=(?:[a-zA-Z0-9]|%2B|%2F|%3D){1,255})?", "", account),
  rule("GET", "media/capability\\?songKey=" + post + "&songRevision=[1-9][0-9]{0,15}"),
  rule("GET", song),
  rule("POST", song + "/preflight", json, revision, 8192),
  rule("POST", "media", json, account, 8192),
  rule("GET", media, "", account),
  rule("PUT", media + "/upload", "video/mp4", account, 32 * mib),
  rule("POST", media + "/retry", "", account),
  rule("DELETE", media + "(?:\\?unless=held)?", "", account),
];

export function memberAction(path: string, method: string, headers: Headers, entrance = false) {
  const preflight = method === "OPTIONS";
  const verb = preflight ? headers.get("access-control-request-method") : method;
  const route = routes.find(r => r.method === verb && r.path.test(path));
  if (!route || /[\\#\x00-\x20]/.test(path)) return;
  const { type, field, bearer } = route;
  const fields = [bearer && "authorization", type && "content-type", field].filter(Boolean) as string[];
  // Only these application fields travel. Platform and proxy metadata are
  // discarded before dispatch and never become application authority.
  for (const key of headers.keys()) {
    if (entrance && route.upload && !preflight && key === partHeader && partPattern.test(headers.get(key)!)) continue;
    if (!preflight && fields.includes(key)) continue;
    if (preflight && (key === "access-control-request-method" || key === "access-control-request-headers")) continue;
    if (key.startsWith("sec-ch-ua") || [
      "origin", "host", "connection", "accept", "accept-language", "accept-encoding", "content-length",
      "transfer-encoding", "user-agent", "pragma", "cache-control", "priority", "dnt", "te", "sec-gpc",
      "sec-fetch-mode", "sec-fetch-site", "sec-fetch-dest", "x-forwarded-for", "x-forwarded-host",
      "x-forwarded-proto", "x-phone-peer", "x-pirate-setup-peer", "cf-connecting-ip", "cf-ray", "cf-visitor",
    ].includes(key)) continue;
    return;
  }
  if (preflight) {
    const names = headers.get("access-control-request-headers")?.toLowerCase().split(",").map(n => n.trim());
    if (!names) return;
    if (entrance && route.upload && names.includes(partHeader)) names.splice(names.indexOf(partHeader), 1);
    if (names.sort().join() !== fields.sort().join()) return;
  } else {
    if (bearer && !/^Bearer [a-f0-9]{64}$/.test(headers.get("authorization") ?? "")) return;
    if (type && headers.get("content-type") !== type &&
        !(type === "video/mp4" && headers.get("content-type") === "video/quicktime")) return;
    if (field) {
      const value = headers.get(field) ?? "";
      if (!(field === revision ? /^[1-9]\d{0,15}$/.test(value) : field === "x-pirate-posting-steps" ?
        value === "1" : new RegExp("^" + id + "$").test(value))) return;
    }
  }
  return { ...route, fields };
}
