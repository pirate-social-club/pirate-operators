// Root mounts this adapter in place of the Study route call for the explicit
// fresh profile. The existing HTTP handler still owns routing and its bodies.
import { canonical } from "../packages/protocol/index.ts";
import { CommunityError, jsonBody } from "../packages/community/common.ts";
import type { AuthContext } from "../packages/community/accounts.ts";
import { studyCheck } from "../packages/study/contracts.ts";
import { DancePrivateRequestSession } from "./dance-private-session.ts";
import {
  MobilePrivateRequestSession,
  type PrivateStudyRequestSession,
} from "./mobile-private-session.ts";
import { studyCommunityApi } from "./study-community-api.ts";
import type { StudyCommunityPorts } from "./study-community.ts";
import { studyV5Database } from "./study-v5-database.ts";
import type { DanceFence } from "../packages/dance/contracts.ts";

export async function studyV5PrivateHttp(
  request: Request,
  ports: StudyCommunityPorts,
  context: AuthContext,
  headers: Headers,
  current?: () => void,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/study/")) return null;
  if (
    !current &&
    ports.env.STUDY_RUNTIME === undefined &&
    ports.env.STUDY_PRIVATE_V5_PROFILE === undefined
  )
    return studyCommunityApi(request, ports, context, headers);
  const hasMobileAuth =
    request.headers.get("authorization") !== null ||
    request.headers.get("dpop") !== null;
  const hasCookie = request.headers.get("cookie") !== null;
  if (hasMobileAuth && hasCookie) {
    throw new CommunityError("invalid_request", 400);
  }
  const session: PrivateStudyRequestSession = hasMobileAuth
    ? await MobilePrivateRequestSession.open({
        request,
        db: ports.db,
        context,
        clientsJson: () => ports.env.MOBILE_APP_CLIENTS_JSON,
        now: ports.now,
      })
    : await DancePrivateRequestSession.open(request, ports.db, context);
  const historyOnly =
    request.method === "POST" &&
    /^\/api\/study\/lessons\/[a-zA-Z0-9_-]{16,128}\/history$/.test(
      url.pathname,
    );
  const selection = () =>
    canonical(
      historyOnly
        ? [ports.config]
        : [
            ports.config,
            ports.env.STUDY_RUNTIME ?? null,
            ports.env.STUDY_PRIVATE_V5_PROFILE ?? null,
            ports.env.SPEECH_ADMISSION_CONFIG ?? null,
            ports.env.KARAOKE_OPERATOR_ADDRESS ?? null,
            ports.env.KARAOKE_PAYMENT_CHAIN_ID ?? null,
            ports.env.KARAOKE_SIGNATURE_CHAIN_ID ?? null,
            ports.env.STUDY_GRADER_ACTIVATION ?? null,
          ],
    );
  const captured = selection();
  const operator = ports.env.KARAOKE_OPERATOR,
    signer = ports.env.KARAOKE_SIGNER_PRIVATE_KEY,
    budget = ports.env.SPEECH_BUDGET;
  let lost = false;
  const runtime = () => {
    current?.();
    if (
      selection() !== captured ||
      (!historyOnly &&
        (ports.env.KARAOKE_OPERATOR !== operator ||
          ports.env.KARAOKE_SIGNER_PRIVATE_KEY !== signer ||
          ports.env.SPEECH_BUDGET !== budget))
    )
      lost = true;
    studyCheck(!lost, "study_private_v5_runtime_changed", 409);
  };
  const fences: DanceFence[] = [];
  const lessons = url.pathname === "/api/study/lessons",
    db = studyV5Database(ports.db, session, runtime, () => fences),
    // Opening Study. Not where a recording or another body is read between.
    near =
      request.method === "GET" || lessons
        ? studyV5Database(ports.db, session, runtime, () => fences, true)
        : db;
  const check = async () => {
    runtime();
    await session.check();
    runtime();
  };
  // The session has just been checked, at the end of `open`.
  runtime();
  let asked = request;
  if (request.method === "POST" && lessons) {
    // Not from a copy: refusing one that is too large would wait for the other.
    const body = await jsonBody(request);
    await check();
    studyCheck(
      body.publication === undefined ||
        canonical(body.publication) === canonical({ kind: "private" }),
      "study_v5_public_admission_unavailable",
      409,
    );
    studyCheck(
      Object.keys(body).every((key) =>
        ["requestId", "song", "publication", "resume"].includes(key),
      ) &&
        (body.resume === undefined || body.resume === true),
      "invalid_study_request",
    );
    asked = new Request(request.url, {
      method: "POST",
      headers: request.headers,
      body: JSON.stringify(body),
    });
  }
  const response = await studyCommunityApi(
    asked,
    {
      ...ports,
      db,
      privateV5: {
        session,
        check,
        near,
        accept: (fence) => fences.push(fence),
      },
    },
    context,
    headers,
  );
  await check();
  return response;
}
