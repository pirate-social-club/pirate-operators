import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import {
  Button,
  CardContent,
  FormNote,
  RadioGroup,
  RadioGroupItem,
  Type,
  cn,
} from "../../design-system.ts";
import type { PostComposerController } from "../reference/src/features/posts/post-composer/controller.ts";
import type {
  PostComposerProps,
  SongFlowRuntime,
} from "../reference/src/features/posts/post-composer/types.ts";
import type { ComposerSteps } from "../reference/src/features/posts/post-composer/composer-steps.ts";
import { CATALOG_RELEASE_POLICY } from "../community-contracts.ts";
import {
  formatReleaseLanguage,
  formatReleasePolicy,
} from "../release-labels.ts";
export interface CommunityReleaseUI {
  authorized(): boolean;
  policy(): string;
  allowsDerivatives(): boolean | null;
  onAllowsDerivatives(value: boolean): void;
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
// rights/review source.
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
export function SongRightsStep(props: Props) {
  const catalog = () => props.release.policy() === CATALOG_RELEASE_POLICY;
  const radioLabelClass =
    "justify-start gap-3 border border-border-soft bg-card px-4 py-3.5 text-left font-normal text-foreground hover:border-primary/40 data-checked:border-primary data-checked:bg-primary-subtle data-checked:font-medium";
  return (
    <StepCard {...props}>
      <fieldset
        class="space-y-5"
        disabled={props.runtime?.retained || props.runtime?.locked}
      >
        <Show
          when={catalog()}
          fallback={
            <div class="space-y-1.5">
              <Type as="h2" variant="h3">
                {formatReleasePolicy(props.release.policy())}
              </Type>
            </div>
          }
        >
          <div class="space-y-1.5">
            <Type as="h2" variant="h3">
              Derivative use
            </Type>
            <Type as="p" variant="caption" class="text-muted-foreground">
              Choose whether members can create derivative videos and dances
              from this song.
            </Type>
          </div>
          <RadioGroup
            aria-label="Derivative use"
            class="gap-2.5 bg-transparent p-0"
            value={
              props.release.allowsDerivatives() === null
                ? ""
                : props.release.allowsDerivatives()
                  ? "allow"
                  : "deny"
            }
            onChange={(value) => {
              if (value === "allow" || value === "deny")
                props.release.onAllowsDerivatives(value === "allow");
            }}
          >
            <RadioGroupItem labelClass={radioLabelClass} value="deny">
              <span
                aria-hidden="true"
                class={cn(
                  "size-[18px] shrink-0 rounded-full",
                  props.release.allowsDerivatives() === false
                    ? "border-[5px] border-primary bg-primary-foreground"
                    : "border-2 border-input bg-transparent",
                )}
              />
              <span>Do not allow derivative use</span>
            </RadioGroupItem>
            <RadioGroupItem labelClass={radioLabelClass} value="allow">
              <span
                aria-hidden="true"
                class={cn(
                  "size-[18px] shrink-0 rounded-full",
                  props.release.allowsDerivatives() === true
                    ? "border-[5px] border-primary bg-primary-foreground"
                    : "border-2 border-input bg-transparent",
                )}
              />
              <span>Allow derivative use</span>
            </RadioGroupItem>
          </RadioGroup>
          <FormNote>Your selection is saved with this release.</FormNote>
        </Show>
      </fieldset>
      <Show when={props.release.issue()}>
        {(message) => <FormNote tone="warning">{message()}</FormNote>}
      </Show>
    </StepCard>
  );
}
export function SongReviewStep(props: Props & { steps: ComposerSteps }) {
  const change = () =>
    props.runtime?.locked ? undefined : () => props.steps.set("song");
  return (
    <StepCard {...props}>
      <div class="rounded-[var(--radius-lg)] px-1">
        <ReviewRow
          label={props.controller.copy.review.song}
          value={props.controller.song.state.title ?? ""}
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
          label="Release policy"
          value={formatReleasePolicy(props.release.policy())}
          onChange={() => props.steps.set("rights")}
        />
        <ReviewRow
          label="Language"
          value={formatReleaseLanguage(props.release.language())}
        />
        <Show when={props.release.policy() === CATALOG_RELEASE_POLICY}>
          <ReviewRow
            label="Derivative use"
            value={
              props.release.allowsDerivatives() === null
                ? "Not selected"
                : props.release.allowsDerivatives()
                  ? "Allowed"
                  : "Not allowed"
            }
          />
        </Show>
      </div>
    </StepCard>
  );
}
