// Passes one pairing code from the operator's terminal to the running tool. It
// travels over a socket in the private handoff directory. It is never written
// to a file, an event or an argument list.
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { privateDirectory } from "../deploy/linux/backend-state.ts";

/** The stock service prints 32 random bytes as base64url. */
const CODE = /^[A-Za-z0-9_-]{43}$/;

/** A socket address is limited to about 100 bytes, so reach a long directory through its descriptor. */
async function socketIn(directory: string, request: string) {
  await privateDirectory(directory);
  const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  return { handle, path: `/proc/self/fd/${handle.fd}/${request}.sock` };
}

/** Accepts one well-formed code for this exact question. */
export async function receiveCode(directory: string, request: string, checkpoint: string) {
  const { handle, path } = await socketIn(directory, request);
  let accept!: (code: string) => void;
  const code = new Promise<string>((done) => { accept = done; });
  let taken = false;
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    let text = "";
    socket.setEncoding("utf8");
    socket.setTimeout(10_000, () => socket.destroy());
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      text += chunk;
      if (text.length > 512) socket.destroy();
    });
    socket.on("end", () => {
      const [given, value, ...rest] = text.split("\n");
      text = "";
      const valid = !taken && given === checkpoint && value !== undefined && CODE.test(value) && rest.length === 0;
      if (valid) taken = true;
      socket.end(valid ? "received" : "refused");
      if (valid) accept(value);
    });
  });
  try {
    await new Promise<void>((done, fail) => {
      server.once("error", fail);
      server.listen(path, done);
    });
  } catch (error) {
    await handle.close();
    throw error;
  }
  return {
    code,
    async close() {
      await new Promise<void>((done) => server.close(() => done()));
      await handle.close();
    },
  };
}

export async function sendCode(directory: string, request: string, checkpoint: string, code: string): Promise<void> {
  if (!CODE.test(code)) throw Error("code_invalid");
  const { handle, path } = await socketIn(directory, request);
  try {
    const reply = await new Promise<string>((done, fail) => {
      let text = "";
      const socket = connect(path);
      socket.setEncoding("utf8");
      socket.once("error", fail);
      socket.on("data", (chunk) => { text += chunk; });
      socket.once("close", () => done(text));
      socket.end(checkpoint + "\n" + code);
    });
    if (reply !== "received") throw Error("code_refused");
  } finally {
    await handle.close();
  }
}
