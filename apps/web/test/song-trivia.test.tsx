// The mounted song controls must invalidate abandoned offers, leave a check
// free, and read back only the generated quiz after separate confirmation.
import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { expect, test, vi } from "vitest";
import { manualTrivia } from "../../../services/song-trivia-manual.ts";
import { triviaFixture } from "../../../test/fixtures/trivia-manual.ts";
import { ManagedSongTrivia } from "../src/shell/song-trivia.tsx";

test("manual link check, cancel, create, play and free visibility updates", async () => {
  const f = triviaFixture();
  const actions = manualTrivia(f.host);
  const [manage, setManage] = createSignal(true);
  const root = document.createElement("div");
  document.body.append(root);
  const dispose = render(() => <ManagedSongTrivia actions={actions} managing={manage()} onDone={() => setManage(false)} />, root);
  const button = (label: string) => [...root.querySelectorAll("button")].find(b => b.textContent?.trim() === label);
  const see = async (text: string) => vi.waitFor(() => { flush(); expect(root.textContent).toContain(text); });
  const click = (name: string) => { flush(); expect(button(name)?.disabled).toBe(false); button(name)!.click(); flush(); };
  try {
    await see("Genius song URL or ID");
    const field = root.querySelector("input")!;
    const enter = (text: string) => {
      field.value = text;
      field.dispatchEvent(new Event("input", { bubbles: true }));
      flush();
    };
    enter(f.link);
    expect(f.requests).toHaveLength(0);
    click("Check source");
    await see("Create quiz");
    enter("41");
    expect(button("Create quiz")).toBeUndefined();
    click("Check source");
    await see("Create quiz");
    click("Cancel");
    expect(button("Create quiz")).toBeUndefined();
    click("Check source");
    await see("2 usable annotations");
    expect(f.stages).toEqual([]);
    click("Create quiz");
    await see("Quiz created.");
    click("Done");
    await see("1 of 2");
    click("To imagine going back");
    await see("Correct");
    setManage(true);
    await see("Check for updates");
    click("Hide trivia");
    await see("Trivia is hidden");
    click("Show trivia");
    await see("Check for updates");
    f.notes.pop();
    click("Check for updates");
    await see("Some questions are no longer supported");
    click("Done");
    expect(root.querySelector('[aria-label="Song trivia"]')).toBeNull();
    expect(f.stages).toEqual(["write", "verify", "verify"]);
  } finally {
    dispose();
    root.remove();
  }
});
