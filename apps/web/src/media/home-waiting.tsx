import { Spinner } from "../design-system.ts";

/** Home before it knows what it will show (Paper Screens/Posts/Feed, 9HT-0). */
export function HomeWaiting() {
  return (
    <main
      class="flex h-[100dvh] items-center justify-center bg-background md:h-screen"
      aria-busy="true"
      data-video-feed="loading"
    >
      <h1 class="sr-only">For You</h1>
      <Spinner size="lg" label="Loading" />
    </main>
  );
}
