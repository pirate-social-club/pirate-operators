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
    const host = `127.0.0.1:${address.port}`,
      origin = `http://${host}`;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", integrations.web2 || integrations.upgrade ? "strict-origin" : "no-referrer");
    if (integrations.web2 || integrations.upgrade) res.setHeader("Permissions-Policy", 'publickey-credentials-create=(self "https://account.megaeth.com"), publickey-credentials-get=(self "https://account.megaeth.com")');
    res.setHeader(
      "Content-Security-Policy",
      `default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'${integrations.web2 || integrations.upgrade ? " https://*.megaeth.com; frame-src https://*.megaeth.com" : ""}; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'`,
    );
    const json = (status: number, value: unknown) => {
      res
        .writeHead(status, { "Content-Type": "application/json" })
        .end(JSON.stringify(value));
    };
    try {
      if (
        req.headers.host !== host ||
        (req.headers.origin && req.headers.origin !== origin) ||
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
                : web2Corrections[error.code]) ??
              "This Web2 step did not complete. Retain the original request and reconcile before retrying.",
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
            "This Web2 step did not complete. Retain the original request and reconcile before retrying.",
        });
      else if(error && typeof error==="object" && "code" in error && typeof error.code==="string" && namespaceCorrections[error.code])
        json(409,{code:error.code,error:namespaceCorrections[error.code]});
      else if (error instanceof SetupError)
        json(error.status, { error: error.message });
      else
        json(502, {
          error:
            "This step did not complete. Check the runner configuration and service access. Some credentials may already be saved; retry safely. Provider errors are withheld to protect secrets.",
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

const web2Corrections: Record<string,string> = {
  web2_signed_home_required: "Ask the administrator to check the service home directory against the signed installation.",
  web2_storage_check_required: "Check the saved storage key or replace it before approving.",
  web2_speech_check_required: "Check the saved speech key or replace it before approving.",
  web2_speech_credential_required: "Save and verify the speech key before continuing.",
  [STATE_WRITER_CODE]:stateWriterMessage(),
  web2_state_writer_check_unavailable:"Couldn’t check the other containers on this server. Try again.",
  backend_home_changed:"The service on this server is running with a different HOME than its signed settings require. Stop it with the host runbook's stop procedure and correct HOME for the service. After it is started again, reconcile before retrying.",
  web2_approval_expired:"This approval expired.",
  owner_grant_outside_window:"Publishing limits expired. Update the host publishing grant to continue.",
  web2_activation_transaction_pending:"The activation transaction is submitted and waiting to be indexed on chain. Wait and reconcile before retrying.",
  web2_activation_safe_block_pending:"The network is still confirming the activation transaction. Wait and reconcile before retrying.",
  web2_activation_transaction_reverted:"The activation transaction reverted on chain. Inspect the transaction before retrying.",
  web2_activation_directory_unavailable:"The directory state could not be verified on chain. Wait and reconcile before retrying.",
  web2_activation_configuration_mismatch:"The on-chain revision 2 configuration did not match the prepared activation record. Inspect the community state before retrying.",
  web2_activation_safe_block_reorganized:"The chain changed during activation verification. Reconcile before retrying.",
  web2_activation_onchain_effect_incomplete:"The on-chain activation did not complete every expected contract update. Inspect the community state before retrying.",
  web2_activation_contracts_not_deployed:"The expected community activity contracts were not found at the checked block.",
  web2_activation_learning_community_mismatch:"This server’s Learning contract belongs to a different community. Ask the reviewer to check the launch contracts.",
  web2_activation_dance_community_mismatch:"This server’s Dance contract belongs to a different community. Ask the reviewer to check the launch contracts.",
  web2_activation_dance_learning_mismatch:"This server’s Dance contract uses a different Learning contract. Ask the reviewer to check the launch contracts.",
  web2_activation_community_check_unavailable:"Couldn’t check the Learning and Dance contracts on the network. Try again.",
  hosted_directory_code_changed:"The community directory on the network doesn’t match this release. Ask the reviewer before continuing.",
  hosted_chain_reorganized:"The network changed while this step was checked. Try again once. If this message returns, stop and ask the reviewer.",
  install_chain_reorganized:"The network replaced a block that this installation was checked against. Try again once. If this message returns, stop and ask the reviewer.",
  web2_binding_policy_expired:"This host binding policy has expired. Refresh host provisioning before continuing.",
  publisher_custody_binding_unavailable:"The preprovisioned server publisher custody binding is unavailable. No new enrollment or gas allocation is authorized.",
  web2_publishing_authority_unavailable:"Authenticated Pirate grant selection and admission are unavailable. Retain this enrollment; publishing and installation are unavailable.",
  web2_host_admission_buffer_insufficient:"Not enough host admission time remains to complete publishing activation. Nothing was attached and no restart was started.",
  web2_publishing_attached_admission_insufficient:"Publishing grant attached and retained, but too little host admission time remained to complete service activation. Check installation status before reconciling.",
  web2_publishing_capabilities_inactive:"Publishing grant attached and retained, but /api/capabilities did not report upload and publication active. Reconcile before retrying.",
  web2_publishing_capabilities_invalid:"Publishing grant attached and retained, but /api/capabilities returned an invalid response. Reconcile before retrying.",
  web2_publishing_activation_state_ambiguous:"Container state changed during publishing activation. No second restart was issued; inspect the host before reconciling.",
  web2_post_receipt_draft_changed:"The registration draft no longer matches the retained original installation. Reconcile the original record instead of replacing it.",
  web2_original_installation_changed:"The retained installation plan or custody binding changed. Reconcile the original host records before retrying.",
  web2_publishing_registration_required:"A confirmed on-chain community registration and retained original installation are required before activating.",
  web2_private_practice_template_unavailable:"This installation policy does not carry a signed private-practice activation template.",
  web2_private_practice_activation_changed:"The retained private-practice activation record differs from the confirmed on-chain activation. Inspect the host before retrying.",
  web2_private_practice_activation_plan_missing:"The retained original installation plan is missing for private-practice activation. Reconcile installation status before retrying.",
  web2_private_practice_activation_digest_invalid:"The private-practice activation request digest did not match the retained activation record. Reconcile before retrying.",
  web2_installation_start_timeout:"The community did not answer before the startup wait expired. Your approval is saved; wait for it to finish or try again.",
  original_install_transaction_unavailable:"The original registration transaction could not be read from the chain. Retry once the RPC node has the confirmed transaction.",
  original_web2_runtime_unavailable:"The original Web2 installation runtime is unavailable on this host. Reconcile installation status before retrying.",
  web2_managed_grant_admission_unavailable:"The managed service has not confirmed this exact grant admission. Reconcile the retained attachment before retrying.",
  web2_browser_publisher_proof_refused:"The server publisher must sign through its configured custody binding. Browser publisher proofs cannot authorize a new gas allocation.",
  web2_installation_status_required:"The host has yet to confirm the previous Install. Read installation status or retry the same reviewed installation.",
  web2_installation_readback_unavailable:"The host could not confirm the current installation status. The last confirmed observation is retained.",
  web2_reselection_unavailable:"Reload the current installation. Re-selection requires a settled registration and the original reviewed plan.",
  web2_installation_retirement_required:"The host could not confirm retirement of the previous installation. Check its archive, services and active state before trying again.",
  web2_original_authorization_changed:"This runner already retains the accepted authorization. Reload and reconcile its original bytes.",
  web2_publishing_attachment_required:"Complete the separate owner review and reconcile managed grant admission before installation.",
  web2_controller_address_invalid: "Enter a complete controller address with a valid checksum, or use its lowercase form. Nothing new was prepared.",
  web2_publisher_address_invalid: "Enter a complete publisher address with a valid checksum, or use its lowercase form. Nothing new was prepared.",
  web2_setup_unavailable: "The hosted Web2 setup adapter is not connected to this runner.",
  web2_installation_unavailable: "The real Linux Web2 installer is unavailable. Enrollment is retained; nothing is reported installed.",
  hosted_signing_request_changed: "The service returned different signing terms. No wallet request is authorized. Reconnect to the selected service.",
  web2_revision_changed: "Another tab or request advanced setup. Refresh the original runner before continuing.",
  invalid_community_image: "The image couldn’t be saved. Choose another image or remove it and continue.",
  web2_original_selection_changed: "This runner retains an existing community request. Reconcile that original instead of replacing it.",
  hosted_request_refused: "The hosted service refused this step or is unavailable. Keep the original request and check enrollment status.",
  hosted_status_unavailable: "Could not read enrollment status from the hosted service. Your registration request is still kept; try checking status again.",
  speech_credential_unavailable: "This server can’t keep an ElevenLabs key.",
  speech_credential_key_invalid: "That doesn’t look like an ElevenLabs key. Copy it again.",
  speech_credential_generation_changed: "The key was changed in another tab. Enter it again.",
  web2_telegram_unavailable: "Telegram is not available on this server.",
  web2_telegram_origin_required: "Your community must be live first.",
  web2_telegram_generation_changed: "The bot was changed in another tab. Reload and try again.",
  web2_telegram_disconnect_pending: "Finish disconnecting the current bot first.",
  web2_telegram_state_corrupt: "The saved Telegram setup on this server could not be read.",
  web2_registration_retry_required: "Registration was not confirmed. Check registration status, or retry the original registration.",
  pilot_notice_required: "Read and accept the selected pilot notice before preparation.",
  invalid_invite: "Use the complete 64-character invitation from the pilot service.",
  hosted_invitation_refused: "The service refused this invitation before preparation. You may correct it while keeping this community selection.",
  hosted_authorization_refused: "The service rejected the authorization before new effects. Select the named account and authorize again; the community request is retained.",
  web2_safe_block_stale: "Waiting for network confirmation.",
  web2_waiting_network_confirmation: "Waiting for network confirmation.",
  web2_controller_not_selected: "This server is set up for a different wallet. Connect that wallet to continue.",
  web2_wallet_change_unavailable: "The wallet can’t be changed anymore. Continue with the wallet you connected.",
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
