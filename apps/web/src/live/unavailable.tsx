import { ErrorState } from "../ui/error-state.tsx";

export const liveUnavailable = "Live is unavailable on this site";

/** A shared link can be opened in a fresh tab with no safe history entry. */
export function UnavailablePage(props: { title: string }) {
  return (
    <main>
      <ErrorState
        page="whole"
        tone="calm"
        headingLevel="h1"
        title={props.title}
        primaryAction={{ label: "Back to community", href: "/#/community" }}
      />
    </main>
  );
}
