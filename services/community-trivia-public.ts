// The questions of one song, for anybody. The trivia host decides what there is
// to show. This signs it, so that a copy elsewhere can prove where it came from.
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";
import { hashJson } from "../packages/community/common.ts";

const lifetime = 24 * 60 * 60_000;
const token = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/), label = z.string().min(1).max(160);
const answer = z.strictObject({
  revision: token,
  questions: z.array(z.strictObject({
    id: token, prompt: label, correctOptionId: token, options: z.array(z.strictObject({ id: token, text: label })).length(4),
  }).refine(q => q.options.some(option => option.id === q.correctOptionId))).min(1).max(150),
});
const headers = { "cache-control": "no-store" };

export async function publicTrivia({ communityId, postId, signerKey, read, now }: {
  communityId: string;
  postId: string;
  /** The Study operator's key, which the application already holds. */
  signerKey: `0x${string}`;
  /** GET on the private socket. An empty object if there are no questions. */
  read(postId: string): Promise<unknown>;
  now(): number;
}) {
  const none = () => new Response(null, { status: 204, headers });
  let parsed;
  // A lesson never waits for trivia or fails with it.
  try { parsed = answer.safeParse(await read(postId)); } catch { return none(); }
  if (!parsed.success) return none();
  const account = privateKeyToAccount(signerKey);
  const body = { schema: "pirate.song-trivia/1", communityId, postId, revision: parsed.data.revision, language: "en",
    expires: now() + lifetime, questions: parsed.data.questions, signer: account.address };
  return Response.json({ ...body, signature: await account.signMessage({ message: hashJson(body) }) }, { headers });
}
