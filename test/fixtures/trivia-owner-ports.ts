// The settings pages' port over the private dispatcher. Every call is its own
// request. A page keeps nothing between them except its random identity.
import { randomBytes } from "node:crypto";
import type { OwnerProviders, Provider, ProviderPort } from "../../apps/web/src/shell/management/provider-access.ts";

export type ConnectionReply = { status: number; error?: string } & Record<string, any>;

export function ownerPorts(connect: (kind: Provider, body?: object) => Promise<ConnectionReply>): Required<OwnerProviders> {
  function port(kind: "genius"): ProviderPort<"genius">;
  function port(kind: "openrouter"): ProviderPort<"openrouter">;
  function port(kind: Provider): ProviderPort {
    async function send(body?: object): Promise<any> {
      const { status, error, ...result } = await connect(kind, body);
      if (status !== 200) throw Object.assign(Error("Connection refused"), { code: error ?? (status === 403 ? "denied" : undefined) });
      return result;
    }
    return {
      read: () => send(),
      async open() {
        const page = randomBytes(16).toString("hex");
        return {
          read: () => send(),
          act: action => send({ ...action, page }),
          async dispose() { await send({ op: "close", page }); },
        };
      },
    };
  }
  return { genius: port("genius"), openrouter: port("openrouter") };
}
