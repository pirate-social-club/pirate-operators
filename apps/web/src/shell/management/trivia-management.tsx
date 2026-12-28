// The Management pages that have a server today: the dance queue and the two
// trivia connections. The other drawn sections join here with theirs.
import { createSignal, Match, Switch } from "solid-js";
import { liveStatusLocale, liveStatusLocaleAttrs } from "../../live-status-locale.ts";
import { triviaText as t } from "../trivia-locale.ts";
import { ManagementShell, type ManagementGroup, type ManagementSection } from "./management-shell.tsx";
import type { OwnerProviders } from "./provider-access.ts";
import { onProviderRevoked, providerLabel } from "./provider-flow.ts";
import { ProviderPage, type DisconnectQuestion } from "./provider-screen.tsx";

export interface TriviaManagementProps {
  readonly communityId: string;
  readonly communityName: string;
  readonly communityAvatarSrc?: string | null;
  readonly providers: OwnerProviders;
  readonly hash: string;
  /** Opens the dances that wait for a review. */
  readonly onQueue?: () => void;
  readonly queueCount?: string;
  readonly onNavigate: (href: string) => void;
}

export default function TriviaManagement(props: TriviaManagementProps) {
  const section = (): ManagementSection | null => {
    const name = /^#\/manage\/(genius|openrouter)$/.exec(props.hash)?.[1];
    return name ? name as ManagementSection : null;
  };
  const open = (name: ManagementSection | null) => {
    if (name === "queue") props.onQueue?.();
    else props.onNavigate(name ? "/#/manage/" + name : "/#/manage");
  };
  const list = () => open(null);
  const [question, setQuestion] = createSignal<DisconnectQuestion>();
  onProviderRevoked(section, () => props.providers, list);
  const [token, setToken] = providerLabel(() => props.providers.genius, () => section() === "genius");
  const [key, setKey] = providerLabel(() => props.providers.openrouter, () => section() === "openrouter");
  const groups = (): ManagementGroup[] => [
    ...(props.onQueue ? [{ label: t("moderation"), items: [{ id: "queue" as const, label: t("queue"), value: props.queueCount }] }] : []),
    { label: t("connections"), items: [
      { id: "genius", label: "Genius", value: token() },
      { id: "openrouter", label: "OpenRouter", value: key() },
    ] },
  ];
  return (
    <div class="contents" {...(liveStatusLocale() === "ar" ? liveStatusLocaleAttrs("ar") : {})}>
      <ManagementShell communityId={props.communityId} communityName={props.communityName}
        communityAvatarSrc={props.communityAvatarSrc} groups={groups()} active={section()} onSection={open}
        onBack={() => question() ? question()!.cancel() : list()} onExit={() => props.onNavigate("/#/community")}>
        <Switch>
          <Match when={section() === "genius" && props.providers.genius} keyed>
            {port => <ProviderPage kind="genius" port={port} onQuestion={setQuestion} onStatus={setToken} onLeave={list} />}
          </Match>
          <Match when={section() === "openrouter" && props.providers.openrouter} keyed>
            {port => <ProviderPage kind="openrouter" port={port} onQuestion={setQuestion} onStatus={setKey} onLeave={list} />}
          </Match>
        </Switch>
      </ManagementShell>
    </div>
  );
}
