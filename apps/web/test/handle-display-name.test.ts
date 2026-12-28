import assert from "node:assert/strict";
import test from "node:test";
import type {
  OwnerProfile,
  ProfileMutation,
  ProfileMutationReceipt,
  PublicProfile,
} from "../../../packages/community-profile/contracts.ts";
import { profileMutation } from "../../../packages/community-profile/validation.ts";
import { createHandleStep } from "../src/shell/handle-step.ts";
import { createProfileClient } from "../src/shell/profiles/client.ts";
import {
  createProfileController,
  type ProfileIdentity,
} from "../src/shell/profiles/controller.ts";
import { createHandleDisplayNameSync } from "../src/shell/profiles/handle-display-name.ts";
import { projectSongPosts } from "../src/shell/decentralized-adapter.ts";
import { fallbackUserName } from "../src/shell/fallback-name.ts";
import {
  fixtureClaim,
  fixtureMine,
  fixtureQuote,
  fixtureSuggestion,
} from "./pirate-names-fixtures.ts";

const origin = "https://community.example";
const communityId = "0x" + "2".repeat(64);
const authorId = "0x" + "1".repeat(64);
const savedAvatar = `/api/public/authors/${authorId}/media/avatar/${"a".repeat(64)}.png`;
const postId = "0x" + "9".repeat(64);

const flush = () => new Promise<void>((done) => setImmediate(done));

function createProfileServer(initial: Partial<PublicProfile> = {}) {
  let profile: PublicProfile = {
    schema: "pirate.community-profile/1",
    communityId,
    authorId,
    revision: initial.displayName ? 1 : 0,
    displayName: null,
    bio: null,
    avatarRef: null,
    coverRef: null,
    ...initial,
  };
  const receipts = new Map<string, ProfileMutationReceipt>();
  const writes: ProfileMutation[] = [];
  let ownerReads = 0;
  let failNextPutStatus: number | null = null;

  const fetcher: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input), origin);
    const method = init.method ?? "GET";
    if (url.pathname === "/api/profile/owner" && method === "GET") {
      ownerReads++;
      const owner: OwnerProfile = {
        schema: "pirate.community-profile-owner/1",
        communityId,
        accountId: "private-account-1",
        profile: { ...profile },
        capabilities: { metadata: true, publicMedia: true, handles: false },
      };
      return Response.json(owner);
    }
    if (url.pathname === "/api/profile/owner" && method === "PUT") {
      if (failNextPutStatus !== null) {
        const status = failNextPutStatus;
        failNextPutStatus = null;
        return Response.json({ error: "fixture_put_failed" }, { status });
      }
      const { fields: parsed, images } = profileMutation(
        JSON.parse(String(init.body)),
        origin,
      );
      assert.deepEqual(images, {});
      writes.push(parsed);
      const existing = receipts.get(parsed.mutationId);
      if (existing) return Response.json(existing);
      if (parsed.expectedRevision !== profile.revision) {
        return Response.json(
          { error: "profile_revision_conflict" },
          { status: 409 },
        );
      }
      const { returnHeld: _clearedHold, ...unheldProfile } = profile;
      profile = {
        ...unheldProfile,
        revision: profile.revision + 1,
        displayName: parsed.displayName,
        bio: parsed.bio,
        avatarRef: parsed.avatarRef,
        coverRef: parsed.coverRef,
      };
      const receipt: ProfileMutationReceipt = {
        schema: "pirate.community-profile-mutation/1",
        mutationId: parsed.mutationId,
        profile: { ...profile },
      };
      receipts.set(parsed.mutationId, receipt);
      return Response.json(receipt);
    }
    const receiptMatch = /^\/api\/profile\/owner\/mutations\/([^/]+)$/.exec(
      url.pathname,
    );
    if (receiptMatch && method === "GET") {
      return Response.json({
        schema: "pirate.community-profile-receipt-read/1",
        receipt: receipts.get(receiptMatch[1]!) ?? null,
      });
    }
    if (url.pathname === "/api/public/authors" && method === "GET") {
      const { returnHeld: _ownerOnly, ...publicProfile } = profile;
      return Response.json({
        schema: "pirate.community-profile-list/1",
        communityId,
        profiles: [publicProfile],
      });
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  };

  return {
    fetcher,
    writes,
    ownerReads: () => ownerReads,
    profile: () => ({ ...profile }),
    mutateRemotely(patch: Partial<PublicProfile>) {
      const next: PublicProfile = { ...profile, ...patch };
      if (!next.returnHeld) delete next.returnHeld;
      profile = next;
    },
    failNextPut(status: number) {
      failNextPutStatus = status;
    },
  };
}

