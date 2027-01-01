import { AssertionError } from "node:assert";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { SetupError } from "./model.ts";
import type { Setup } from "./setup.ts";
import type { LinuxSetup } from "./linux-setup.ts";
import type { Web2Setup } from "./web2-setup.ts";
import type { Web2UpgradeApprovalView } from "../../../deploy/linux/web2-upgrade-approval-view.ts";
import type { HostNamesView } from "../../../packages/community-setup/host-names.ts";
import { operatorRequestOrigin } from "../../../deploy/linux/operator-forwarding.ts";
import { KeyServiceRefused, refusalText } from "../../../deploy/linux/key-service-refusal.ts";
import { CommunityError } from "../../../packages/community/common.ts";
import { STATE_WRITER_CODE, stateWriterMessage } from "../../../packages/community-setup/state-writer-conflicts.ts";
import { LinuxInputError } from "../../../packages/community-setup/shared-linux-profile.ts";

async function body(req: IncomingMessage, limit = 24_576) {
  if (req.headers["content-type"] !== "application/json")
    throw new SetupError("Use application/json.", 415);
  if (Number(req.headers["content-length"] ?? 0) > limit)
    throw new SetupError("Request too large.", 413);
  const chunks: Buffer[] = [];
  let length = 0;
  const timer = setTimeout(
    () => req.destroy(new SetupError("Request timed out.", 408)),
    30_000,
  );
  try {
    for await (const chunk of req) {
      length += chunk.length;
      if (length > limit) throw new SetupError("Request too large.", 413);
      chunks.push(chunk);
    }
  } finally {
    clearTimeout(timer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new SetupError("Invalid JSON.");
  }
}
export function createWizardServer(
  setup: Setup | undefined,
  dist: string,
  capabilities: {
    infisical: boolean;
    cloudflare: boolean;
    stateProtection?: boolean;
  },
  integrations: {
    web2?: Web2Setup;
    authorizeWeb2?: (request: IncomingMessage, action: "read" | "write") => Promise<void>;
    /** The owner's approval of one upgrade. Such a runner serves nothing else. */
    upgrade?: { snapshot(): Web2UpgradeApprovalView; approve(input: unknown): Promise<Web2UpgradeApprovalView> };
    authorizeUpgrade?: (request: IncomingMessage, action: "read" | "write") => Promise<void>;
    /** The names of a community that host setup prepares. Also alone on its runner. */
    names?: { snapshot(): HostNamesView; save(input: unknown): Promise<HostNamesView>; finish(input: unknown): Promise<HostNamesView> };
    authorizeNames?: (request: IncomingMessage, action: "read" | "write") => Promise<void>;
    linux?: LinuxSetup;
    authorizeLinux?: (
      request: IncomingMessage,
      action: "read" | "write",
    ) => Promise<void>;
  } = {},
) {
  if (integrations.web2 && !integrations.authorizeWeb2)
    throw new SetupError("Web2 setup requires an actual paired authenticated operator channel.", 503);
  if (integrations.upgrade && !integrations.authorizeUpgrade)
    throw new SetupError("Upgrade approval requires an actual paired authenticated operator channel.", 503);
  if (integrations.names && !integrations.authorizeNames)
    throw new SetupError("The names page requires an actual paired authenticated operator channel.", 503);
  if (integrations.linux && !integrations.authorizeLinux)
    throw new SetupError(
      "Linux setup requires an actual authenticated operator session or paired SSH-forwarded channel; loopback and CSRF alone are insufficient.",
      503,
    );
  const csrf = randomBytes(32).toString("hex");
  const server = createServer(async (req, res) => {
    const address = server.address();
    if (!address || typeof address === "string") {
      res.writeHead(503).end();
      return;
    }
    const origin = operatorRequestOrigin(req, address.port);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", integrations.web2 || integrations.upgrade ? "strict-origin" : "no-referrer");
    if (integrations.web2 || integrations.upgrade) res.setHeader("Permissions-Policy", 'publickey-credentials-create=(self "https://account.megaeth.com"), publickey-credentials-get=(self "https://account.megaeth.com")');
    res.setHeader(
      "Content-Security-Policy",
      `default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'${integrations.web2 || integrations.upgrade ? " https://*.megaeth.com; frame-src https://*.megaeth.com" : ""}; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'`,
    );
    const started = performance.now();
    let activationAction: string | undefined;
    const json = (status: number, value: unknown) => {
      if (activationAction && status >= 400) {
        const code = (value as { code?: unknown }).code;
        console.warn({
          action: activationAction, step: "request", elapsedMs: Math.round(performance.now() - started),
          httpStatus: status, code: typeof code === "string" && Object.hasOwn(web2Corrections, code) ? code : "unknown",
        });
      }
      res
        .writeHead(status, { "Content-Type": "application/json" })
        .end(JSON.stringify(value));
    };
    try {
      if (
        !origin ||
        req.headers["sec-fetch-site"] === "same-site" ||
        req.headers["sec-fetch-site"] === "cross-site"
      )
        throw new SetupError(
          "Open the wizard at its printed loopback address.",
          403,
        );
      const path = new URL(req.url ?? "/", origin).pathname;
      const linuxState = async () =>
        integrations.linux
          ? {
              available: true,
              state: integrations.linux.snapshot(),
              capabilities: await integrations.linux.capabilities(),
              csrf,
              legacyAvailable: Boolean(setup),
              web2Available: Boolean(integrations.web2),
            }
          : {
              available: false,
              csrf,
              legacyAvailable: Boolean(setup),
              web2Available: Boolean(integrations.web2),
              correction:
                "The Linux deployment and naming adapters are not connected to this runner. Saved settings or credentials cannot deploy an application until its owning backend is installed.",
            };
      if (req.method === "GET" && path === "/api/linux/state") {
        if (integrations.web2) await integrations.authorizeWeb2!(req, "read");
        if (integrations.linux) await integrations.authorizeLinux!(req, "read");
        if (integrations.upgrade) await integrations.authorizeUpgrade!(req, "read");
        if (integrations.names) await integrations.authorizeNames!(req, "read");
        json(200, await linuxState());
        return;
      }
      if (integrations.upgrade && req.method === "GET" && path === "/api/upgrade/state") {
        await integrations.authorizeUpgrade!(req, "read");
        json(200, { csrf, view: integrations.upgrade.snapshot() });
        return;
      }
      if (integrations.names && req.method === "GET" && path === "/api/names/state") {
        await integrations.authorizeNames!(req, "read");
        json(200, { csrf, view: integrations.names.snapshot() });
        return;
      }
      if (req.method === "GET" && path === "/api/web2/state") {
        if (!integrations.web2) throw new CommunityError("web2_setup_unavailable", 503);
        await integrations.authorizeWeb2!(req, "read");
        await integrations.web2.refreshPublishingDelivery?.();
        await integrations.web2.refreshRegistrationService?.();
        await integrations.web2.refreshPostingWallet?.();
        await integrations.web2.refreshPostRoom?.();
        await integrations.web2.refreshBackupCopy?.();
        await integrations.web2.refreshTelegram?.();
        await integrations.web2.refreshSpeech?.();
        if (typeof integrations.web2.snapshotWithTime === "function") {
          const { view, serverTimeSeconds } = integrations.web2.snapshotWithTime();
          res.setHeader("X-Pirate-Server-Time-Seconds", String(serverTimeSeconds));
          json(200, { available: true, csrf, view });
        } else {
          json(200, { available: true, csrf, view: integrations.web2.snapshot() });
        }
        return;
      }
      if (req.method === "GET" && path === "/api/state") {
        if (!setup)
          throw new SetupError(
            "The legacy Cloudflare setup recipe is not installed on this Linux runner.",
            503,
          );
        json(200, { ...setup.snapshot(), csrf, capabilities });
        return;
      }
      if (req.method === "POST" && path.startsWith("/api/")) {
        const supplied = req.headers["x-wizard-token"];
        if (
          req.headers.origin !== origin ||
          typeof supplied !== "string" ||
          Buffer.byteLength(supplied) !== Buffer.byteLength(csrf) ||
          !timingSafeEqual(Buffer.from(supplied), Buffer.from(csrf))
        )
          throw new SetupError("Setup session expired. Reload the page.", 403);
        if (integrations.upgrade) {
          if (path !== "/api/upgrade/approve") throw new SetupError("Unknown upgrade action.", 404);
          await integrations.authorizeUpgrade!(req, "write");
          json(200, { csrf, view: await integrations.upgrade.approve(await body(req, 65_536)) });
          return;
        }
        if (integrations.names) {
          const action = path === "/api/names/save" ? integrations.names.save : path === "/api/names/finish" ? integrations.names.finish : null;
          if (!action) throw new SetupError("Unknown names action.", 404);
          await integrations.authorizeNames!(req, "write");
          json(200, { csrf, view: await action(await body(req, 4_096)) });
          return;
        }
        if (path.startsWith("/api/web2/")) {
          if (!integrations.web2) throw new CommunityError("web2_setup_unavailable", 503);
          await integrations.authorizeWeb2!(req, "write");
          const action = path.slice("/api/web2/".length);
          if (action === "activation-confirm" || action === "activation-reconcile") activationAction = action;
          const payload = await body(req, 196_608);
          if (typeof integrations.web2.sendWithTime === "function") {
            const { view, serverTimeSeconds } = await integrations.web2.sendWithTime(action, payload);
            res.setHeader("X-Pirate-Server-Time-Seconds", String(serverTimeSeconds));
            json(200, { available: true, csrf, view });
          } else {
            const view = await integrations.web2.send(action, payload);
            json(200, { available: true, csrf, view });
          }
          return;
        }
        if (path.startsWith("/api/linux/")) {
          await integrations.authorizeLinux?.(req, "write");
          const linux = integrations.linux;
          if (!linux)
            throw new SetupError(
              "The real Linux lifecycle and naming adapters are unavailable. This runner cannot deploy or restore a community yet.",
              503,
            );
          if (path === "/api/linux/backup") {
            if (req.headers["content-type"] !== "application/octet-stream")
              throw new SetupError(
                "Upload the encrypted backup as application/octet-stream.",
                415,
              );
            const bytes = Number(req.headers["x-backup-size"]);
            if (!Number.isSafeInteger(bytes) || bytes < 1)
              throw new SetupError(
                "Declare the encrypted backup byte length.",
                400,
              );
            req.setTimeout(30_000, () => req.destroy());
            await linux.stageBackup(req, bytes);
          } else {
            const input = await body(req, 196_608);
            if (path === "/api/linux/settings") await linux.configure(input);
            else if (path === "/api/linux/destination")
              await linux.destination(input);
            else if (path === "/api/linux/inspect") await linux.inspect();
            else if (path === "/api/linux/namespace") await linux.namespace();
            else if (path === "/api/linux/namespace/begin") await linux.namespaceBegin();
            else if (path === "/api/linux/namespace/complete") await linux.namespaceComplete(input);
            else if (path === "/api/linux/namespace/recover") await linux.namespaceRecover();
            else if (path === "/api/linux/import")
              await linux.importProfile(input);
            else if (path === "/api/linux/credentials")
              await linux.saveCredentials(input);
            else if (path === "/api/linux/credentials/reconcile")
              await linux.reconcileCredentials();
            else if (path === "/api/linux/credentials/verify")
              await linux.verifyCredentials();
            else if (path === "/api/linux/restore/inspect")
              await linux.inspectBackup(input);
            else if (path === "/api/linux/plan") await linux.review();
            else if (path === "/api/linux/deploy") await linux.deploy(input);
            else if (path === "/api/linux/reconcile") await linux.reconcile();
            else if (path === "/api/linux/cancel") linux.cancel();
            else throw new SetupError("Unknown Linux setup action.", 404);
          }
          json(path === "/api/linux/deploy" ? 202 : 200, await linuxState());
          return;
        }
        if (!setup)
          throw new SetupError(
            "This runner supports only its installed Linux setup API.",
            503,
          );
        const input = await body(req);
        if (path === "/api/learning/settings")
          await setup.configureLearning(input);
        else if (path === "/api/learning/infisical/connect")
          await setup.connectLearningSecrets();
        else if (path === "/api/learning/secrets")
          await setup.saveLearningSecrets(input);
        else if (path === "/api/learning/plan") await setup.reviewLearning();
        else if (path === "/api/settings") await setup.configure(input);
        else if (path === "/api/infisical/connect")
          await setup.connectSecrets();
        else if (path === "/api/secrets") await setup.saveSecrets(input);
        else if (path === "/api/plan") await setup.review();
        else if (path === "/api/deploy") {
          if (
            !capabilities.cloudflare ||
            !capabilities.stateProtection ||
            (setup.snapshot().settings?.moderationMode === "independent" &&
              !capabilities.infisical)
          )
            throw new SetupError(
              "Configure Cloudflare access and state protection on the runner. Independent moderation also requires an Infisical connection.",
              409,
            );
          await setup.deploy(input);
        } else throw new SetupError("Unknown setup action.", 404);
        json(path === "/api/deploy" ? 202 : 200, {
          ...setup.snapshot(),
          csrf,
          capabilities,
        });
        return;
      }
      if (req.method !== "GET")
        throw new SetupError("Method not allowed.", 405);
      // The other setup pages have nothing to show on this runner.
      if (path === "/" && integrations.upgrade && new URL(req.url ?? "/", origin).search !== "?setup=web2-upgrade")
        res.writeHead(303, { Location: "/?setup=web2-upgrade" }).end();
      else if (path === "/" && integrations.names && new URL(req.url ?? "/", origin).search !== "?setup=web2-names")
        res.writeHead(303, { Location: "/?setup=web2-names" }).end();
      else if (path === "/")
        await asset(res, join(dist, "index.html"), "text/html; charset=utf-8");
      else if (/^\/assets\/[a-zA-Z0-9_.-]+\.(js|css|woff2)$/.test(path))
        await asset(
          res,
          join(dist, path.slice(1)),
          path.endsWith(".js") ? "text/javascript" : path.endsWith(".woff2") ? "font/woff2" : "text/css",
        );
      else throw new SetupError("Not found.", 404);
    } catch (error) {
      const assertionCode = codedAssertionError(error);
      if (error instanceof CommunityError) {
        const staleSafe =
          error.status === 503 &&
          (error.code === "web2_safe_block_stale" ||
            error.code === "web2_waiting_network_confirmation" ||
            (Boolean(error.cause) &&
              typeof error.cause === "object" &&
              (error.cause as { reason?: unknown }).reason === "safe_block_stale"));
        if (staleSafe) {
          json(503, {
            code: error.code,
            ...(error.code !== "web2_safe_block_stale"
              ? { reason: "safe_block_stale" }
              : {}),
            error: web2Corrections.web2_safe_block_stale,
          });
        } else {
          json(error.status, {
            code: error.code,
            error:
              (error.code === STATE_WRITER_CODE
                ? stateWriterMessage(error.details)
                : error.code === "pin_provider_unavailable"
                  ? storageUploadMessage(error.details)
                  : error.code === "community_return_other_release"
                    ? otherReleaseMessage(error.details)
                    : web2Corrections[error.code]) ??
              (error instanceof KeyServiceRefused ? refusalText(error.code) : UNKNOWN_FAULT),
          });
        }
      }
      else if (error instanceof LinuxInputError)
        json(error.code === "operator_pairing_required" ? 401 : 409, {
          error: error.correction,
          code: error.code,
        });
      else if (assertionCode)
        json(assertionCode.endsWith("_unavailable") ? 503 : 409, {
          code: assertionCode,
          error:
            web2Corrections[assertionCode] ??
            namespaceCorrections[assertionCode] ??
            UNKNOWN_FAULT,
        });
      else if(error && typeof error==="object" && "code" in error && typeof error.code==="string" && namespaceCorrections[error.code])
        json(409,{code:error.code,error:namespaceCorrections[error.code]});
      else if (error instanceof SetupError)
        json(error.status, { error: error.message });
      else
        json(502, {
          error:
            UNKNOWN_FAULT,
        });
    }
  });
  // Ciphertext is streamed under its separate bounded deadline; JSON bodies
  // retain a 30-second absolute bound and uploads a 30-second idle bound.
  server.requestTimeout = 3_600_000;
  server.headersTimeout = 10_000;
  return server;
}

const SAFE_ERROR_CODE = /^[a-z][a-z0-9_]{2,80}$/;

function codedAssertionError(error: unknown): string | null {
  const isAssertion =
    error instanceof AssertionError ||
    (error instanceof Error &&
      error.name === "AssertionError" &&
      (error as { code?: unknown }).code === "ERR_ASSERTION");
  if (!isAssertion) return null;
  const generated = (error as { generatedMessage?: unknown }).generatedMessage;
  if (generated === true) return null;
  // The one known upper-case code, matched whole. Anything else stays withheld.
  if (error.message === "backend_HOME_changed") return "backend_home_changed";
  return SAFE_ERROR_CODE.test(error.message) ? error.message : null;
}

/** Trying again does not help with many of the faults without their own text. */
const UNKNOWN_FAULT = "This step didn’t finish. Try again. If this message returns, check the setup log on this server.";
const storageUploadMessage = (details?: Readonly<Record<string, unknown>>) =>
  details?.status === 402
    ? "This storage plan is full. Raise the plan in the same Filebase account."
    : web2Corrections.pin_provider_unavailable;
const RELEASE_TAG = /^(?:[a-f0-9]{40}|missing|damaged|unknown)$/;
const otherReleaseMessage = (details?: Readonly<Record<string, unknown>>) => {
  const copy = typeof details?.copyRelease === "string" && RELEASE_TAG.test(details.copyRelease)
    ? details.copyRelease
    : null;
  const current = typeof details?.thisRelease === "string" && RELEASE_TAG.test(details.thisRelease)
    ? details.thisRelease
    : null;
  if (!copy || !current) return web2Corrections.community_return_other_release;
  if (copy === "missing")
    return `This server runs release ${current}, and the copy’s release note is missing. Nothing changed. Stop and check the setup log on this server.`;
  if (copy === "damaged")
    return `This server runs release ${current}, and the copy’s release note is damaged. Nothing changed. Stop and check the setup log on this server.`;
  return `This server runs release ${current}, not the lost server’s ${copy}. Nothing changed. Stop and check the setup log on this server.`;
};
const web2Corrections: Record<string,string> = {
  web2_sign_in_origin_unsupported: "Members can’t sign in at this domain. Choose another domain.",
  web2_signed_home_required: "This server doesn’t match its signed installation. Check the setup log on this server.",
  web2_storage_check_required: "Check the saved Filebase key, or replace it.",
  community_storage_access_unconfirmed: "Couldn’t check Filebase storage. Try again, or change the storage key.",
  pin_provider_unavailable: "Filebase refused the upload. Try again, or change the storage key.",
  ipfs_unavailable: "Couldn’t reach Filebase storage. Try again, or change the storage key.",
  pin_not_retained: "Storage didn’t keep the file. Try again, or change the storage key.",
  media_storage_generation_changed: "The storage key was changed in another window. Enter a new key to replace it.",
  public_ipfs_unavailable: "Couldn’t read the file back from storage. Try again, or change the storage key.",
  web2_configuration_pin_uncertain: "Couldn’t confirm the file in storage. Try again, or change the storage key.",
  web2_speech_check_required: "Check the saved ElevenLabs key, or replace it.",
  web2_speech_credential_required: "Save your ElevenLabs key first.",
  [STATE_WRITER_CODE]:stateWriterMessage(),
  web2_state_writer_check_unavailable:"Couldn’t check what else runs on this server. Try again.",
  community_return_too_early:"This server read the community’s accounts less than five minutes ago. Wait five minutes, then try again.",
  community_return_old_site_answers:"The old server still answers at the community’s address. Nothing changed. Do not retry until the old server has been destroyed.",
  community_return_keys_in_use:"The old server is still running and still sends transactions with the community’s keys. Don’t try again until that server has been destroyed. Then wait five minutes.",
  community_return_address_unread:"Couldn’t look up the community’s address. Try again in a minute.",
  community_return_other_release:"This server runs another version than the lost server. Nothing changed. Stop and check the setup log on this server.",
  owner_authorization_outside_window:"Publishing has expired. Renew access on this server before trying again.",
  install_enrollment_authorization_expired:"This approval expired.",
  media_storage_credential_missing:"Couldn’t check Filebase storage. Try again, or change the storage key.",
  media_storage_bucket_gone:"That storage bucket is no longer used. Change the storage key.",
  pin_credentials_missing:"Couldn’t check Filebase storage. Try again, or change the storage key.",
  backend_home_changed:"This server doesn’t match its signed installation. Check the setup log on this server.",
  web2_approval_expired:"This approval expired.",
  owner_grant_outside_window:"Publishing has expired. Renew access on this server before trying again.",
  web2_activation_transaction_pending:"The network is still confirming the approval. Wait, then try again.",
  web2_activation_safe_block_pending:"The network is still confirming the approval. Wait, then try again.",
  web2_activation_approval_failed:"The network refused the approval. Nothing changed. Approve again.",
  web2_activation_transaction_reverted:"The network refused the approval after setup had recorded it. Stop and check the setup log on this server.",
  web2_activation_directory_unavailable:"Couldn’t read your community on the network. Try again in a minute.",
  web2_server_clock_behind:"This server’s clock is behind. Set it, then try again.",
  web2_activation_configuration_mismatch:"Your community on the network has other settings than you approved. Stop and check the setup log on this server.",
  web2_activation_safe_block_reorganized:"The network changed while this step was checked. Try again.",
  web2_activation_onchain_effect_incomplete:"The network recorded only part of the approval. Stop and check the setup log on this server.",
  web2_activation_contracts_not_deployed:"Study, Karaoke and Dance aren’t on the network. Stop and check the setup log on this server.",
  web2_activation_learning_community_mismatch:"Study and Karaoke on this server belong to another community. Stop and check the setup log on this server.",
  web2_activation_dance_community_mismatch:"Dance on this server belongs to another community. Stop and check the setup log on this server.",
  web2_activation_dance_learning_mismatch:"Dance on this server doesn’t match its Study and Karaoke. Stop and check the setup log on this server.",
  web2_activation_community_check_unavailable:"Couldn’t check Study, Karaoke and Dance on the network. Try again.",
  hosted_directory_code_changed:"The network doesn’t match this version of the app. Stop and check the setup log on this server.",
  hosted_chain_reorganized:"The network changed while this step was checked. Try again. If this message returns, check the setup log on this server.",
  install_chain_reorganized:"The network changed while this step was checked. Try again. If this message returns, check the setup log on this server.",
  web2_binding_policy_expired:"This server’s setup permission expired. Renew access on this server before trying again.",
  publisher_custody_binding_unavailable:"The server’s publishing key isn’t available. Check the setup log on this server.",
  web2_publishing_authority_unavailable:"Publishing isn’t available on this server yet. Check the setup log on this server.",
  web2_host_admission_buffer_insufficient:"This server’s setup permission ends too soon to turn on publishing. Renew access on this server before trying again.",
  web2_publishing_attached_admission_insufficient:"Publishing is approved, but this server’s setup permission ends too soon. Renew access on this server before trying again.",
  web2_publishing_capabilities_inactive:"Publishing is approved, but your community hasn’t turned it on yet. Wait a minute, then try again.",
  web2_publishing_capabilities_invalid:"Publishing is approved, but your community gave no clear answer. Wait a minute, then try again.",
  web2_publishing_activation_state_ambiguous:"Your community restarted while publishing was turned on. Stop and check the setup log on this server.",
  web2_post_receipt_draft_changed:"The saved registration no longer matches this setup. Stop and check the setup log on this server.",
  web2_original_installation_changed:"The saved installation changed on the server. Stop and check the setup log on this server.",
  web2_publishing_registration_required:"Register and install your community first.",
  web2_private_practice_template_unavailable:"Study, Karaoke and Dance aren’t set up on this server. Check the setup log on this server.",
  web2_private_practice_activation_changed:"The saved approval differs from the one on the network. Stop and check the setup log on this server.",
  web2_private_practice_activation_plan_missing:"The saved installation plan is missing. Stop and check the setup log on this server.",
  web2_activation_readback_pending:"Your approval is saved. The community hasn’t answered yet. Try again.",
  web2_activation_readback_refused:"The community check failed. Stop and check the setup log on this server.",
  web2_private_practice_capabilities_inactive:"Your approval is saved. Activities aren’t ready yet. Try again.",
  web2_private_practice_activation_digest_invalid:"The saved approval doesn’t match this step. Stop and check the setup log on this server.",
  web2_installation_start_timeout:"The community did not answer before the startup wait expired. Your approval is saved; wait for it to finish or try again.",
  original_install_transaction_unavailable:"Couldn’t read your registration on the network. Try again in a minute.",
  original_web2_runtime_unavailable:"Your community isn’t running on this server. Try again. If this message returns, stop and check the setup log on this server.",
  web2_managed_grant_admission_unavailable:"The publishing service hasn’t confirmed your approval yet. Try again in a minute.",
  web2_browser_publisher_proof_refused:"Only this server’s own key can publish. Check the setup log on this server.",
  web2_installation_status_required:"The server hasn’t confirmed the installation yet. Wait a minute, then try again.",
  web2_installation_readback_unavailable:"Couldn’t read the installation on the server. Try again in a minute.",
  web2_reselection_unavailable:"The installation can’t be changed now. Reload the page.",
  web2_installation_retirement_required:"The previous installation is still on the server. Check the setup log on this server.",
  web2_original_authorization_changed:"Your approval is already saved. Reload the page.",
  web2_publishing_attachment_required:"Turn on publishing first.",
  web2_controller_address_invalid: "That wallet address isn’t valid. Connect the wallet again.",
  web2_publisher_address_invalid: "The server’s publishing address isn’t valid. Check the setup log on this server.",
  web2_setup_unavailable: "Setup isn’t available on this server. Check the setup log on this server.",
  web2_installation_unavailable: "This server can’t install a community. Check the setup log on this server.",
  hosted_signing_request_changed: "The service changed what you approve. Nothing was signed. Stop and check the setup log on this server.",
  web2_revision_changed: "Setup continued in another tab. Reload the page.",
  invalid_community_image: "The image couldn’t be saved. Choose another image or remove it and continue.",
  web2_original_selection_changed: "This server already has a community in setup. Reload the page.",
  hosted_request_refused: "The registration service refused this step or didn’t answer. Try again in a minute.",
  hns_verifier_busy: "The Handshake checker is busy. Try registration again in a minute.",
  hns_sources_disagree: "The two Handshake sources disagree. Wait for them to agree before retrying.",
  hns_name_missing: "The checker couldn’t find the Handshake name. Check the name and its DNS records.",
  hns_verifier_unavailable: "The Handshake check is unavailable. Try again later or contact the registrar.",
  hosted_status_unavailable: "The registration service didn’t answer. Try again in a minute.",
  speech_credential_unavailable: "This server can’t keep an ElevenLabs key.",
  speech_credential_key_invalid: "That doesn’t look like an ElevenLabs key. Copy it again.",
  speech_credential_generation_changed: "The key was changed in another tab. Enter it again.",
  web2_telegram_unavailable: "Telegram is not available on this server.",
  web2_telegram_origin_required: "Your community must be live first.",
  web2_telegram_not_connected: "No Telegram bot is connected.",
  web2_telegram_generation_changed: "The bot was changed in another tab. Reload and try again.",
  web2_telegram_disconnect_pending: "Finish disconnecting the current bot first.",
  web2_telegram_state_corrupt: "The saved Telegram setup can’t be read. Check the setup log on this server.",
  web2_registration_retry_required: "Registration isn’t confirmed yet. Try again.",
  pilot_notice_required: "Accept the notice first.",
  invalid_invite: "Enter the whole invitation code.",
  hosted_invitation_refused: "That invitation didn’t work. Check it and enter it again.",
  hosted_authorization_refused: "The registration service refused the approval. Approve again.",
  web2_safe_block_stale: "Waiting for network confirmation.",
  web2_waiting_network_confirmation: "Waiting for network confirmation.",
  insufficient_publisher_balance: "The server’s posting wallet needs test ETH before this paid step can run. Add funds to the address below, then try again.",
  insufficient_controller_balance: "Your connected wallet needs test ETH before this paid step can run. Add funds, then try again.",
  web2_balance_registration_unreconciled: "Registration isn’t confirmed on the network yet. Wait a moment, then try again.",
  web2_balance_safe_block_stale: "Waiting for network confirmation before checking the wallet balance. Try again in a moment.",
  web2_balance_chain_mismatch: "The network RPC doesn’t match MegaETH testnet. Stop and check the setup log on this server.",
  web2_balance_reorg_detected: "The network changed while checking the wallet balance. Try again.",
  web2_balance_payer_mismatch: "The wallet address doesn’t match this installation. Stop and check the setup log on this server.",
  web2_balance_unreadable: "Couldn’t check the wallet balance on the network. Try again in a minute.",
  web2_controller_not_selected: "This server is set up for a different wallet. Connect that wallet to continue.",
  web2_wallet_change_unavailable: "The wallet can’t be changed anymore. Continue with the wallet you connected.",
  web2_handshake_unavailable: "This site has no Handshake name configured.",
  hns_primary_selection_invalid: "Choose a two-label Handshake name in lowercase.",
  hns_primary_approval_invalid: "The registrar approval could not be verified or saved. Check the registration status.",
  hns_primary_trust_unavailable: "Setup stopped because this server can’t independently verify the primary Handshake name.",
};
async function asset(res: ServerResponse, path: string, type: string) {
  const contents = await readFile(path);
  res.writeHead(200, { "Content-Type": type }).end(contents);
}

const namespaceCorrections:Record<string,string> = {
  operator_proof_required:"A supported external namespace control proof is required; begin the retained operator challenge.",
  external_authority_verifier_unavailable:"The genuine external namespace verifier is unavailable. No proof or permission has been granted.",
  needs_owner_delegation:"The selected namespace needs its supported owner-delegation setup before binding.",
  grant_expired:"The namespace binding proof expired. Reconcile existing work and obtain a fresh proof before new effects.",
  setup_context_changed:"The original setup binding changed. Refresh and review; no replacement authority is inferred.",
  authority_changed:"Current namespace authority changed. Existing claims and holders are retained; new work is held.",
  namespace_binding_changed:"Installation, source or namespace differs from the retained binding. Reconcile the original setup.",
};
