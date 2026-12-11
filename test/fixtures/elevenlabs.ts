/** ElevenLabs' replies for tests, in the shapes its API really uses. */

export const elevenLabsRefusal = (
  httpStatus: number,
  status: string,
  message = "Refused.",
) => Response.json({ detail: { status, message } }, { status: httpStatus });

export const elevenLabsInvalidKey = () =>
  elevenLabsRefusal(401, "invalid_api_key", "Invalid API key");

/** A restricted key gets HTTP 401, not 403. */
export const elevenLabsMissingPermission = (permission: string) =>
  elevenLabsRefusal(
    401,
    "missing_permissions",
    `The API key you used is missing the permission ${permission} to execute this operation.`,
  );

/** Replies to a key that may do everything Study and Karaoke need. */
export function elevenLabsAccepts(request: Request): Response {
  const { origin, pathname } = new URL(request.url);
  if (origin !== "https://api.elevenlabs.io")
    throw new Error(`unexpected ElevenLabs origin ${origin}`);
  switch (`${request.method} ${pathname}`) {
    case "GET /v1/user":
      return Response.json({ subscription: { tier: "starter" } });
    case "POST /v1/single-use-token/realtime_scribe":
      return Response.json({ token: "single-use-fixture" });
    case "POST /v1/speech-to-text":
      return Response.json({ text: "", language_code: "en" });
    case "POST /v1/forced-alignment":
      return Response.json({ characters: [], words: [], loss: 0 });
    default:
      throw new Error(`unexpected ElevenLabs request ${request.method} ${pathname}`);
  }
}