function projectOwnerPost(authors: PublicProfile[]) {
  return projectSongPosts(
    {
      schema: "pirate.community-feed/1",
      communityId,
      posts: [
        {
          manifest: {
            schema: "pirate.community-post/3",
            postId,
            authorId,
            title: "First song",
            language: "en",
            rating: "general",
          },
          audioUrl: `/api/public/posts/${postId}/audio`,
          postUrl: `/#song-${postId}`,
          transactionHash: "0x" + "8".repeat(64),
        },
      ],
    },
    {
      communityId,
      rows: authors.map((row) => ({
        authorId: row.authorId,
        displayName: row.displayName ?? undefined,
        avatarRef: row.avatarRef ?? undefined,
        profileHref: `/#profile-${row.authorId}`,
      })),
    },
  )[0]!;
}

test("consumed .pirate claim writes empty profile displayName once, preserves bio/media, and shows handle on feed card", async () => {
  const server = createProfileServer({
    bio: "Owner bio",
    avatarRef: savedAvatar,
  });
  const client = createProfileClient(communityId, server.fetcher);
  const identity: ProfileIdentity = {
    authorId,
    csrf: "csrf-1",
    scopeKey: "csrf-1",
  };
  const controller = createProfileController({
    client,
    identity: () => identity,
    changed: () => {},
  });
  const ownerKey = JSON.stringify([communityId, authorId]);
  const handleStep = createHandleStep({
    owner: () => ownerKey,
    names: {
      mine: async () =>
        fixtureMine(fixtureClaim("quiet-harbor-4821", "consumed")),
      suggest: async () => fixtureSuggestion(),
      quote: async (label) => fixtureQuote(label),
      claim: async (label) => fixtureClaim(label, "consumed"),
      claimStatus: async () => fixtureClaim("quiet-harbor-4821", "consumed"),
    },
    newKey: () => "key-1",
    changed: () => {},
    offered: () => true,
    markOffered: () => {},
  });
  let syncedCount = 0;
  const syncer = createHandleDisplayNameSync({
    onSynced: () => {
      syncedCount++;
    },
  });

  try {
    await controller.load();
    handleStep.sync();
    await flush();

    // Before sync, /api/public/authors has displayName: null so feed falls back.
    const beforeAuthors = await client.authors(
      [authorId],
      new AbortController().signal,
    );
    assert.equal(beforeAuthors[0]?.displayName, null);
    assert.equal(
      projectOwnerPost(beforeAuthors).authorHandle,
      fallbackUserName(authorId),
    );

    const synced = await syncer.sync({
      communityId,
      identity,
      handleOwner: ownerKey,
      handle: handleStep.state(),
      profile: controller.state,
      controller,
    });
    assert.equal(synced, true);
    assert.equal(syncedCount, 1);
    assert.equal(server.writes.length, 1);
    assert.equal(server.writes[0]?.displayName, "quiet-harbor-4821.pirate");
    assert.equal(server.writes[0]?.bio, "Owner bio");
    assert.equal(server.writes[0]?.avatarRef, savedAvatar);
    assert.equal(server.writes[0]?.expectedRevision, 0);

    // After sync, /api/public/authors returns the handle and feed card renders it.
    const afterAuthors = await client.authors(
      [authorId],
      new AbortController().signal,
    );
    assert.equal(afterAuthors[0]?.displayName, "quiet-harbor-4821.pirate");
    assert.equal(
      projectOwnerPost(afterAuthors).authorHandle,
      "quiet-harbor-4821.pirate",
    );

    // Repeating sync in the same session or after a reload/later sign-in is idempotent.
    const repeatSameSession = await syncer.sync({
      communityId,
      identity,
      handleOwner: ownerKey,
      handle: handleStep.state(),
      profile: controller.state,
      controller,
    });
    assert.equal(repeatSameSession, false);
    assert.equal(server.writes.length, 1);

    const nextController = createProfileController({
      client,
      identity: () => ({ authorId, csrf: "csrf-2", scopeKey: "csrf-2" }),
      changed: () => {},
    });
    try {
      await nextController.load();
      const repeatLaterSignIn = await syncer.sync({
        communityId,
        identity: { authorId, csrf: "csrf-2", scopeKey: "csrf-2" },
        handleOwner: ownerKey,
        handle: handleStep.state(),
        profile: nextController.state,
        controller: nextController,
      });
      assert.equal(repeatLaterSignIn, false);
      assert.equal(server.writes.length, 1);
    } finally {
      nextController.dispose();
    }
  } finally {
    handleStep.dispose();
    controller.dispose();
  }
});

