/** The kill and restart backend, with a storage provider made here. A stored
 * object can then be confirmed, and nothing leaves the service's process. */
import { preparePin } from "../../packages/community/ipfs.ts";
import { createWeb2BootstrapInputs as createInputs } from "./web2-kill-restart-backend.ts";

const stored = new Map<string, Uint8Array>();

export async function storageProvider(request: Request) {
  const url = new URL(request.url);
  if (url.origin !== "https://rpc.filebase.io") {
    const bytes = stored.get(url.pathname.replace(/^\/ipfs\//, ""));
    return bytes
      ? new Response(Buffer.from(bytes))
      : new Response("not found", { status: 404 });
  }
  if (url.pathname === "/api/v0/pin/ls") {
    const wanted = url.searchParams.get("arg");
    const roots = [...stored.keys()].filter((cid) => !wanted || cid === wanted);
    return Response.json({
      Keys: Object.fromEntries(roots.map((cid) => [cid, { Type: "recursive" }])),
    });
  }
  if (url.pathname !== "/api/v0/add")
    return new Response("unexpected request", { status: 502 });
  const file = (await request.formData()).get("file") as File;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const cid = (await preparePin(bytes, "video/mp4")).uri.slice(7);
  stored.set(cid, bytes);
  return Response.json({ Hash: cid });
}

export async function createWeb2BootstrapInputs(
  ...input: Parameters<typeof createInputs>
): ReturnType<typeof createInputs> {
  const inputs = await createInputs(...input);
  return {
    ...inputs,
    communityStorage: { ...inputs.communityStorage!, send: storageProvider },
  };
}
