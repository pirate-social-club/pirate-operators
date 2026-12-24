/** The whole answer of the real Filebase to pin/ls for a file that it does not
 * have, word for word as read on 2026-12-24. */
export const filebaseMissing = (cid: string) =>
  Response.json({ Message: `path '${cid}' is not pinned`, Code: 1, Type: "error" }, { status: 400 });

/** Its answer to pin/ls: every file, or only the one that is asked for. */
export function filebasePinLs(url: URL, held: Iterable<string>) {
  const asked = url.searchParams.get("arg"), roots = [...held];
  if (asked !== null && !roots.includes(asked)) return filebaseMissing(asked);
  return Response.json({
    Keys: Object.fromEntries((asked === null ? roots : [asked]).map((root) => [root, { Type: "recursive" }])),
  });
}

/** Its whole answer to name/resolve for a name that was never published, as read
 * on 2026-12-24. What it says of an expired name, nobody has seen. */
export const filebaseUnresolved = () =>
  Response.json({ Message: "could not resolve name", Code: 0, Type: "error" }, { status: 500 });