test("pre-existing displayName is never overwritten by a consumed .pirate claim", async () => {
  const server = createProfileServer({
    revision: 1,
    displayName: "Existing Alias",
  });
  const client = createProfileClient(communityId, server.fetcher);
  const identity: ProfileIdentity = {
    authorId,
    csrf: "csrf-1",
    scopeKey: "csrf-1",
  };
  const controller = createProfileController({
    client,
    identity: () => identity,
    changed: () => {},
  });
  const ownerKey = JSON.stringify([communityId, authorId]);
  const handleStep = createHandleStep({
    owner: () => ownerKey,
    names: {
      mine: async () => fixtureMine(fixtureClaim("tide-pool-1234", "consumed")),
      suggest: async () => fixtureSuggestion(),
      quote: async (label) => fixtureQuote(label),
      claim: async (label) => fixtureClaim(label, "consumed"),
      claimStatus: async () => fixtureClaim("tide-pool-1234", "consumed"),
    },
    newKey: () => "key-1",
    changed: () => {},
    offered: () => true,
    markOffered: () => {},
  });
  let syncedCount = 0;
  const syncer = createHandleDisplayNameSync({
    onSynced: () => {
      syncedCount++;
    },
  });

  try {
    await controller.load();
    handleStep.sync();
    await flush();

    const synced = await syncer.sync({
      communityId,
      identity,
      handleOwner: ownerKey,
      handle: handleStep.state(),
      profile: controller.state,
      controller,
    });
    assert.equal(synced, false);
    assert.equal(syncedCount, 0);
    assert.equal(server.writes.length, 0);
    assert.equal(server.profile().displayName, "Existing Alias");

    const authors = await client.authors(
      [authorId],
      new AbortController().signal,
    );
    assert.equal(projectOwnerPost(authors).authorHandle, "Existing Alias");
  } finally {
    handleStep.dispose();
    controller.dispose();
  }
});

test("expectedRevision conflict re-reads once and writes only if displayName is still empty", async () => {
  const server = createProfileServer();
  const client = createProfileClient(communityId, server.fetcher);
  const identity: ProfileIdentity = {
    authorId,
    csrf: "csrf-1",
    scopeKey: "csrf-1",
  };
  const controller = createProfileController({
    client,
    identity: () => identity,
    changed: () => {},
  });
  const ownerKey = JSON.stringify([communityId, authorId]);
  const handleStep = createHandleStep({
    owner: () => ownerKey,
    names: {
      mine: async () => fixtureMine(fixtureClaim("harbor-light-77", "consumed")),
      suggest: async () => fixtureSuggestion(),
      quote: async (label) => fixtureQuote(label),
      claim: async (label) => fixtureClaim(label, "consumed"),
      claimStatus: async () => fixtureClaim("harbor-light-77", "consumed"),
    },
    newKey: () => "key-1",
    changed: () => {},
    offered: () => true,
    markOffered: () => {},
  });
  let syncedCount = 0;
  const syncer = createHandleDisplayNameSync({
    onSynced: () => {
      syncedCount++;
    },
  });

  try {
    await controller.load();
    handleStep.sync();
    await flush();

    // Another client updates bio at revision 1 while leaving displayName null.
    server.mutateRemotely({ revision: 1, bio: "Bio from another tab" });

    const synced = await syncer.sync({
      communityId,
      identity,
      handleOwner: ownerKey,
      handle: handleStep.state(),
      profile: controller.state,
      controller,
    });
    assert.equal(synced, true);
    assert.equal(syncedCount, 1);
    assert.equal(server.ownerReads(), 2);
    assert.equal(server.writes.length, 2);
    assert.equal(server.writes[0]?.expectedRevision, 0);
    assert.equal(server.writes[1]?.expectedRevision, 1);
    assert.equal(server.writes[1]?.displayName, "harbor-light-77.pirate");
    assert.equal(server.writes[1]?.bio, "Bio from another tab");
    assert.equal(server.profile().displayName, "harbor-light-77.pirate");
    assert.equal(server.profile().bio, "Bio from another tab");
  } finally {
    handleStep.dispose();
    controller.dispose();
  }
});

