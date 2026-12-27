import { createHash } from "node:crypto";
import type { triviaStore } from "../../../services/song-trivia-sqlite.ts";
import type { CommunityFeed } from "../src/api-contract.ts";
import type { hostContext, service } from "../src/media/community-song.fixtures.ts";

export type Published = Parameters<ReturnType<typeof triviaStore>["register"]>[0] & {
  publisherId: string; transactionHash: string;
};

// Single-post fixture. The existing song stand-in owns uploads and proofs.
// This transport adds its missing artist acknowledgement and keeps a digest
// of the actual reservation bytes, independently of any browser handover.
export function publicationService(server: ReturnType<typeof service>, context: ReturnType<typeof hostContext>,
                            register: (post: Published) => void) {
  let body = "", artist = "", submission = "", published = false;
  const transport: typeof fetch = async (input, init) => {
    const path = String(input);
    const upload = server.uploads.find(row => row.submissionId === submission);
    if (upload && init?.method === "PUT" && path === "/api/uploads/" + submission + "/artist") {
      if (upload.jobId) throw Error("Artist is sealed");
      artist = JSON.parse(String(init.body)).artist;
      return Response.json({ artist });
    }
    const response = await server.transport(input, init);
    if (!response.ok) return response;
    if (path === "/api/uploads" && init?.method === "POST") {
      const row = await response.clone().json() as { submissionId: string };
      submission = row.submissionId;
      body = String(init.body);
    } else if (upload?.jobId && path.startsWith("/api/jobs/")) {
      const job = await response.clone().json() as { jobId: string; postId: string; submissionId: string; phase: string };
      published = job.phase === "published" && job.jobId === upload.jobId &&
        job.postId === upload.postId && job.submissionId === submission;
    } else if (published && upload && path === "/api/public/posts/" + upload.postId + "/proof") {
      const proof = await response.clone().json() as {
        post: { postId: string; communityId: string; authorId: string }; transactionHash: string;
      };
      const feed = await (await server.transport("/api/feed")).json() as CommunityFeed;
      const listed = feed.posts.find(row => row.manifest.postId === upload.postId);
      if (!listed || !artist || !body || upload.title !== JSON.parse(body).title || feed.communityId !== context.owner.communityId ||
          proof.post.communityId !== feed.communityId || proof.post.postId !== upload.postId ||
          proof.post.authorId !== context.owner.authorId || listed.manifest.authorId !== proof.post.authorId ||
          listed.transactionHash !== proof.transactionHash) throw Error("Unverified fixture publication");
      register({
        communityId: feed.communityId, postId: upload.postId, submissionId: submission,
        postRevision: "0x" + createHash("sha256").update(body).digest("hex"),
        order: 1, title: upload.title, artist, publisherId: proof.post.authorId, transactionHash: proof.transactionHash,
      });
    }
    return response;
  };
  return { transport, body: () => body };
}
