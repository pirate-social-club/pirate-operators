import type { Completion } from "../../services/song-trivia-generation.ts";

const link = "https://genius.com/Harbor-lights-last-train-lyrics";
const post = { reference: link, title: "Last Train", artist: "Harbor Lights", postRevision: "post-1" };
const song = { id: 41, title: post.title, primary_artist: { name: post.artist }, url: link, lyrics: "private-field-marker" };
const ticket = "The expired return ticket has no cash value. Keeping it makes the move feel reversible even though the narrator will never use it.";
const radio = "The red mark on the radio dial is not a storm warning. It marks a shared emergency frequency for two friends if the phones stop working.";
function passage(id: number, text = ticket) {
  return {
    id, type: "lyric", hidden: false, deleted: false, song_id: 41, annotatable: { id: 41 }, fragment: "private-field-marker", classification: "artist",
    annotations: [{
      id: 1000 + id, verified: id === 1, state: "accepted", votes_total: id === 1 ? 0 : 3,
      hidden: false, deleted: false, body: { plain: text, dom: "private-field-marker" }, authors: ["private-field-marker"], url: "private-field-marker",
    }],
  };
}
const page = (referents: unknown[], next_page: unknown = null) => ({ referents, next_page });
const pair = () => [passage(1), passage(2, radio)];
const reply = (response: object) => Response.json({ meta: { status: 200 }, response });

const questions = [
  { id: 1001, idea: "Reversible move", question: "In the annotation, why keep the expired ticket?",
    choices: ["To imagine going back", "To claim a late refund", "To recall a first trip", "To prove a past journey"],
    answer: "A", evidence: "makes the move feel reversible" },
  { id: 1002, idea: "Radio meeting point", question: "What does the annotation say the red mark on the dial identifies?",
    choices: ["A severe weather alert", "A backup meeting point", "A local music broadcast", "A nightly news bulletin"],
    answer: "B", evidence: "a shared emergency frequency" },
];

export { link, post, song, ticket, radio, passage, page, pair, reply, questions };

export function triviaFixture() {
  const stages: string[] = [], requests: string[] = [];
  const f = {
    role: "owner" as "owner" | "publisher", actor: "session", notes: pair(),
    broken: false, requests, stages, link,
  };
  const complete: Completion = async request => {
    stages.push(request.stage);
    if (request.stage === "write") return { questions };
    const data = JSON.parse(request.messages[1].content);
    const q = questions[data.note.startsWith(ticket) ? 0 : 1];
    return { answer: "ABCD"[data.choices.indexOf(q.choices[q.answer === "A" ? 0 : 1])],
      evidence: q.evidence, reason: "ok", explanation: "The detail points to a way to stay connected." };
  };
  return Object.assign(f, { host: {
    post, complete, inputNanoUsd: 8000, outputNanoUsd: 40000, dailyCents: 100,
    access: () => ({ role: f.role, actor: f.actor }),
    provider: {
      identify: async (value: string) => value === link ? 41 : null,
      send: async (request: Request) => {
        requests.push(request.url);
        if (new URL(request.url).pathname === "/songs/41") return reply({ song });
        return reply(f.broken ? {} : page(f.notes));
      },
    },
  } });
}
