import { Show } from "solid-js";
import { Type } from "../../../../../../design-system.ts";

/** A chosen song's title over its artist. */
export function SongNames(props: { title: string; artist?: string }) {
  return (
    <div class="min-w-0 flex-1">
      <Type as="p" class="truncate" variant="body-strong">
        {props.title}
      </Type>
      <Show when={props.artist}>
        <Type as="p" class="truncate text-muted-foreground" variant="caption">
          {props.artist}
        </Type>
      </Show>
    </div>
  );
}
