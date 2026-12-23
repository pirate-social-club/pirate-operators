// The community's documents as one small row of plain links.
import { Show } from "solid-js";
import { cn } from "../design-system.ts";

const link = "underline underline-offset-4";

export function CommunityDocuments(props: {
  /** Listed too where the community has learning, as signing in accepts them. */
  learning?: { termsUrl: string; privacyUrl: string };
  class?: string;
}) {
  return (
    <nav
      aria-label="Community documents"
      class={cn("flex flex-wrap justify-center gap-x-5 gap-y-1 text-sm text-muted-foreground", props.class)}
    >
      <a class={link} href="/terms" target="_blank" rel="noopener">
        Terms
      </a>
      <a class={link} href="/privacy" target="_blank" rel="noopener">
        Privacy
      </a>
      <Show when={props.learning}>
        {(policy) => (
          <>
            <a class={link} href={policy().termsUrl} target="_blank" rel="noopener">
              Learning terms
            </a>
            <a class={link} href={policy().privacyUrl} target="_blank" rel="noopener">
              Learning privacy
            </a>
          </>
        )}
      </Show>
    </nav>
  );
}
