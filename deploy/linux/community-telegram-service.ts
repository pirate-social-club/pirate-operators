import { timingSafeEqual } from "node:crypto";
import { httpsOrigin } from "../../packages/community/manifest-core.ts";
import { privateFile } from "./backend-state.ts";
import type { Web2TelegramSetup } from "../../apps/community-wizard/server/web2-telegram-setup.ts";

export const DEFAULT_TELEGRAM_UPSTREAM_ORIGIN = "https://api.telegram.org";
export const TELEGRAM_PROXY_ERROR_HEADER = "x-pirate-telegram-proxy-error";

const METHOD_PATTERN = /^[A-Za-z][A-Za-z0-9_]{1,63}$/;
const FILE_PATH_PATTERN = /^[A-Za-z0-9_./-]{1,512}$/;

export interface CommunityTelegramServiceInputs {
  setup: Pick<
    Web2TelegramSetup,
    "read" | "generationTokenPath" | "generationSecretPath"
  >;
  apiOrigin?: string;
  transport?: typeof fetch;
}

async function readPrivateSecret(path: string): Promise<Buffer | null> {
  try {
    const file = await privateFile(path, 4096);
    try {
      const content = await file.readFile();
      return Buffer.from(content.toString("utf8").trim(), "utf8");
    } finally {
      await file.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function secretMatches(supplied: string, expected: Buffer): boolean {
  const actual = Buffer.from(supplied, "utf8");
  try {
    if (actual.byteLength === 0 || actual.byteLength !== expected.byteLength) {
      return false;
    }
    return timingSafeEqual(actual, expected);
  } finally {
    actual.fill(0);
  }
}

/** Private host-side Telegram proxy bound over a mode-0600 Unix domain socket.
 *
 * The running Worker never sees the bot token or webhook secret. Incoming
 * webhooks verify their secret header against the active Wizard-managed
 * generation on the host, and outbound Bot API and file requests resolve the
 * active generation's bot token strictly on the host before forwarding to
 * Telegram. Disconnects and replacements take effect immediately without
 * restarting or re-signing the Worker graph. */
export function communityTelegramService(input: CommunityTelegramServiceInputs) {
  const apiOrigin = httpsOrigin(
    input.apiOrigin ?? DEFAULT_TELEGRAM_UPSTREAM_ORIGIN,
  );
  const transport: typeof fetch =
    input.transport ?? ((...args) => fetch(...args));

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const noStore = { "cache-control": "no-store" };
    const localRefusal = (error: string, status: number) =>
      Response.json(
        { error },
        {
          status,
          headers: {
            ...noStore,
            [TELEGRAM_PROXY_ERROR_HEADER]: error,
          },
        },
      );

    if (request.method === "GET" && url.pathname === "/v1/active") {
      let view;
      try {
        view = await input.setup.read();
      } catch {
        return localRefusal("telegram_proxy_unavailable", 503);
      }
      if (
        view.state !== "connected" ||
        !view.botId ||
        !view.username ||
        !Number.isSafeInteger(view.generation) ||
        view.generation <= 0
      ) {
        return localRefusal("telegram_not_connected", 404);
      }
      let tokenBuf: Buffer | null = null;
      let secretBuf: Buffer | null = null;
      try {
        try {
          tokenBuf = await readPrivateSecret(
            input.setup.generationTokenPath(view.generation),
          );
          secretBuf = await readPrivateSecret(
            input.setup.generationSecretPath(view.generation),
          );
        } catch {
          return localRefusal("telegram_proxy_unavailable", 503);
        }
        if (!tokenBuf || !secretBuf) {
          return localRefusal("telegram_not_connected", 404);
        }
        if (!tokenBuf.toString("utf8").startsWith(`${view.botId}:`)) {
          return localRefusal("telegram_proxy_unavailable", 503);
        }
      } finally {
        tokenBuf?.fill(0);
        secretBuf?.fill(0);
      }
      return Response.json(
        {
          botId: view.botId,
          generation: view.generation,
          username: view.username,
        },
        { status: 200, headers: noStore },
      );
    }

    if (request.method === "POST" && url.pathname === "/v1/verify-webhook") {
      let view;
      try {
        view = await input.setup.read();
      } catch {
        return localRefusal("telegram_proxy_unavailable", 503);
      }
      if (
        view.state !== "connected" ||
        !view.botId ||
        !view.username ||
        !Number.isSafeInteger(view.generation) ||
        view.generation <= 0
      ) {
        return localRefusal("telegram_not_connected", 404);
      }
      let expected: Buffer | null;
      try {
        expected = await readPrivateSecret(
          input.setup.generationSecretPath(view.generation),
        );
      } catch {
        return localRefusal("telegram_proxy_unavailable", 503);
      }
      if (!expected) {
        return localRefusal("telegram_not_connected", 404);
      }
      let ok = false;
      try {
        const supplied =
          request.headers.get("x-telegram-bot-api-secret-token") ?? "";
        ok = secretMatches(supplied, expected);
      } finally {
        expected.fill(0);
      }
      if (!ok) {
        return Response.json(
          { error: "telegram_webhook_secret_invalid" },
          { status: 401, headers: noStore },
        );
      }
      return Response.json(
        {
          botId: view.botId,
          generation: view.generation,
          username: view.username,
        },
        { status: 200, headers: noStore },
      );
    }

    const botMatch = /^\/v1\/bot\/([A-Za-z][A-Za-z0-9_]{1,63})$/.exec(
      url.pathname,
    );
    const fileMatch = /^\/v1\/file\/(.+)$/.exec(url.pathname);
    if (
      (request.method === "POST" && botMatch) ||
      (request.method === "GET" && fileMatch)
    ) {
      let view;
      try {
        view = await input.setup.read();
      } catch {
        return localRefusal("telegram_proxy_unavailable", 503);
      }
      if (
        view.state !== "connected" ||
        !view.botId ||
        !Number.isSafeInteger(view.generation) ||
        view.generation <= 0
      ) {
        return localRefusal("telegram_not_connected", 404);
      }
      const requestedBotId = request.headers.get("x-pirate-telegram-bot-id");
      const requestedGeneration = Number(
        request.headers.get("x-pirate-telegram-generation") ?? "",
      );
      if (
        requestedBotId !== view.botId ||
        requestedGeneration !== view.generation
      ) {
        return localRefusal("telegram_generation_inactive", 409);
      }
      let tokenBuf: Buffer | null;
      try {
        tokenBuf = await readPrivateSecret(
          input.setup.generationTokenPath(view.generation),
        );
      } catch {
        return localRefusal("telegram_proxy_unavailable", 503);
      }
      if (!tokenBuf) {
        return localRefusal("telegram_not_connected", 404);
      }
      let dispatched = false;
      try {
        const tokenText = tokenBuf.toString("utf8");
        if (!tokenText.startsWith(`${view.botId}:`)) {
          return localRefusal("telegram_proxy_unavailable", 503);
        }
        let target: string;
        if (botMatch) {
          const method = botMatch[1]!;
          if (!METHOD_PATTERN.test(method)) {
            return Response.json(
              { error: "not_found" },
              { status: 404, headers: noStore },
            );
          }
          target = `${apiOrigin}/bot${tokenText}/${method}`;
        } else {
          const filePath = fileMatch![1]!;
          if (
            !FILE_PATH_PATTERN.test(filePath) ||
            filePath.split("/").includes("..")
          ) {
            return Response.json(
              { error: "not_found" },
              { status: 404, headers: noStore },
            );
          }
          target = `${apiOrigin}/file/bot${tokenText}/${filePath}`;
        }
        const headers = new Headers();
        const contentType = request.headers.get("content-type");
        if (contentType) headers.set("content-type", contentType);
        const accept = request.headers.get("accept");
        if (accept) headers.set("accept", accept);
        const bodyBytes =
          request.method === "POST"
            ? new Uint8Array(await request.arrayBuffer())
            : undefined;
        dispatched = true;
        const upstream = await transport(target, {
          method: request.method,
          redirect: "manual",
          signal: AbortSignal.timeout(15_000),
          headers,
          ...(bodyBytes && bodyBytes.byteLength > 0 ? { body: bodyBytes } : {}),
        });
        const responseBytes = new Uint8Array(await upstream.arrayBuffer());
        const replyHeaders = new Headers(noStore);
        const replyType = upstream.headers.get("content-type");
        if (replyType) replyHeaders.set("content-type", replyType);
        return new Response(responseBytes, {
          status: upstream.status,
          headers: replyHeaders,
        });
      } catch {
        return dispatched
          ? Response.json(
              { error: "telegram_proxy_unavailable" },
              { status: 503, headers: noStore },
            )
          : localRefusal("telegram_proxy_unavailable", 503);
      } finally {
        tokenBuf.fill(0);
      }
    }

    return Response.json(
      { error: "not_found" },
      { status: 404, headers: noStore },
    );
  };
}
