// The same running bot processes each command. Only its grant and delivery are simulated.
import assert from "node:assert/strict";
import { botFixture } from "../telegram-bot-fixture.ts";

export async function songButtons(communityId: string, origin: string, gateway: string) {
  const approved = { communityId, origin, generation: 2, origins: ["https://community.eth", gateway] };
  let current: typeof approved | undefined = approved;
  const f = await botFixture({ communityId, origin, songSite: async () => current });
  try {
    await f.choose();
    const click = async (command: string, label: string) => {
      const index = f.sent.length;
      await f.command(command);
      const button = f.sent.slice(index).flatMap(({ message }) =>
        message.kind === "text" ? message.buttons?.flat() ?? [] : []).find(b => b.text === label);
      assert.ok(button?.url, label);
      return button.url;
    };
    const website = () => click("/website", "Open song");
    const first = await website(), second = await click("/rewards", "Continue on website");
    const path = "/#song-0x" + "b".repeat(64);
    for (current of [undefined, { ...approved, origins: [] }, { ...approved, generation: 3 },
      { ...approved, communityId: "0x" + "9".repeat(64) }, { ...approved, origin: "https://other.example" },
      { ...approved, origins: ["https://community.eth"] },
      { ...approved, origins: [gateway, "https://community.eth.another.invalid"] }]) {
      assert.equal(await website(), origin + path);
    }
    return [first, second];
  } finally { f.dispose(); }
}
