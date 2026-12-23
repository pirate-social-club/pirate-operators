// A guarded send whose answer is lost. Ways the sheet could mislead, written
// down before the fix:
// 1. while the wallet is asked, the sheet shows the record from before the
//    request and says "Nothing was sent";
// 2. the connection drops, so neither the outcome nor the next read arrives,
//    and the same words stay beside a send that may be on the network;
// 3. there is no "Check again", so the only ways on are to retry or cancel;
// 4. after a check that does answer, the sheet still says it does not know.
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { WalletSponsoredSendSheet } from "../src/wallet/established/wallet-sponsored-send-sheet.tsx";
import type {
  WalletApproval,
  WalletSponsoredSendRecord,
} from "../src/wallet/sponsored-send-ports.ts";
import {
  createWalletSendStoryDependencies,
  walletSendStoryAddresses,
} from "../src/wallet/wallet-story-fixtures.ts";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.replaceChildren();
});
const text = () => document.body.textContent ?? "";
const button = (name: string) =>
  [...document.body.querySelectorAll("button")].find(
    (each) => each.textContent?.trim() === name,
  );

test("a send without an answer is never called unsent, and can be checked", async () => {
  const base = createWalletSendStoryDependencies("prepare-failure");
  let stored: WalletSponsoredSendRecord | null = null;
  let online = true;
  let approve!: () => void;
  const connection = () => {
    if (!online) throw new TypeError("Failed to fetch");
  };
  const dependencies: typeof base = {
    ...base,
    data: {
      ...base.data,
      async read() {
        connection();
        return stored;
      },
      async reserve(...request) {
        // The fixture stores the prepared send and then loses its own answer.
        await base.data.reserve(...request).catch(() => {});
        stored = await base.data.read(walletSendStoryAddresses.personaId);
        return stored!;
      },
      async submit() {
        connection();
        throw new Error("the outcome never arrives in this test");
      },
      async reconcile(id) {
        connection();
        return base.data.reconcile(id);
      },
    },
    async openWallet() {
      return {
        restoreAuthorization: async () => true,
        approveRecorded: () =>
          new Promise<WalletApproval>((resolve) => {
            approve = () => resolve({} as WalletApproval);
          }),
        dispose() {},
      };
    },
  };
  const host = document.createElement("div");
  document.body.append(host);
  dispose = render(
    () => (
      <WalletSponsoredSendSheet
        accountId={walletSendStoryAddresses.accountId}
        personaId={walletSendStoryAddresses.personaId}
        walletAddress={walletSendStoryAddresses.sender}
        onClose={() => {}}
        dependencies={dependencies}
      />
    ),
    host,
  );
  await vi.waitFor(() => expect(text()).toContain("Balance 12.4"));
  const to = document.body.querySelector<HTMLInputElement>('input[placeholder="0x…"]')!;
  to.value = walletSendStoryAddresses.recipient;
  to.dispatchEvent(new InputEvent("input", { bubbles: true }));
  await vi.waitFor(() => expect(button("Next")?.disabled).toBe(false));
  button("Next")!.click();
  await vi.waitFor(() => expect(button("Send 12.4 test USDm")?.disabled).toBe(false));
  button("Send 12.4 test USDm")!.click();

  // The wallet has been asked and has not answered.
  await vi.waitFor(() => expect(approve).toBeTypeOf("function"));
  await vi.waitFor(() => expect(text()).toContain("isn’t known yet"));
  expect(text()).not.toContain("Nothing was sent");
  expect(button("Check again")).toBeDefined();

  // The answer and the read after it are both lost.
  online = false;
  approve();
  await vi.waitFor(() => expect(button("Check again")?.disabled).toBe(false));
  expect(text()).toContain("isn’t known yet");
  expect(text()).not.toContain("Nothing was sent");
  expect(text()).not.toContain("Not sent");

  // Checking while still offline changes nothing.
  button("Check again")!.click();
  flush();
  await vi.waitFor(() => expect(button("Check again")?.disabled).toBe(false));
  expect(text()).not.toContain("Nothing was sent");

  online = true;
  button("Check again")!.click();
  await vi.waitFor(() =>
    expect([...document.body.querySelectorAll("h2")].some((h) => h.textContent === "Sent")).toBe(true),
  );
  expect(text()).not.toContain("isn’t known yet");
});
