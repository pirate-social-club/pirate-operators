import { render } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { SidebarProvider } from "@/patterns/navigation/sidebar/sidebar";

afterEach(() => {
  vi.unstubAllGlobals();
});

test("only the mounted sidebar handles Ctrl+B and tracks the breakpoint", () => {
  const listeners = new Set<EventListener>();
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: (_: string, listener: EventListener) => listeners.add(listener),
    removeEventListener: (_: string, listener: EventListener) => listeners.delete(listener),
  }));
  const changes: boolean[] = [];
  const shortcut = () => window.dispatchEvent(
    new KeyboardEvent("keydown", { key: "b", ctrlKey: true, cancelable: true }),
  );
  for (let cycle = 1; cycle <= 2; cycle++) {
    const dispose = render(
      () => <SidebarProvider onOpenChange={(open) => changes.push(open)} />,
      document.createElement("div"),
    );
    try {
      flush();
      expect(listeners.size).toBe(1);
      expect(shortcut()).toBe(false);
      expect(changes).toHaveLength(cycle);
    } finally {
      dispose();
    }
    expect(shortcut()).toBe(true);
    expect(listeners.size).toBe(0);
  }
});
