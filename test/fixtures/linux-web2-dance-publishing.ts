// Offline installed Dance publishing, adapted from the packaged publishing overlay.
// Only managed grant admission and the external Filebase endpoints are simulated.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { bytesToHex, type Address, type Hex, type LocalAccount } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { openCommunityMediaVault } from "../../deploy/linux/community-media-bootstrap.ts";
import type { CommunityPackageStorage } from "../../deploy/linux/community-release-bootstrap.ts";
import type { LinuxWeb2Draft } from "../../packages/community-setup/linux-web2-profile.ts";
import { hashJson, hashText } from "../../packages/community/common.ts";
import { preparePin } from "../../packages/community/ipfs.ts";
import {
  web2PrivatePracticeRevisionBinding,
  type Web2PrivatePracticePolicySelection,
} from "../../deploy/linux/web2-private-practice-release.ts";
import { configuredGrantSelection } from "../../deploy/linux/web2-publishing-attachment.ts";
import type {
  GrantAttachmentObservation,
  ManagedOwnerGrantPort,
  ConfiguredGrantSelection,
  OwnerGrantScope,
  PublisherProofSigner,
} from "../../deploy/linux/web2-operator-inputs.ts";
import type { Web2RuntimeBindingInputs } from "../../deploy/linux/web2-runtime-binding.ts";
import { createWeb2PublishingSetup } from "../../apps/community-wizard/server/web2-publishing-setup.ts";
import { ownerAuthorizationTypedData } from "../../packages/community/owner-authorization-typed-data.ts";
import {
  ownerGrantDigest,
  validateOwnerGrant,
} from "../../packages/release/owner-grant.ts";

function danceGrantPort(): ManagedOwnerGrantPort {
  const grantValidFrom = Math.floor(Date.now() / 1000) - 60;
  const grantExpiresAt = grantValidFrom + 7200;
  // One disposable managed grant. Reject any change of selection during rechecks.
  let selected: ConfiguredGrantSelection | undefined;
  let attached = false;
  const observe = async (
    selectionDigest: Hex,
  ): Promise<GrantAttachmentObservation> => {
    assert.ok(selected && selected.selectionDigest === selectionDigest);
    return {
      selectionDigest,
      grantDigest: selected.grant.sha256,
      admissionReference: selected.admissionReference,
      state: attached ? "attached" : "absent",
    };
  };
  return {
    async prepare(scope: OwnerGrantScope) {
      const draftGrant = {
        schema: "pirate.owner-publishing-grant/1" as const,
        sha256: "0x" + "00".repeat(32),
        communityId: scope.communityId,
        communityOrigin: scope.origin,
        ownerWallet: scope.ownerWallet,
        policy: scope.policy,
        destination: {
          chainId: scope.chainId,
          postsContract: scope.postsContract,
          publisher: scope.publisher,
        },
        validFrom: grantValidFrom,
        expiresAt: grantExpiresAt,
        limits: {
          songs: 3,
          pinAdds: 20,
          pinBytes: String(128 * 1024 * 1024),
          recognitionRequests: 12,
          postFeeWei: "100000000000000",
        },
      };
      const grant = validateOwnerGrant({
        ...draftGrant,
        sha256: ownerGrantDigest(draftGrant),
      });
      const admissionReference = `local-fixture-grant:${grant.sha256.slice(2, 18)}`;
      const body = {
        schema: "pirate.web2-configured-owner-grant/1" as const,
        scope,
        grant,
        admissionReference,
      };
      const selection = configuredGrantSelection(
        { ...body, selectionDigest: hashJson(body) },
        scope,
      );

      if (selected)
        assert.equal(selection.selectionDigest, selected.selectionDigest);
      selected = selection;
      return selection;
    },
    reconcile: observe,
    async attach(digest) {
      await observe(digest);
      attached = true;
      return observe(digest);
    },
  };
}

