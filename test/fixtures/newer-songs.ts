// Songs that reach the local chain after another one and push it out of the
// newest hundred, each in its own transaction.
import assert from "node:assert/strict";
import { createWalletClient, http, type Hex } from "viem";
import { canonical, hashJson } from "../../packages/community/common.ts";
import { preparePin } from "../../packages/community/ipfs.ts";
import { postsAbi } from "../../packages/community/post-chain.ts";
import type { PostManifest } from "../../packages/community/post-manifest.ts";
import type { web2FirstSongFixture } from "./web2-first-song.ts";
import { web2Publisher } from "./web2-first-song-chain.ts";

export async function postNewer(
  { chain }: Pick<Awaited<ReturnType<typeof web2FirstSongFixture>>, "chain">,
  like: PostManifest,
  count: number,
) {
  const { client, contents } = chain,
    wallet = createWalletClient({
      account: web2Publisher, chain: client.chain,
      transport: http(client.chain!.rpcUrls.default.http[0]),
    });
  let nonce = await client.getTransactionCount({ address: web2Publisher.address }),
    last: Hex | undefined;
  for (let index = 0; index < count; index++) {
    const postId = hashJson(["newer song", index]) as Hex,
      // Lyrics name their song, so each one brings its own.
      media = await Promise.all(like.media.map(async (file) => {
        if (file.role !== "lyrics") return file;
        const lyrics = JSON.parse(new TextDecoder().decode(contents.get(file.uri.slice(7))!)),
          text = new TextEncoder().encode(canonical({ ...lyrics, postId })),
          own = await preparePin(text, "application/json");
        contents.set(own.uri.slice(7), text);
        return { ...file, uri: own.uri, sha256: own.sha256, byteLength: text.length };
      })),
      post = { ...like, postId, title: `Newer song ${index}`, media },
      bytes = new TextEncoder().encode(canonical(post)),
      pin = await preparePin(bytes, "application/json");
    contents.set(pin.uri.slice(7), bytes);
    last = await wallet.writeContract({
      address: like.postsContract as Hex, abi: postsAbi, functionName: "publishRevision",
      args: [like.communityId as Hex, post.postId, 0n, BigInt(like.configurationRevision),
        like.authorId as Hex, 0, pin.sha256, pin.uri],
      nonce: nonce++, gas: 1_000_000n, gasPrice: 1_000_000n,
    });
  }
  assert.equal((await client.waitForTransactionReceipt({ hash: last! })).status, "success");
  await chain.rpc("anvil_mine", ["0x40", "0x0"]);
}
