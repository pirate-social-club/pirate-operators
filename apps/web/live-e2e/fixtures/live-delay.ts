import type { Page } from "@playwright/test";

// Let the service commit first. Even a transport that ignores abort must
// not be able to start recording from an obsolete answer.
export async function holdFirstStart(page: Page, delay: "headers" | "body" | "expired" | "ended") {
  await page.addInitScript(delay => {
    const send = window.fetch.bind(window);
    let capture: string | null = null;
    const slow = new Promise<void>(resolve => window.addEventListener("late-start", () => resolve(), { once: true }));
    window.fetch = async (input, init) => {
      const response = await send(input, init);
      if (!response.url.endsWith("/go-live") || !response.ok) return response;
      const id = new Headers(init?.headers).get("x-live-capture");
      if (!id || (capture && capture !== id)) throw Error("capture changed");
      if (capture) {
        if (delay === "expired") return Response.json({ error: "live_capture_expired" }, { status: 409 });
        if (delay === "ended") {
          const answer = await response.json();
          answer.broadcast.state = "ended";
          return Response.json(answer);
        }
        return response;
      }
      capture = id;
      if (delay === "body") return new Response(new ReadableStream({
        async start(controller) {
          const bytes = new Uint8Array(await response.arrayBuffer());
          controller.enqueue(bytes.slice(0, 5));
          await slow;
          controller.enqueue(bytes.slice(5));
          controller.close();
        },
      }), response);
      await slow;
      return response;
    };
  }, delay);
}
