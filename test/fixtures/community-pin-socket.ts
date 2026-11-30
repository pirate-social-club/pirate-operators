import { request as http } from "node:http";

/** Fetcher over the same private Unix listener as the installed workerd binding. */
export async function socketFetch(path: string, request: Request) {
  const url = new URL(request.url),
    body = Buffer.from(await request.arrayBuffer());
  return new Promise<Response>((resolve, reject) => {
    const out = http(
      {
        socketPath: path,
        path: url.pathname + url.search,
        method: request.method,
        headers: {
          host: url.host,
          "content-type": request.headers.get("content-type") ?? "",
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (part) => chunks.push(part));
        res.on("error", reject);
        res.on("end", () =>
          resolve(
            new Response(Buffer.concat(chunks), {
              status: res.statusCode,
              headers: { "content-type": res.headers["content-type"] ?? "" },
            }),
          ),
        );
      },
    );
    out.on("error", reject);
    out.end(body);
  });
}
