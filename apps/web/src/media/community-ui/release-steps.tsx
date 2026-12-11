import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import { Button, CardContent, Type, cn } from "../../design-system.ts";
import type { PostComposerController } from "../reference/src/features/posts/post-composer/controller.ts";
import type {
  PostComposerProps,
  SongFlowRuntime,
} from "../reference/src/features/posts/post-composer/types.ts";
import type { ComposerSteps } from "../reference/src/features/posts/post-composer/composer-steps.ts";
import { createObjectUrl } from "../reference/src/features/posts/post-composer/media-hooks.ts";
import { formatReleaseLanguage } from "../release-labels.ts";
export interface CommunityReleaseUI {
  authorized(): boolean;
  policy(): string;
  language(): string;
  issue(): string;
}
export interface CommunitySongComposerProps extends PostComposerProps {
  release: CommunityReleaseUI;
}
interface Props {
  controller: PostComposerController;
  runtime?: SongFlowRuntime;
  recipients?: unknown;
  release: CommunityReleaseUI;
}
// StepCard and ReviewRow composition/classes copied from the owned 289 Song
// review source. The launch composer has no rights or videos step: every song
// can be used in members' videos and dances, so new releases always save
// allowsDerivatives: true (see community-host.tsx).
function StepCard(props: Props & { children: JSX.Element }) {
  return (
    <CardContent
      class={cn(
        "space-y-6 p-8",
        props.controller.isMobile() && "px-0 pb-4 pt-1",
      )}
    >
      {props.children}
    </CardContent>
  );
}
function ReviewRow(props: {
  label: string;
  value: JSX.Element;
  onChange?: () => void;
}) {
  return (
    <div class="flex items-center justify-between gap-3 border-b border-border-soft py-3 last:border-b-0">
      <div class="min-w-0">
        <Type as="p" variant="caption" class="text-muted-foreground">
          {props.label}
        </Type>
        <div class="mt-0.5 min-w-0 text-base text-foreground">
          {props.value}
        </div>
      </div>
      <Show when={props.onChange}>
        <Button
          class="text-primary-text"
          onClick={props.onChange}
          size="sm"
          variant="ghost"
        >
          Change
        </Button>
      </Show>
    </div>
  );
}
export function SongReviewStep(props: Props & { steps: ComposerSteps }) {
  const cover = createObjectUrl(() => props.controller.song.state.coverUpload);
  // An uploaded draft is retained: Song's title, lyrics and files are fixed
  // from then on, so Review offers no Change that could not edit them.
  const change = () =>
    props.runtime?.locked || props.runtime?.retained
      ? undefined
      : () => props.steps.set("song");
  return (
    <StepCard {...props}>
      <div class="rounded-[var(--radius-lg)] px-1">
        <ReviewRow
          label={props.controller.copy.review.song}
          value={
            <span class="flex min-w-0 items-center gap-3">
              <Show when={cover()}>
                {(url) => (
                  <img
                    alt=""
                    class="size-12 shrink-0 rounded-[var(--radius-md)] border border-border-soft object-cover"
                    data-cover-preview
                    src={url()}
                  />
                )}
              </Show>
              <span class="min-w-0 truncate">
                {props.controller.song.state.title ?? ""}
              </span>
            </span>
          }
          onChange={change()}
        />
        <ReviewRow
          label={props.controller.copy.review.lyrics}
          value={
            props.controller.fields.lyricsValue.trim() ||
            props.controller.copy.review.noLyrics
          }
          onChange={change()}
        />
        <ReviewRow
          label="Language"
          value={formatReleaseLanguage(props.release.language())}
        />
      </div>
    </StepCard>
  );
}
