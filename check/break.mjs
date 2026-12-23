import { readFileSync, writeFileSync } from "node:fs";
const D = "services/first-song-driver.ts", J = "services/community-jobs.ts";
const breaks = {
  "manifest-last": [[D, '["pin_lyrics", "pin_manifest"] : ["pin_lyrics"]', '["pin_lyrics"] : ["pin_lyrics"]']],
  "no-read-back": [[D, "await Promise.all(([\"pin_audio\", \"pin_lyrics\", \"pin_manifest\"] as const).map(", "await Promise.all(([\"pin_manifest\"] as const).map("]],
  "status-forgets-manifest": [[J, "if (companion?.status === \"confirmed\") continue;", "if (step === \"pin_manifest\") break;"]],
  "answer-by-content": [
    [D, "const justAnswered = new WeakMap<object, string>();", "const known = new Map<string, string>(), justAnswered = { set: (a: object, u: string) => known.set(canonical(a), u), get: (a: object) => known.get(canonical(a)), delete: (a: object) => known.delete(canonical(a)) };"],
  ],
  "answer-more-than-once": [[D, "justAnswered.delete(result);", ""]],
};
for (const [file, from, to] of breaks[process.argv[2]]) {
  const text = readFileSync(file, "utf8");
  if (text.split(from).length !== 2) { console.error("not found once:", from); process.exit(1); }
  writeFileSync(file, text.replace(from, () => to));
}
