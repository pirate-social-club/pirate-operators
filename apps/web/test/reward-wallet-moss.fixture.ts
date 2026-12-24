// Explicit wallet peer simulation for the browser fixture build only. No network or signing.
const address = `0x${"11".repeat(20)}`;
const increment = (key: string) =>
  localStorage.setItem(
    key,
    String(Number(localStorage.getItem(key) ?? "0") + 1),
  );
function externalWalletFocusDouble() {
  if (!localStorage.getItem("fixture_moss_focus")) return;
  const button = document.createElement("button");
  button.textContent = "Simulated MOSS control";
  button.style.cssText =
    "position:fixed;inset:0 auto auto 0;z-index:2147483647;pointer-events:auto;background:white;color:black;padding:16px";
  button.onclick = () => {
    increment("fixture_moss_focused");
    button.remove();
  };
  document.body.append(button);
  button.focus();
}
export const mega = {
  async initialise() {},
  // As the real wallet: the remembered account comes back unasked. Only a named
  // other account makes it offer a switch, which the member may decline.
  async connect(request?: { address?: string }) {
    const remembered = localStorage.getItem("fixture_wallet_account") ?? address;
    if (request?.address && request.address.toLowerCase() !== remembered.toLowerCase()) {
      increment("fixture_switch_offers");
      if (!localStorage.getItem("fixture_switch_accepted"))
        return { status: "cancelled", network: localStorage.getItem("fixture_wallet_network") ?? "testnet" };
      localStorage.setItem("fixture_wallet_account", request.address);
    }
    return {
      address: localStorage.getItem("fixture_wallet_account") ?? address,
      network: localStorage.getItem("fixture_wallet_network") ?? "testnet",
    };
  },
  async status() {
    return {
      status: "connected",
      address: localStorage.getItem("fixture_wallet_account") ?? address,
      network: localStorage.getItem("fixture_wallet_network") ?? "testnet",
    };
  },
  async open() {
    increment("fixture_history");
  },
  async send(request: unknown) {
    increment("fixture_sends");
    const left = localStorage.getItem("fixture_balance_after_send");
    if (left) localStorage.setItem("fixture_balance", left);
    localStorage.setItem("fixture_send_request", JSON.stringify(request));
    externalWalletFocusDouble();
    const status = localStorage.getItem("fixture_sdk_status") ?? "unknown";
    if (status === "silent") await new Promise(() => {});
    if (status === "late")
      await new Promise<void>((resolve) => Object.assign(window, { answerSend: resolve }));
    // The real wallet answers so whenever its window closes, also when the
    // transfer it was making still arrives.
    if (status === "closed-while-sending") {
      await new Promise<void>((resolve) => Object.assign(window, { closeWallet: resolve }));
      return { status: "cancelled" };
    }
    if (status === "late" || status === "approved")
      return {
        status: "approved",
        receipt: {
          chainId: 6343,
          transactionHash: `0x${"aa".repeat(32)}`,
          status: localStorage.getItem("fixture_receipt_status") ?? "success",
        },
      };
    if (status === "unknown") throw Error("simulated lost wallet response");
    return { status };
  },
  async callContract(request: unknown) {
    increment("fixture_guard_calls");
    localStorage.setItem(
      "fixture_guard_request",
      JSON.stringify(request, (_key, value) =>
        typeof value === "bigint" ? value.toString() : value,
      ),
    );
    return {
      status: "approved",
      receipt: { chainId: 6343, transactionHash: `0x${"aa".repeat(32)}` },
    };
  },
};
