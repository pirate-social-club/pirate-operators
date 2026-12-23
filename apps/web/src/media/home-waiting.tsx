import { FeedSkeleton } from "./feed-skeleton.tsx";

/** Home before it knows what it will show (Paper Screens/Posts/Feed, 9HT-0). */
export function HomeWaiting() {
  return (
    <main
      class="h-[100dvh] bg-background md:h-[var(--feed-height,100vh)]"
      aria-busy="true"
      data-video-feed="loading"
    >
      <h1 class="sr-only">For You</h1>
      <FeedSkeleton />
    </main>
  );
}