test("expectedRevision conflict stops without a second write when displayName was already set elsewhere", async () => {
  const server = createProfileServer();
  const client = createProfileClient(communityId, server.fetcher);
  const identity: ProfileIdentity = {
    authorId,
    csrf: "csrf-1",
    scopeKey: "csrf-1",
  };
  const controller = createProfileController({
    client,
    identity: () => identity,
    changed: () => {},
  });
  const ownerKey = JSON.stringify([communityId, authorId]);
  const handleStep = createHandleStep({
    owner: () => ownerKey,
    names: {
      mine: async () => fixtureMine(fixtureClaim("harbor-light-77", "consumed")),
      suggest: async () => fixtureSuggestion(),
      quote: async (label) => fixtureQuote(label),
      claim: async (label) => fixtureClaim(label, "consumed"),
      claimStatus: async () => fixtureClaim("harbor-light-77", "consumed"),
    },
    newKey: () => "key-1",
    changed: () => {},
    offered: () => true,
    markOffered: () => {},
  });
  let syncedCount = 0;
  const syncer = createHandleDisplayNameSync({
    onSynced: () => {
      syncedCount++;
    },
  });

  try {
    await controller.load();
    handleStep.sync();
    await flush();

    // Another client set a custom displayName before our PUT arrived.
    server.mutateRemotely({ revision: 1, displayName: "Set Elsewhere" });

    const synced = await syncer.sync({
      communityId,
      identity,
      handleOwner: ownerKey,
      handle: handleStep.state(),
      profile: controller.state,
      controller,
    });
    assert.equal(synced, false);
    assert.equal(syncedCount, 0);
    assert.equal(server.ownerReads(), 2);
    assert.equal(server.writes.length, 1);
    assert.equal(server.profile().displayName, "Set Elsewhere");
  } finally {
    handleStep.dispose();
    controller.dispose();
  }
});

test("failed profile save does not report synced or loop, and a later sign-in backfills cleanly", async () => {
  const server = createProfileServer();
  server.failNextPut(409);
  const client = createProfileClient(communityId, server.fetcher);
  let identity: ProfileIdentity = {
    authorId,
    csrf: "csrf-1",
    scopeKey: "csrf-1",
  };
  const controller = createProfileController({
    client,
    identity: () => identity,
    changed: () => {},
  });
  const ownerKey = JSON.stringify([communityId, authorId]);
  const handleStep = createHandleStep({
    owner: () => ownerKey,
    names: {
      mine: async () => fixtureMine(fixtureClaim("harbor-light-77", "consumed")),
      suggest: async () => fixtureSuggestion(),
      quote: async (label) => fixtureQuote(label),
      claim: async (label) => fixtureClaim(label, "consumed"),
      claimStatus: async () => fixtureClaim("harbor-light-77", "consumed"),
    },
    newKey: () => "key-1",
    changed: () => {},
    offered: () => true,
    markOffered: () => {},
  });
  let syncedCount = 0;
  const syncer = createHandleDisplayNameSync({
    onSynced: () => {
      syncedCount++;
    },
  });

  try {
    await controller.load();
    handleStep.sync();
    await flush();

    // Server returned 409 without advancing revision: re-reads once and does not loop.
    const firstAttempt = await syncer.sync({
      communityId,
      identity,
      handleOwner: ownerKey,
      handle: handleStep.state(),
      profile: controller.state,
      controller,
    });
    assert.equal(firstAttempt, false);
    assert.equal(syncedCount, 0);
    assert.equal(server.ownerReads(), 2);
    assert.equal(server.profile().displayName, null);

    // Same session does not loop on repeated calls.
    const sameSessionRetry = await syncer.sync({
      communityId,
      identity,
      handleOwner: ownerKey,
      handle: handleStep.state(),
      profile: controller.state,
      controller,
    });
    assert.equal(sameSessionRetry, false);
    assert.equal(server.ownerReads(), 2);

    // Later sign-in gets a new session CSRF and backfills the empty profile.
    identity = { authorId, csrf: "csrf-2", scopeKey: "csrf-2" };
    controller.sync();
    await controller.load();
    const secondSignIn = await syncer.sync({
      communityId,
      identity,
      handleOwner: ownerKey,
      handle: handleStep.state(),
      profile: controller.state,
      controller,
    });
    assert.equal(secondSignIn, true);
    assert.equal(syncedCount, 1);
    assert.equal(server.profile().displayName, "harbor-light-77.pirate");
  } finally {
    handleStep.dispose();
    controller.dispose();
  }
});

