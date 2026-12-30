import {
  accountSession,
  authenticatedWrite,
  type AuthContext,
} from "../packages/community/accounts.ts";
import {
  bytes32,
  CommunityError,
  insist,
  jsonBody,
} from "../packages/community/common.ts";
import { accountBlock, blockedAccounts, memberVideosSwitch } from "./community-account-block.ts";
import { removeProfileMedia } from "./community-profile-removal.ts";
import type { MediaRoom } from "../packages/community-media/room.ts";
import type { PublicSongView } from "../packages/community/application-api.ts";
import {
  readProfileImage,
  saveProfile,
} from "../packages/community-profile/media.ts";
import { CommunityProfileStore } from "../packages/community-profile/store.ts";
import {
  mediaPath,
  profileBodyLimit,
  mutationId,
  profileMutation,
} from "../packages/community-profile/validation.ts";

export interface CommunityProfilePorts {
  db: D1Database;
  context: AuthContext;
  /** The author's songs from the canonical public producer; no private DB/journal
   * fallback. `page` gets all of them, newest first, and picks the ones to show. */
  publicPosts: (
    authorId: string,
    page: (
      songs: readonly { postId: string; transactionHash: string }[],
    ) => Promise<readonly string[]>,
  ) => Promise<{
    communityId: string;
    posts: readonly PublicSongView[];
  }>;
  freshController?: () => Promise<string>;
  /** The wallets that run the community's prizes and its Lives. */
  unblockable?: () => Promise<readonly string[]>;
  media?: R2Bucket;
  /** What uploads may still take of this server's disk. */
  room?: MediaRoom;
  now?: () => number;
}
/** Exact-base HTTP mount is coordinator-owned. Public DTOs are allowlisted. */
export async function communityProfilesApi(
  request: Request,
  ports: CommunityProfilePorts,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (
    !url.pathname.startsWith("/api/profile/") &&
    !url.pathname.startsWith("/api/public/authors")
  )
    return null;
  const privateRoute = url.pathname.startsWith("/api/profile/");
  let publicListCors = false;
  const reply = (body: unknown, status = 200) => {
    const responseHeaders = new Headers({
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    if (privateRoute) responseHeaders.set("vary", "Cookie");
    else if (publicListCors)
      responseHeaders.set("access-control-allow-origin", "*");
    return Response.json(body, { status, headers: responseHeaders });
  };
  try {
    insist(
      url.origin === ports.context.origin && url.protocol === "https:",
      "wrong_host",
      403,
    );
    publicListCors =
      !privateRoute &&
      request.method === "GET" &&
      url.pathname === "/api/public/authors";
    insist(url.search.length <= 4096, "invalid_profile_query");
    const store = new CommunityProfileStore(ports.db, ports.context);
    await store.assertContext();
    const now = (ports.now ?? Date.now)();
    if (privateRoute) {
      const site = request.headers.get("sec-fetch-site");
      insist(
        site === null || site === "same-origin" || site === "none",
        "cross_site_profile",
        403,
      );
      const origin = request.headers.get("origin");
      insist(
        origin === null || origin === ports.context.origin,
        "wrong_origin",
        403,
      );
      insist(!url.search, "invalid_profile_query");
      if (url.pathname === "/api/profile/operator/remove-media") {
        insist(request.method === "POST", "method_not_allowed", 405);
        return reply(await removeProfileMedia(request, ports));
      }
      if (url.pathname === "/api/profile/operator/blocked")
        return reply(await blockedAccounts(request, ports));
      if (url.pathname === "/api/profile/operator/member-videos")
        return reply(await memberVideosSwitch(request, ports));
      const blockPath = /^\/api\/profile\/operator\/block\/(0x[0-9a-f]{64})$/.exec(
        url.pathname,
      );
      if (blockPath)
        return reply(await accountBlock(request, ports, bytes32(blockPath[1])));
      const ownerPath = url.pathname === "/api/profile/owner";
      const receiptPath = /^\/api\/profile\/owner\/mutations\/([^/]+)$/.exec(
        url.pathname,
      );
      insist(ownerPath || receiptPath, "profile_route_not_found", 404);
      if (ownerPath && request.method === "PUT") {
        const session = await authenticatedWrite(
          request,
          ports.db,
          ports.context,
        );
        const body = profileMutation(
          await jsonBody(request, profileBodyLimit),
          ports.context.origin,
        );
        return reply(
          await saveProfile(
            store,
            session,
            body,
            ports.media,
            ports.now ?? Date.now,
            ports.room,
          ),
        );
      }
      insist(request.method === "GET", "method_not_allowed", 405);
      const session = await accountSession(
        request,
        ports.db,
        ports.context,
        now,
      );
      if (receiptPath) {
        const receipt = await store.receipt(
          session,
          mutationId(receiptPath[1]),
        );
        return reply({
          schema: "pirate.community-profile-receipt-read/1",
          receipt,
        });
      }
      return reply({
        schema: "pirate.community-profile-owner/1",
        communityId: ports.context.communityId,
        accountId: session.account_id,
        profile: await store.owner(session),
        capabilities: {
          metadata: true,
          publicMedia: !!ports.media,
          handles: false,
        },
      });
    }
    insist(request.method === "GET", "method_not_allowed", 405);
    if (url.pathname === "/api/public/authors") {
      insist(
        [...url.searchParams.keys()].every((key) => key === "ids") &&
          url.searchParams.getAll("ids").length === 1,
        "invalid_profile_query",
      );
      const ids = url.searchParams.get("ids")!.split(",");
      insist(
        ids.length > 0 && ids.length <= 32 && new Set(ids).size === ids.length,
        "invalid_profile_authors",
      );
      const profiles = [];
      for (const author of ids) {
        bytes32(author);
        try {
          profiles.push(await store.public(author));
        } catch (error) {
          if (!(error instanceof CommunityError && error.status === 404))
            throw error;
        }
      }
      return reply({
        schema: "pirate.community-profile-list/1",
        communityId: ports.context.communityId,
        profiles,
      });
    }
    const media = mediaPath.exec(url.pathname);
    if (media) {
      insist(!url.search, "invalid_profile_query");
      const profile = await store.public(bytes32(media[1]));
      const ref = media[2] === "avatar" ? profile.avatarRef : profile.coverRef;
      insist(ref === url.pathname, "profile_media_not_found", 404);
      insist(ports.media, "profile_media_unavailable", 503);
      const png = await readProfileImage(
        ports.media,
        ports.context.communityId,
        ref,
      );
      insist(png, "profile_media_unavailable", 503);
      return new Response(png, {
        headers: {
          "content-type": "image/png",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
      });
    }
    const match =
      /^\/api\/public\/authors\/(0x[0-9a-f]{64})(\/activity)?$/.exec(
        url.pathname,
      );
    insist(match, "profile_route_not_found", 404);
    const profile = await store.public(bytes32(match[1]));
    if (!match[2]) {
      insist(!url.search, "invalid_profile_query");
      return reply(profile);
    }
    insist(
      [...url.searchParams.keys()].every(
        (key) => key === "limit" || key === "cursor",
      ) &&
        url.searchParams.getAll("limit").length <= 1 &&
        url.searchParams.getAll("cursor").length <= 1,
      "invalid_profile_query",
    );
    const rawLimit = url.searchParams.get("limit") ?? "20";
    insist(/^(?:[1-9]|1[0-9]|20)$/.test(rawLimit), "invalid_profile_limit");
    let chosen: readonly string[] = [],
      nextCursor: string | null = null;
    const catalogue = await ports.publicPosts(profile.authorId, async (songs) => {
      const page = await store.page(
        profile.authorId,
        songs,
        Number(rawLimit),
        url.searchParams.get("cursor"),
        profile.revision,
        now,
      );
      nextCursor = page.nextCursor;
      return (chosen = page.items.map((song) => song.postId));
    });
    insist(
      catalogue.communityId === ports.context.communityId,
      "profile_public_catalogue_unavailable",
      503,
    );
    const records = catalogue.posts;
    insist(
      new Set(records.map((post) => post.manifest.postId)).size ===
          records.length &&
        records.every(
          (post) =>
            post.manifest.authorId === profile.authorId &&
            chosen.includes(post.manifest.postId),
        ),
      "profile_public_catalogue_unavailable",
      503,
    );
    const items = records.map((post) => {
      const { manifest } = post;
      bytes32(manifest.authorId);
      insist(
        post.audioUrl === `/api/public/posts/${manifest.postId}/audio` &&
          post.postUrl === `/#song-${manifest.postId}`,
        "profile_public_catalogue_unavailable",
        503,
      );
      // Never spread a producer record into a public response: private additions
      // in a future adapter must not silently cross the public boundary.
      return {
        manifest: {
          schema: manifest.schema,
          postId: manifest.postId,
          authorId: manifest.authorId,
          title: manifest.title,
          language: manifest.language,
          rating: manifest.rating,
          ...(manifest.publishedAt ? { publishedAt: manifest.publishedAt } : {}),
        },
        audioUrl: post.audioUrl,
        ...(post.artist ? { artist: post.artist } : {}),
        postUrl: post.postUrl,
        transactionHash: post.transactionHash,
        ...(post.lyricsText !== undefined
          ? { lyricsText: post.lyricsText }
          : {}),
      };
    });
    return reply({
      schema: "pirate.community-profile-activity/1",
      communityId: ports.context.communityId,
      authorId: profile.authorId,
      profile,
      items,
      nextCursor,
      window: "current-public-catalogue",
    });
  } catch (error) {
    if (error instanceof CommunityError)
      return reply({ error: error.code }, error.status);
    return reply({ error: "profile_unavailable" }, 503);
  }
}
