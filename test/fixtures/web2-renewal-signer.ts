import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createManagedKeyClient,
  startManagedKeyAgent,
} from "../../deploy/linux/managed-key-channel.ts";
import {
  verifyRecord,
  type SignedRecord,
} from "../../deploy/linux/installed-records.ts";
import type { Web2PublishingActivation } from "../../packages/community/web2-publishing-activation.ts";
import type { activatedHost } from "./web2-renewal-observation.ts";

// Disposable issuer, with exactly the original plan's activation admission.
export async function signRenewal(
  installed: Pick<
    Awaited<ReturnType<typeof activatedHost>>,
    "dir" | "root" | "f"
  > & {
    inputs: Pick<
      Awaited<ReturnType<typeof activatedHost>>["inputs"],
      "trust" | "lease"
    >;
  },
  body: Web2PublishingActivation,
) {
  const { inputs, dir, root, f } = installed;
  const { lease, trust } = inputs;
  const scratch = await mkdtemp(join(tmpdir(), "rs-"));
  const authenticationKey = randomBytes(32);
  const directory = join(scratch, "agent"),
    web2SigningDirectory = join(scratch, "handoff");
  const signingKeyFile = join(directory, "issuer");
  const common = {
    lease,
    installationId: lease.installationId,
    authenticationKey,
    socket: join(directory, "channel"),
  };
  try {
    for (const path of [directory, web2SigningDirectory])
      await mkdir(path, { mode: 0o700 });
    await f.host.provisionFixtureSigner(signingKeyFile);
    const agent = await startManagedKeyAgent({
      ...common,
      directory,
      keys: [],
      signingKeyFile,
      trust,
      capturedRoots: [root],
      permittedProfileDigests: new Set(),
      web2Signing: {
        directory: web2SigningDirectory,
        admissions: [
          {
            purpose: "publishing-activation",
            generation: 1,
            installPlanFile: join(dir, "web2-original.json"),
          },
        ],
      },
    });
    try {
      const channel = await createManagedKeyClient({
        ...common,
        web2SigningDirectory,
      });
      try {
        authenticationKey.fill(0);
        const request = {
          purpose: "publishing-activation" as const,
          body,
          generation: body.generation,
        };
        await assert.rejects(
          channel.signWeb2Record({ ...request, generation: 2 }),
        );
        await assert.rejects(
          channel.signWeb2Record({
            ...request,
            body: { ...body, planId: "different-plan" },
          }),
        );
        const records = async () =>
          (await readdir(web2SigningDirectory)).filter((x) =>
            x.startsWith("web2-signed-"),
          );
        assert.equal((await records()).length, 0);
        const signed = (await channel.signWeb2Record(
          request,
        )) as SignedRecord<Web2PublishingActivation>;
        assert.deepEqual(verifyRecord(signed, trust), body);
        assert.equal((await records()).length, 1);
        return signed;
      } finally {
        channel.dispose();
      }
    } finally {
      await agent.close();
    }
  } finally {
    authenticationKey.fill(0);
    await rm(scratch, { recursive: true, force: true });
  }
}
