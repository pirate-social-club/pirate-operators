// Closed wire protocol shared by the packed page, phone entrance and application.
// No feature router, prefix or server capability can grant a new method.
export const actionPrefix = "/api/named/actions/";
const id = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", post = "0x[0-9a-f]{64}";
const upload = "uploads/" + id, stem = upload + "/stems/(instrumental|vocals)";
const media = "media/" + id, song = "media/songs/" + post;
const mib = 1024 * 1024;
export const partBytes = 2 * mib, partHeader = "x-pirate-upload";
const partPattern = new RegExp("^" + id + " (0|[1-9][0-9]{0,7}) [1-9][0-9]{0,7}$");

export const restartHeader = "x-pirate-upload-restart";
export const temporaryUploadStatus = (status: number) => status === 408 || status === 429 || status >= 500;

const uuid = new RegExp("^" + id + "$");
export const chatCursor = new RegExp("^(?:start|" + id + "\\." + id + ")$");
const songRevision = "x-pirate-song-revision";
const draftRevision = /^(?:initial|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;
const account = { "x-media-account": uuid };
const json = { "content-type": /^application\/json$/ };
const audio = { "content-type": /^audio\/mpeg$/ };
const jsonAnswer = { type: "application/json", fields: ["date", "retry-after"], limit: mib };
interface Options {
  query?: string;
  request?: Record<string, RegExp>;
  limit?: number;
  answer?: typeof jsonAnswer;
  connection?: "http" | { upload: string };
  login?: "public" | "session" | "payerLogin";
  evenBlocked?: true;
  songEdit?: true;
  danceRequest?: Record<string, RegExp>;
}
function rule(method: string, path: string, options: Options = {}) {
  const { query = "", limit = 0, answer = jsonAnswer, connection = "http", login } = options;
  const request: Record<string, RegExp> = { ...options.request };
  if (login !== "public" && login !== "payerLogin") request.authorization = /^Bearer [a-f0-9]{64}$/;
  return { method, path: new RegExp("^" + (login && login !== "payerLogin" ? "/api/named/" : actionPrefix) + path + query + "$"),
    request, limit, answer, connection, evenBlocked: options.evenBlocked, songEdit: options.songEdit, danceRequest: options.danceRequest };
}
const write = { request: json, limit: 65536 };
const setup = "live/setup/" + id, broadcast = "live/broadcast/" + id;
const handle = "[a-f0-9]{64}", link = "payer/live/payer/live-(invite|payment)/" + handle;
const confirm = "live/payment-confirmation/" + handle;
export const liveEndPattern = "^" + actionPrefix + broadcast + "/end$";
export const liveResumePattern = "^" + actionPrefix + broadcast + "/resume$";
export const songEngagementPattern = "^" + actionPrefix + "posts/" + post + "/engagement$";
const capture = { "x-live-capture": uuid };
const recording = { ...capture, "content-type": /^application\/octet-stream$/,
  "x-live-upload-order": /^contiguous$/, "x-live-capture-completed-at-ms": /^[1-9]\d{0,15}$/ };
const file = { limit: 16 * mib, connection: { upload: "live/broadcast/*/file/*" } };
const study = { "x-study-account": /^0x[a-fA-F0-9]{40}$/ };
const studyWrite = { ...write, request: { ...json, ...study } };
const lessonId = "[a-zA-Z0-9_-]{16,128}", lesson = "study/lessons/" + lessonId;
const songQuery = "\\?postId=" + post;
const dance = { "x-dance-account": uuid };
const danceWrite = { ...write, request: { ...json, ...dance } };
const video = { "content-type": /^video\/(mp4|quicktime)$/ };
const danceCapture = /^0x[a-f0-9]{64}$/;
const review = "dance/reviews/" + post;
const encoded = "(?:[a-zA-Z0-9_.!~*'()-]|%[0-9A-F]{2})";
const practice = [
  rule("GET", "study/song", { query: songQuery, request: study }),
  rule("GET", "study/lessons", { query: "\\?song=" + encoded + "{1,2000}", request: study }),
  rule("POST", "study/lessons", { ...studyWrite, answer: { ...jsonAnswer, fields: [...jsonAnswer.fields, "x-study-lesson"] } }),
  rule("GET", lesson + "(?:/publication|/streak)?", { request: study }),
  rule("POST", lesson + "/abandon", { request: study }),
  rule("POST", lesson + "/(attempts|history|publication)", studyWrite),
  rule("PUT", lesson + "/attempts/" + lessonId + "/audio", {
    limit: 512 * 1024,
    connection: { upload: "study/lessons/*/attempts/*/audio" },
    request: {
      ...study, "content-type": /^audio\/(webm|mp4|ogg|wav)$/, "x-study-duration-ms": /^[1-9]\d{0,4}$/,
    },
  }),
  rule("GET", "karaoke/posts/" + post + "/instrumental", {
    answer: { ...jsonAnswer, type: "audio/mpeg", limit: 25 * mib },
  }),
  rule("GET", "karaoke/attempt", { query: songQuery, request: study }),
  rule("GET", "karaoke/tickets/" + post + "/streak", { request: study }),
  rule("POST", "karaoke/(tickets|enrollment|purchases|history)", studyWrite),
  rule("GET", "dance/catalogue", { query: "\\?songKey=" + post + "(?:&cursor=" + encoded + "{1,2048})?", request: dance }),
  rule("GET", "dance/(reference|latest)", { query: "\\?target=" + encoded + "{1,2048}", request: dance }),
  rule("GET", "dance/songs/" + post, { request: dance }),
  rule("GET", "dance/captures/" + post + "/(access|guide)", { request: dance }),
  rule("GET", review, { request: dance }),
  rule("POST", "dance/(captures|reviews)", danceWrite),
  rule("POST", review + "/(withdraw|visibility)", danceWrite),
  rule("GET", media + "/playback", { answer: { ...jsonAnswer, type: "video/mp4", limit: 32 * mib } }),
];
// A receipt is private and admits exactly one complete moderation, comment-vote or reply command.
export const moderationReceiptQuery = "\\?receipt=(" + id + ")&kind=(delete|remove)&commentId=([0-9a-f]{64})" +
  "&communityId=(" + post + ")&authorId=(" + post + ")";
export const voteReceiptQuery = "\\?receipt=(" + id + ")&kind=(vote)&commentId=([0-9a-f]{64})" +
  "&vote=(up|down|null)&version=(0|[1-9][0-9]{0,15})&communityId=(" + post + ")&authorId=(" + post + ")";
export const replyReceiptQuery = "\\?receipt=(" + id + ")&kind=(comment)&parentId=([0-9a-f]{64})" +
  "&bodyHash=(" + post + ")&communityId=(" + post + ")&authorId=(" + post + ")";
const routes = [
  ...practice,
  rule("POST", "live-chat/" + post, { request: { ...json, "x-live-chat": chatCursor }, limit: 2048 }),
  rule("GET", "live/(active|reserved-setup)"),
  rule("POST", "live/setup", write),
  rule("GET", setup + "(/payment-link)?"),
  rule("POST", setup + "/payment-link"),
  rule("POST", setup + "/go-live", { request: capture }),
  rule("GET", broadcast),
  rule("POST", broadcast + "/(resume|heartbeat|end)", { ...write, request: { ...json, ...capture } }),
  rule("PUT", broadcast + "/file/(init\\.m4s|(master|live)\\.m3u8)", { ...file, request: recording }),
  rule("PUT", broadcast + "/file/segment-[1-9][0-9]{0,8}\\.m4s", { ...file, request: { ...recording,
    "x-live-segment-timing": /^\d{1,3}(?:\.\d{1,12})?,\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/ } }),
  rule("POST", "(payer/)?" + confirm, { request: { "x-live-durations": /^1$/ } }),
  rule("GET", link),
  rule("POST", link + "/(challenge|verify)", { ...write, login: "payerLogin" }),
  rule("POST", link + "/sign-out", write),
  rule("POST", "payer/live/payer/live-invite/" + handle + "/continue"),
  rule("POST", "payer/live/setup/reserve/" + handle),
  rule("GET", "payer/live/payment-review/" + handle),
  rule("POST", "payer/live/payment-progress/" + handle + "/(opened|sent)"),
  rule("POST", "(challenge|verify)", { ...write, login: "public" }),
  rule("POST", "(session|logout|logout-all)", { ...write, login: "session" }),
  rule("GET", "posts/(?!0x0{64}/)" + post + "/leaderboard"),
  rule("GET", "posts/" + post + "/engagement", { query: "(?:\\?(?:cursor=[0-9a-f]{64}|view=vote))?", evenBlocked: true }),
  rule("GET", "posts/" + post + "/engagement", { query: moderationReceiptQuery }),
  rule("GET", "posts/" + post + "/engagement", { query: voteReceiptQuery }),
  rule("GET", "posts/" + post + "/engagement", { query: replyReceiptQuery }),
  rule("POST", "posts/" + post + "/engagement", { request: json, limit: 16384 }),
  rule("GET", "profile/owner"),
  rule("GET", "profile/owner/mutations/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"),
  rule("PUT", "profile/owner", { request: json, limit: 7 * mib, connection: { upload: "profile/owner" } }),
  rule("GET", "profile/operator/blocked"),
  rule("GET", "profile/operator/block/" + post),
  rule("POST", "profile/operator/block/" + post, write),
  rule("POST", "profile/operator/remove-media", write),
  rule("GET", "profile/operator/member-videos"),
  rule("POST", "profile/operator/member-videos", write),
  rule("GET", "operator/songs/" + post + "/withdraw"),
  rule("POST", "operator/songs/" + post + "/(title|withdraw)", write),
  rule("POST", "operator/live/" + post + "/(hide|chat)", write),
  rule("GET", "rewards/offers"),
  // A restriction leaves notices and already won prizes available.
  rule("GET", "notifications", { evenBlocked: true }),
  rule("GET", "rewards/wallet", { evenBlocked: true }),
  rule("GET", "rewards/credits", { query: "\\?limit=100(?:&cursor=[a-zA-Z0-9_-]{8,128})?",
    request: { "x-pirate-reward-owner": uuid }, evenBlocked: true }),
  rule("POST", "rewards/credits/[a-zA-Z0-9_-]{8,128}/claim", { ...write, evenBlocked: true }),
  rule("POST", "rewards/claim-verification-intents", { ...write, evenBlocked: true }),
  rule("POST", "rewards/verification-intents/[a-zA-Z0-9_-]{8,128}/complete", { ...write, evenBlocked: true }),
  rule("GET", "uploads"),
  rule("POST", "uploads", { request: { ...json, "idempotency-key": uuid }, limit: 65536 }),
  rule("GET", upload),
  rule("PUT", upload + "/audio", { request: audio, limit: 25 * mib, connection: { upload: "uploads/*/audio" } }),
  rule("PUT", upload + "/artist", { ...write, songEdit: true }),
  rule("PUT", upload + "/artwork", { songEdit: true, request: { "content-type": /^image\/jpeg$/ }, limit: 2 * mib,
    connection: { upload: "uploads/*/artwork" } }),
  rule("DELETE", upload + "/artwork", { songEdit: true }),
  rule("GET", upload + "/stems"),
  rule("POST", stem, write),
  rule("PUT", stem, { request: audio, limit: 25 * mib, connection: { upload: "uploads/*/stems/*" } }),
  rule("POST", upload + "/seal", { ...write, songEdit: true }),
  rule("GET", "jobs/publication%3A" + id, { request: { "x-pirate-posting-steps": /^1$/ } }),
  rule("POST", "jobs/publication%3A" + id + "/resume", write),
  rule("GET", "media", { query: "(?:\\?cursor=(?:[a-zA-Z0-9]|%2B|%2F|%3D){1,255})?", request: account }),
  rule("GET", "media/capability", { query: "\\?songKey=" + post + "&songRevision=[1-9][0-9]{0,15}" }),
  rule("GET", song),
  rule("POST", song + "/preflight", { request: { ...json, "x-pirate-song-revision": /^[1-9]\d{0,15}$/ }, limit: 8192 }),
  rule("POST", "media", { request: { ...json, ...account }, limit: 8192,
    danceRequest: { ...json, ...dance, "x-dance-capture-id": danceCapture, "x-dance-capture-hash": danceCapture } }),
  rule("GET", media, { request: account, danceRequest: dance }),
  rule("PUT", media + "/upload", { request: { ...video, ...account }, danceRequest: { ...video, ...dance },
    limit: 32 * mib, connection: { upload: "media/*/upload" } }),
  rule("POST", media + "/retry", { request: account, danceRequest: dance }),
  rule("POST", media + "/revoke"),
  rule("DELETE", media, { danceRequest: dance, query: "(?:\\?unless=held)?", request: account }),
];

export const memberActionRoutes = routes;

// Socket selection only. Admission still needs the complete rule below.
export const uploadPaths = () => [...new Set(routes.flatMap(({ connection }) =>
  connection === "http" ? [] : [actionPrefix + connection.upload]))];

export function memberAction(path: string, method: string, headers: Headers, entrance = false) {
  const preflight = method === "OPTIONS";
  const verb = preflight ? headers.get("access-control-request-method") : method;
  const route = routes.find(r => r.method === verb && r.path.test(path));
  if (!route || /[\\#\x00-\x20]/.test(path)) return;
  const requested = headers.get("access-control-request-headers")?.toLowerCase().split(",").map(n => n.trim());
  const forDance = preflight ? requested?.includes("x-dance-account") : headers.has("x-dance-account");
  const request: Record<string, RegExp> = forDance && route.danceRequest && !path.includes("?")
    ? { ...route.danceRequest, authorization: route.request.authorization }
    : route.songEdit && (preflight ? requested?.includes(songRevision) : headers.has(songRevision))
      ? { ...route.request, [songRevision]: draftRevision }
      : route.request;
  const fields = Object.keys(request), upload = route.connection !== "http";
  // Only these application fields travel. Platform and proxy metadata are
  // discarded before dispatch and never become application authority.
  for (const key of headers.keys()) {
    if (entrance && upload && !preflight && key === partHeader && partPattern.test(headers.get(key)!)) continue;
    if (!entrance && key === "x-pirate-setup-peer" && headers.get(key) === "external") continue;
    if (!preflight && fields.includes(key)) continue;
    if (preflight && (key === "access-control-request-method" || key === "access-control-request-headers")) continue;
    if (key.startsWith("x-pirate-") || key.startsWith("x-live-") || key.startsWith("x-dance-") || key.startsWith("x-study-") || [
      "cookie", "proxy-authorization", "authorization", "content-encoding", "content-type",
      "idempotency-key", "x-csrf-token", "x-media-account", "x-study-account", "x-dance-account",
      "range", "upgrade",
    ].includes(key)) return;
  }
  if (preflight) {
    const names = requested;
    if (!names) return;
    if (entrance && upload && names.includes(partHeader)) names.splice(names.indexOf(partHeader), 1);
    if (names.sort().join() !== fields.sort().join()) return;
  } else {
    for (const field of fields) {
      const value = headers.get(field);
      if (value === null || !request[field]!.test(value)) return;
    }
  }
  return { ...route, request, fields, upload };
}