export async function attachDancePublishing(input: {
  directory: string;
  installationId: string;
  chain: Web2RuntimeBindingInputs["chain"];
  policy: Web2PrivatePracticePolicySelection;
  draft: LinuxWeb2Draft;
  controller: Pick<LocalAccount, "address" | "signTypedData">;
  storage: CommunityPackageStorage;
}) {
  const {
    directory: wizardStateDir,
    installationId,
    chain: binderChain,
    policy: privatePracticePolicy,
    draft: boundDraft,
    controller: controllerAccount,
    storage,
  } = input;
  const { reference, generation } = storage.publisherKey;
  const publisher: PublisherProofSigner = {
    async selected() {
      return storage.channel.withKey(reference, generation, async (key) => {
        const address = privateKeyToAccount(
          bytesToHex(key),
        ).address.toLowerCase() as Address;
        assert.equal(address, boundDraft.configuration.publisher);
        return {
          address,
          custodyBindingDigest: hashJson({
            installationId,
            publisher: address,
            keyReference: reference,
            generation,
          }),
        };
      });
    },
    signEnrollment: async () => {
      throw new Error("unused_in_post_registration_fixture");
    },
  };

  const grants = danceGrantPort();
  const publishingSetup = await createWeb2PublishingSetup(wizardStateDir, {
    hostInstallationId: installationId,
    publisher,
    publishing: {
      chain: binderChain,
      grants,
      resolvePrivatePracticeRevision: async () =>
        web2PrivatePracticeRevisionBinding(privatePracticePolicy),
    },
    now: () => Math.floor(Date.now() / 1000),
  });
  await publishingSetup.act(
    "publishing-prepare",
    {
      ownerWallet: controllerAccount.address.toLowerCase(),
      rolesReviewed: true,
    },
    boundDraft,
  );
  const preparedSnapshot = publishingSetup.snapshot();
  assert.ok(preparedSnapshot, "publishing_prepare_snapshot_missing");
  const ownerAuthSignature = await controllerAccount.signTypedData(
    ownerAuthorizationTypedData(
      preparedSnapshot.authorization,
      boundDraft.configuration,
    ),
  );
  await publishingSetup.act(
    "publishing-authorize",
    {
      signature: ownerAuthSignature,
      requestDigest: preparedSnapshot.requestDigest,
      reviewed: true,
    },
    boundDraft,
  );
  await publishingSetup.act("publishing-attach", {}, boundDraft);
  assert.equal(
    publishingSetup.snapshot()?.attached,
    true,
    "publishing_attachment_not_attached",
  );

  const attachment = await publishingSetup.attachment(boundDraft);
  return {
    publishing: {
      directory: wizardStateDir,
      grants,
      publisher,
    },
    attachmentDigest: attachment.digest,
  };
}

// A paired installation supplies its generated fixture credential through
// the real Wizard. Preconfigured mounted installations save it here.
export async function provisionDanceStorage(
  stateRoot: string | null,
  lease: Web2RuntimeBindingInputs["lease"],
  channel: CommunityPackageStorage["channel"],
  ipfsDocs: Map<string, Uint8Array>,
) {
  const token = randomUUID();
  const pins = new Set<string>();
  const send = async (request: Request) => {
    const url = new URL(request.url);
    if (url.origin === "https://rpc.filebase.io") {
      if (request.headers.get("authorization") !== "Bearer " + token)
        return new Response(null, { status: 401 });
      const arg = url.searchParams.get("arg");
      if (url.pathname === "/api/v0/pin/ls") {
        if (arg && !pins.has(arg))
          return Response.json(
            {
              Type: "error",
              Code: 0,
              Message: `path '/ipfs/${arg}' is not pinned`,
            },
            { status: 500 },
          );
        const keys = Object.fromEntries(
          Array.from(arg ? [arg] : pins, (cid) => [cid, { Type: "recursive" }]),
        );
        return Response.json({ Keys: keys });
      }
      if (url.pathname === "/api/v0/add") {
        const file = (await request.formData()).get("file");
        assert.ok(file instanceof File);
        const bytes = new Uint8Array(await file.arrayBuffer());
        const pin = await preparePin(
          bytes,
          file.type === "application/json" ? "application/json" : "video/mp4",
        );
        const cid = pin.uri.slice("ipfs://".length);
        pins.add(cid);
        ipfsDocs.set(cid, bytes);
        return Response.json({ Hash: cid });
      }
      if (url.pathname === "/api/v0/pin/rm" && arg && pins.delete(arg)) {
        ipfsDocs.delete(arg);
        return Response.json({ Pins: [arg] });
      }
    } else if (
      [
        "https://gateway.pinata.cloud",
        "https://ipfs.filebase.io",
        "https://ipfs.test",
      ].includes(url.origin)
    ) {
      assert.equal(request.headers.has("authorization"), false);
      const bytes = ipfsDocs.get(url.pathname.replace(/^\/ipfs\//, ""));
      if (bytes) return new Response(Buffer.from(bytes));
    }
    return new Response(null, { status: 404 });
  };
  const media = { channel, keyRef: "community-media", keyGeneration: 1, send };
  if (stateRoot !== null) {
    const vault = await openCommunityMediaVault({
      ...media,
      stateRoot,
      lease,
      installationId: lease.installationId,
    });
    try {
      const saved = await vault.checkAndSave({
        requestId: hashText("dance-media-vault-save").slice(2),
        token,
        baseGeneration: null,
      });
      assert.equal(saved.state, "saved");
    } finally {
      vault.dispose();
    }
  }
  return {
    fixtureCredential: token,
    storageInputs: {
      ...media,
      publisherKey: { reference: "community-publisher", generation: 1 },
    },
    pinnedBytes(uri: string) {
      const cid = uri.slice("ipfs://".length);
      return pins.has(cid) ? ipfsDocs.get(cid) : undefined;
    },
  };
}
