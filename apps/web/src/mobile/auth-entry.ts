// Same-origin browser bridge for Stage 2 native mobile sign-in (/mobile/auth).
// Initializes @megaeth-labs/wallet-sdk (MOSS) under the community's own origin
// and Permissions-Policy, requests a transaction-bound SIWE challenge, signs it
// in MOSS, authorizes the mobile code, and navigates top-level to the callback.

import { mega } from "@megaeth-labs/wallet-sdk";

let initialized: ReturnType<typeof mega.initialise> | undefined;

function ensureMoss(): ReturnType<typeof mega.initialise> {
  if (!initialized) {
    initialized = mega
      .initialise({
        network: "testnet",
        logging: "error",
        debug: false,
        handshakeTimeoutMs: 45_000,
      })
      .catch((error) => {
        initialized = undefined;
        throw error;
      });
  }
  return initialized;
}

async function postJson<T>(
  path: string,
  csrf: string,
  body: Record<string, unknown>,
): Promise<T> {
  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    redirect: "error",
    headers: {
      "content-type": "application/json",
      "x-csrf-token": csrf,
    },
    body: JSON.stringify(body),
  });
  const data = (await response.json().catch(() => ({ error: "invalid_response" }))) as {
    error?: string;
  };
  if (!response.ok) {
    throw new Error(data.error ?? `http_${response.status}`);
  }
  return data as T;
}

function boot(): void {
  const root = document.getElementById("mobile-auth");
  if (!root) return;
  const tx = root.getAttribute("data-tx") ?? "";
  const csrf = root.getAttribute("data-csrf") ?? "";
  const expectedOrigin = root.getAttribute("data-origin") ?? "";
  const statusEl = document.getElementById("status");
  const approveBtn = document.getElementById("approve") as HTMLButtonElement | null;
  const cancelBtn = document.getElementById("cancel") as HTMLButtonElement | null;
  const returnLink = document.getElementById("return-link") as HTMLAnchorElement | null;

  const setStatus = (text: string) => {
    if (statusEl) statusEl.textContent = text;
  };
  const setBusy = (busy: boolean) => {
    if (approveBtn) approveBtn.disabled = busy;
    if (cancelBtn) cancelBtn.disabled = busy;
  };
  const finishNavigation = (uri: string) => {
    if (expectedOrigin && !uri.startsWith(`${expectedOrigin}/mobile/callback?`)) {
      throw new Error("invalid_callback_redirect");
    }
    if (returnLink) {
      returnLink.href = uri;
      returnLink.style.display = "block";
    }
    window.location.assign(uri);
  };

  if (cancelBtn) {
    cancelBtn.addEventListener("click", async () => {
      setBusy(true);
      setStatus("Cancelling sign-in...");
      try {
        const res = await postJson<{ redirectUri: string }>(
          "/api/mobile/auth/authorize",
          csrf,
          { transactionId: tx, action: "cancel" },
        );
        finishNavigation(res.redirectUri);
      } catch (error) {
        setBusy(false);
        setStatus(
          `Could not cancel sign-in (${error instanceof Error ? error.message : "error"}).`,
        );
      }
    });
  }

  if (approveBtn) {
    approveBtn.addEventListener("click", async () => {
      setBusy(true);
      setStatus("Connecting to MOSS...");
      try {
        await ensureMoss();
        const account = await mega.connect();
        if (account?.status === "cancelled") {
          setBusy(false);
          setStatus("Sign-in cancelled in MOSS.");
          return;
        }
        const address = account?.address;
        if (!address) {
          throw new Error("no_account_selected");
        }
        setStatus("Preparing sign-in challenge...");
        const challenge = await postJson<{ id: string; message: string }>(
          "/api/mobile/auth/challenge",
          csrf,
          { transactionId: tx, address },
        );
        setStatus("Confirm in MOSS...");
        const signed = await mega.signMessage(challenge.message);
        if (signed.status === "cancelled") {
          setBusy(false);
          setStatus("Signature cancelled in MOSS.");
          return;
        }
        if (signed.status !== "success" || !signed.signature) {
          throw new Error("signature_failed");
        }
        setStatus("Authorizing app...");
        const result = await postJson<{ redirectUri: string }>(
          "/api/mobile/auth/authorize",
          csrf,
          {
            transactionId: tx,
            id: challenge.id,
            signature: signed.signature,
          },
        );
        setStatus("Returning to app...");
        finishNavigation(result.redirectUri);
      } catch (error) {
        setBusy(false);
        setStatus(
          `Sign-in did not complete (${error instanceof Error ? error.message : "error"}).`,
        );
      }
    });
  }
}

boot();
