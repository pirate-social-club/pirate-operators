/** The SDK takes the settings of its first start only, whoever makes it. With
 * "explicit" a payment that says `sponsor: false` is paid by the wallet itself. */
const SETTINGS = {
  network: "testnet",
  logging: "error",
  debug: false,
  sponsorMode: "explicit",
  handshakeTimeoutMs: 45000,
} as const;

export interface MossStart {
  initialise(settings: typeof SETTINGS): Promise<unknown>;
}

const starting = new WeakMap<MossStart, Promise<unknown>>();

/** Every use of the wallet starts here and waits for the same start: the SDK
 * answers a second one at once, before the wallet can be used. A failed start
 * fails for all who wait, and the next use starts again. */
export function startMoss(mega: MossStart): Promise<unknown> {
  const open = starting.get(mega);
  if (open) return open;
  const start = mega.initialise(SETTINGS);
  starting.set(mega, start);
  const done = () => starting.delete(mega);
  void start.then(done, done);
  return start;
}
