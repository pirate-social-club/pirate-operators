import { RETURN_HOLD, type ReturnHold } from "../../services/return-hold-file.ts";

const PERMIT = "web2-return.json";
/** The permit of this return. It has no signature here: the running site only compares it. */
export const returnPermit = ({ copySha256 }: Pick<ReturnHold, "copySha256">) => ({ schema: "pirate.local-signed-record/1",
  body: { schema: "pirate.web2-community-return/1", copySha256 } });
/** The two files that a return leaves beside the plan. */
export const returnFiles = (hold: ReturnHold | undefined, permit: unknown = hold && returnPermit(hold)) =>
  (name: string): unknown => name === RETURN_HOLD ? hold : name === PERMIT ? permit : undefined;
/** The folder as the launcher gives it to the site: no file is 404. */
export const plansFolder = (read: (name: string) => unknown) => ({ fetch: async (url: string) => {
  const found = read(new URL(url).pathname.slice(1));
  return found === undefined ? new Response(null, { status: 404 }) : found instanceof Response ? found : Response.json(found);
} }) as unknown as Fetcher;
