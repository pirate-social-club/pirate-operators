import {
  accountSession,
  authenticatedWrite,
} from "../packages/community/accounts.ts";
import {
  bytes32,
  insist,
  jsonBody,
  requestOrigin,
  text,
} from "../packages/community/common.ts";
import { studyId } from "../packages/study/operator-contract.ts";
import { StudyError } from "../packages/study/contracts.ts";
import { liveStudy, type StudyCommunityPorts } from "./study-community.ts";
import { studyPrivateHistory } from "./study-history.ts";

export async function studyCommunityApi(
  request: Request,
  ports: StudyCommunityPorts,
  context: { communityId: `0x${string}`; origin: string },
  headers: Headers,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/study/")) return null;
  let session: { account_id: string; wallet: string };
  if (ports.privateV5?.session.authKind === "mobile-dpop") {
    await ports.privateV5.check();
    const actor = ports.privateV5.session.actor;
    const expected = request.headers.get("x-study-account");
    if (
      expected === null ||
      expected.toLowerCase() !== actor.wallet.toLowerCase()
    )
      throw new StudyError("study_account_changed", 409);
    session = { account_id: actor.accountId, wallet: actor.wallet };
  } else {
    // Writes refuse a foreign Origin before reading the session.
    if (request.method !== "GET") requestOrigin(request, context.origin);
    const db = ports.privateV5?.near ?? ports.db,
      current = await accountSession(request, db, context);
    // The page names the account whose lesson it shows. If the session cookie now
    // belongs to another account, refuse before CSRF, whose token also changed,
    // so the page learns why and clears instead of reporting a failed save.
    const expected = request.headers.get("x-study-account");
    if (
      expected !== null &&
      expected.toLowerCase() !== current.wallet.toLowerCase()
    )
      throw new StudyError("study_account_changed", 409);
    session =
      request.method === "GET"
        ? current
        : await authenticatedWrite(request, db, context);
  }
  const reply = (value: unknown) => Response.json(value, { headers });
  const history =
    /^\/api\/study\/lessons\/([a-zA-Z0-9_-]{16,128})\/history$/.exec(
      url.pathname,
    );
  if (history) {
    insist(request.method === "POST", "method_not_allowed", 405);
    // Existing private history remains downloadable while practice is disabled.
    return reply(
      await studyPrivateHistory(
        ports.db,
        {
          accountId: session.account_id,
          communityId: context.communityId,
        },
        history[1],
        ports.now,
      ),
    );
  }
  const study = liveStudy(ports, session);
  if (url.pathname === "/api/study/song") {
    insist(request.method === "GET", "method_not_allowed", 405);
    return reply(await study.song(bytes32(url.searchParams.get("postId"))));
  }
  if (url.pathname === "/api/study/lessons") {
    if (request.method === "GET") {
      const song = text(url.searchParams.get("song"), 2000);
      return reply(await study.latest(JSON.parse(song)));
    }
    insist(request.method === "POST", "method_not_allowed", 405);
    const body = await jsonBody(request);
    return reply(
      await study.start(
        text(body.requestId, 128),
        body.song,
        body.resume === true,
      ),
    );
  }
  const parts = url.pathname.slice("/api/study/lessons/".length).split("/");
  if (!url.pathname.startsWith("/api/study/lessons/") || !studyId(parts[0]))
    throw new StudyError("study_route_not_found", 404);
  const [id, action, attempt, audio] = parts;
  if (parts.length === 1) {
    insist(request.method === "GET", "method_not_allowed", 405);
    return reply(await study.get(id));
  }
  if (parts.length === 2 && action === "abandon") {
    insist(request.method === "POST", "method_not_allowed", 405);
    return reply(await study.abandon(id));
  }
  if (parts.length === 2 && action === "publication") {
    insist(
      request.method === "GET" || request.method === "POST",
      "method_not_allowed",
      405,
    );
    if (request.method === "POST") await study.syncPublication(id, true);
    return reply(await study.publication(id));
  }
  if (parts.length === 2 && action === "attempts") {
    insist(request.method === "POST", "method_not_allowed", 405);
    const body = await jsonBody(request);
    return reply(
      await study.open(
        id,
        Number(body.presentationNumber),
        Number(body.takeNumber),
      ),
    );
  }
  if (
    parts.length === 4 &&
    action === "attempts" &&
    studyId(attempt) &&
    audio === "audio"
  ) {
    insist(request.method === "PUT", "method_not_allowed", 405);
    return reply(await study.submit(id, attempt, request));
  }
  throw new StudyError("study_route_not_found", 404);
}