test("returned held profile skips automatic .pirate backfill on sign-in and preserves held fields", async () => {
  const server = createProfileServer({
    revision: 1,
    displayName: null,
    bio: null,
    avatarRef: null,
    coverRef: null,
    returnHeld: true,
  });
  const client = createProfileClient(communityId, server.fetcher);
  let identity: ProfileIdentity = {
    authorId,
    csrf: "csrf-1",
    scopeKey: "csrf-1",
  };
  const controller = createProfileController({
    client,
    identity: () => identity,
    changed: () => {},
  });
  const ownerKey = JSON.stringify([communityId, authorId]);
  const handleStep = createHandleStep({
    owner: () => ownerKey,
    names: {
      mine: async () =>
        fixtureMine(fixtureClaim("quiet-harbor-4821", "consumed")),
      suggest: async () => fixtureSuggestion(),
      quote: async (label) => fixtureQuote(label),
      claim: async (label) => fixtureClaim(label, "consumed"),
      claimStatus: async () => fixtureClaim("quiet-harbor-4821", "consumed"),
    },
    newKey: () => "key-1",
    changed: () => {},
    offered: () => true,
    markOffered: () => {},
  });
  let syncedCount = 0;
  const syncer = createHandleDisplayNameSync({
    onSynced: () => {
      syncedCount++;
    },
  });

  try {
    await controller.load();
    handleStep.sync();
    await flush();

    const loadedView = controller.state.view;
    if (loadedView.kind !== "ready") assert.fail("expected ready owner view");
    assert.equal(loadedView.owner.profile.returnHeld, true);

    // Sign-in while held must not issue a profile write or publish the handle.
    const synced = await syncer.sync({
      communityId,
      identity,
      handleOwner: ownerKey,
      handle: handleStep.state(),
      profile: controller.state,
      controller,
    });
    assert.equal(synced, false);
    assert.equal(syncedCount, 0);
    assert.equal(server.writes.length, 0);
    assert.equal(server.profile().revision, 1);
    assert.equal(server.profile().returnHeld, true);

    // A later sign-in with a new session CSRF while still held also issues zero writes.
    identity = { authorId, csrf: "csrf-2", scopeKey: "csrf-2" };
    controller.sync();
    await controller.load();
    const secondSignInHeld = await syncer.sync({
      communityId,
      identity,
      handleOwner: ownerKey,
      handle: handleStep.state(),
      profile: controller.state,
      controller,
    });
    assert.equal(secondSignInHeld, false);
    assert.equal(syncedCount, 0);
    assert.equal(server.writes.length, 0);
    assert.equal(server.profile().returnHeld, true);

    const publicAuthors = await client.authors(
      [authorId],
      new AbortController().signal,
    );
    assert.equal(publicAuthors[0]?.displayName, null);
    assert.equal(Object.hasOwn(publicAuthors[0]!, "returnHeld"), false);
    assert.equal(
      projectOwnerPost(publicAuthors).authorHandle,
      fallbackUserName(authorId),
    );

    // An explicit same-session save that leaves displayName blank clears the hold
    // without triggering automatic handle backfill over the member's choice.
    await controller.save({
      displayName: null,
      bio: "Fresh consented bio",
      avatarRef: null,
      coverRef: null,
    });
    assert.equal(server.writes.length, 1);
    assert.equal(server.profile().revision, 2);
    assert.equal(server.profile().displayName, null);
    assert.equal(server.profile().bio, "Fresh consented bio");
    assert.equal(Object.hasOwn(server.profile(), "returnHeld"), false);

    const afterExplicitBlank = await syncer.sync({
      communityId,
      identity,
      handleOwner: ownerKey,
      handle: handleStep.state(),
      profile: controller.state,
      controller,
    });
    assert.equal(afterExplicitBlank, false);
    assert.equal(syncedCount, 0);
    assert.equal(server.writes.length, 1);
    assert.equal(server.profile().displayName, null);
    assert.equal(server.profile().bio, "Fresh consented bio");
  } finally {
    handleStep.dispose();
    controller.dispose();
  }
});

