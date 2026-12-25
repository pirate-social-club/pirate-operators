import { publicVideoRange } from "../../services/community-video-publication.ts";
import {
  noteMediaNotBefore,
  videoNotBeforeKey,
} from "../../services/media-cache-state.ts";
import type { MediaActor } from "./contracts.ts";
import type { CommunityMedia } from "../../services/community-media.ts";
import { requireMedia } from "./validation.ts";

export async function mediaPlayback(
  request: Request,
  service: CommunityMedia,
  id: string,
  actor: MediaActor | null,
) {
  requireMedia(
    request.method === "GET" || request.method === "HEAD",
    "method_not_allowed",
    405,
  );
  const { record, published } = await service.openPlayback(id, actor);
  requireMedia(record.renditionKey && record.rendition, "media_not_ready", 409);
  const size = record.rendition.bytes,
    // The digest of the rendition, so a changed clip never matches old bytes.
    etag = published && `"${record.rendition.sha256}"`,
    condition = etag && request.headers.get("if-range"),
    // A range of another version is answered with the whole of this one.
    range = condition && condition !== etag ? null : request.headers.get("range");
  let start = 0,
    end = size - 1,
    partial = false;
  const headers = new Headers({
    "content-type": "video/mp4",
    "accept-ranges": "bytes",
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
    "cross-origin-resource-policy": "same-origin",
    "referrer-policy": "no-referrer",
  });
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match || (!match[1] && !match[2]))
      return new Response(null, {
        status: 416,
        headers: {
          ...Object.fromEntries(headers),
          "content-range": `bytes */${size}`,
        },
      });
    start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
    end = match[1]
      ? match[2]
        ? Math.min(size - 1, Number(match[2]))
        : size - 1
      : size - 1;
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      start > end ||
      start >= size ||
      (!match[1] && Number(match[2]) === 0)
    ) {
      headers.set("content-range", `bytes */${size}`);
      return new Response(null, { status: 416, headers });
    }
    partial = true;
    headers.set("content-range", `bytes ${start}-${end}/${size}`);
  }
  headers.set("content-length", String(end - start + 1));
  const revalidate = async () => {
    if (record.purpose !== "private-review" && !record.publicationConsent)
      return;
    const fresh = await service.playbackRecord(id, actor);
    requireMedia(
      fresh.revision === record.revision &&
        fresh.renditionKey === record.renditionKey,
      "media_not_found",
      404,
    );
  };
  if (etag) {
    // A browser may keep a published clip, but asks before every use.
    headers.set("cache-control", "private, no-cache");
    headers.set("etag", etag);
    if (matches(request.headers.get("if-none-match"), etag)) {
      await revalidate();
      if (published) {
        await noteMediaNotBefore(
          service.ports.repository.db,
          videoNotBeforeKey(record.communityId, record.id),
          service.ports.now(),
        );
      }
      for (const name of ["content-type", "content-length", "content-range"]) headers.delete(name);
      return new Response(null, { status: 304, headers });
    }
  }
  if (published) {
    const resolved = await publicVideoRange(
      service,
      record,
      published,
      { start, end },
      request.method as "GET" | "HEAD",
    );
    try {
      await revalidate();
    } catch (error) {
      if (resolved.kind === "stream") {
        await resolved.body.cancel().catch(() => {});
      }
      throw error;
    }
    if (resolved.kind === "head") {
      return new Response(null, { status: partial ? 206 : 200, headers });
    }
    if (request.method === "GET") {
      await noteMediaNotBefore(
        service.ports.repository.db,
        videoNotBeforeKey(record.communityId, record.id),
        service.ports.now(),
      );
    }
    if (resolved.kind === "stream") {
      return new Response(resolved.body as unknown as BodyInit, {
        status: partial ? 206 : 200,
        headers,
      });
    }
    return new Response(
      request.method === "HEAD" ? null : resolved.bytes.slice(start, end + 1),
      { status: partial ? 206 : 200, headers },
    );
  }
  // HEAD also verifies object existence; original bytes never substitute.
  if (request.method === "HEAD") {
    requireMedia(
      await service.ports.bucket.head(record.renditionKey),
      "media_rendition_missing",
      503,
    );
    await revalidate();
    return new Response(null, { status: partial ? 206 : 200, headers });
  }
  const object = await service.ports.bucket.get(record.renditionKey, {
    range: { offset: start, length: end - start + 1 },
  });
  requireMedia(object, "media_rendition_missing", 503);
  try {
    await revalidate();
  } catch (error) {
    await object.body.cancel().catch(() => {});
    throw error;
  }
  return new Response(object.body, { status: partial ? 206 : 200, headers });
}

function matches(header: string | null, etag: string) {
  return !!header
    ?.split(",")
    .map((value) => value.trim().replace(/^W\//, ""))
    .some((value) => value === "*" || value === etag);
}
