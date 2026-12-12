import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { expect, test, vi } from "vitest";
import { WalletReceiveSheet } from "../src/wallet/established/wallet-receive-sheet.tsx";
import type { WalletHubChainSection } from "../src/wallet/established/wallet-hub.types.ts";

const requests = vi.hoisted(() => new Map<string, (url: string) => void>());
vi.mock("qrcode", () => ({
  default: {
    toDataURL: (address: string) => new Promise<string>((resolve) => requests.set(address, resolve)),
  },
}));

test("a late QR code cannot replace the current Receive address", async () => {
  const first = "0x" + "11".repeat(20);
  const second = "0x" + "22".repeat(20);
  const [address, setAddress] = createSignal(first);
  const section = (): WalletHubChainSection => ({
    chainId: "megaeth",
    title: "MegaETH testnet",
    availability: "ready",
    walletAddress: address(),
    tokens: [],
    balancesUnavailable: true,
  });
  const dispose = render(
    () => (
      <WalletReceiveSheet
        open
        onOpenChange={() => {}}
        walletAddress={address()}
        chainSections={[section()]}
      />
    ),
    document.createElement("div"),
  );
  const image = () => document.querySelector('img[alt="Receive address QR code"]')?.getAttribute("src");
  try {
    flush();
    expect(requests.has(first)).toBe(true);
    setAddress(second);
    flush();
    requests.get(second)!("data:image/png;base64,Ag==");
    await vi.waitFor(() => expect(image()).toBe("data:image/png;base64,Ag=="));
    requests.get(first)!("data:image/png;base64,AQ==");
    await Promise.resolve();
    flush();
    expect(document.body.textContent).toContain(second);
    expect(image()).toBe("data:image/png;base64,Ag==");
  } finally {
    dispose();
    requests.clear();
  }
});