test("expectedRevision conflict reload into a held profile stops without a second write", async () => {
  const server = createProfileServer();
  const client = createProfileClient(communityId, server.fetcher);
  const identity: ProfileIdentity = {
    authorId,
    csrf: "csrf-1",
    scopeKey: "csrf-1",
  };
  const controller = createProfileController({
    client,
    identity: () => identity,
    changed: () => {},
  });
  const ownerKey = JSON.stringify([communityId, authorId]);
  const handleStep = createHandleStep({
    owner: () => ownerKey,
    names: {
      mine: async () => fixtureMine(fixtureClaim("harbor-light-77", "consumed")),
      suggest: async () => fixtureSuggestion(),
      quote: async (label) => fixtureQuote(label),
      claim: async (label) => fixtureClaim(label, "consumed"),
      claimStatus: async () => fixtureClaim("harbor-light-77", "consumed"),
    },
    newKey: () => "key-1",
    changed: () => {},
    offered: () => true,
    markOffered: () => {},
  });
  let syncedCount = 0;
  const syncer = createHandleDisplayNameSync({
    onSynced: () => {
      syncedCount++;
    },
  });

  try {
    await controller.load();
    handleStep.sync();
    await flush();

    // Server transitioned to a held revision before our PUT arrived.
    server.mutateRemotely({
      revision: 1,
      displayName: null,
      bio: null,
      returnHeld: true,
    });

    const synced = await syncer.sync({
      communityId,
      identity,
      handleOwner: ownerKey,
      handle: handleStep.state(),
      profile: controller.state,
      controller,
    });
    assert.equal(synced, false);
    assert.equal(syncedCount, 0);
    assert.equal(server.ownerReads(), 2);
    assert.equal(server.writes.length, 1);
    assert.equal(server.profile().revision, 1);
    assert.equal(server.profile().displayName, null);
    assert.equal(server.profile().returnHeld, true);
  } finally {
    handleStep.dispose();
    controller.dispose();
  }
});

test("explicit consented save replaces a held profile and operator revalidation preserves restored text on sign-in", async () => {
  const server = createProfileServer({
    revision: 1,
    displayName: null,
    bio: null,
    returnHeld: true,
  });
  const client = createProfileClient(communityId, server.fetcher);
  let identity: ProfileIdentity = {
    authorId,
    csrf: "csrf-1",
    scopeKey: "csrf-1",
  };
  const controller = createProfileController({
    client,
    identity: () => identity,
    changed: () => {},
  });
  const ownerKey = JSON.stringify([communityId, authorId]);
  const handleStep = createHandleStep({
    owner: () => ownerKey,
    names: {
      mine: async () => fixtureMine(fixtureClaim("tide-pool-1234", "consumed")),
      suggest: async () => fixtureSuggestion(),
      quote: async (label) => fixtureQuote(label),
      claim: async (label) => fixtureClaim(label, "consumed"),
      claimStatus: async () => fixtureClaim("tide-pool-1234", "consumed"),
    },
    newKey: () => "key-1",
    changed: () => {},
    offered: () => true,
    markOffered: () => {},
  });
  let syncedCount = 0;
  const syncer = createHandleDisplayNameSync({
    onSynced: () => {
      syncedCount++;
    },
  });

  try {
    await controller.load();
    handleStep.sync();
    await flush();

    // Automatic backfill refuses while held.
    assert.equal(
      await syncer.sync({
        communityId,
        identity,
        handleOwner: ownerKey,
        handle: handleStep.state(),
        profile: controller.state,
        controller,
      }),
      false,
    );
    assert.equal(server.writes.length, 0);

    // Operator revalidation restores the original displayName and removes returnHeld.
    server.mutateRemotely({
      displayName: "Restored Alias",
      bio: "Restored bio",
      returnHeld: undefined,
    });
    identity = { authorId, csrf: "csrf-2", scopeKey: "csrf-2" };
    controller.sync();
    await controller.load();

    assert.equal(
      await syncer.sync({
        communityId,
        identity,
        handleOwner: ownerKey,
        handle: handleStep.state(),
        profile: controller.state,
        controller,
      }),
      false,
    );
    assert.equal(syncedCount, 0);
    assert.equal(server.writes.length, 0);
    assert.equal(server.profile().displayName, "Restored Alias");
    assert.equal(server.profile().bio, "Restored bio");

    // Re-held after another return: explicit user save still works with fresh consent.
    server.mutateRemotely({
      displayName: null,
      bio: null,
      returnHeld: true,
    });
    await controller.load();
    await controller.save({
      displayName: "Fresh Explicit Name",
      bio: "Fresh bio",
      avatarRef: null,
      coverRef: null,
    });
    assert.equal(server.writes.length, 1);
    assert.equal(server.profile().revision, 2);
    assert.equal(server.profile().displayName, "Fresh Explicit Name");
    assert.equal(Object.hasOwn(server.profile(), "returnHeld"), false);
  } finally {
    handleStep.dispose();
    controller.dispose();
  }
});
