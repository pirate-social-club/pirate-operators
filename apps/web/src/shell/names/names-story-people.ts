// Stories only: the people a gift can go to.
import type { FindRecipient } from "./names-parts.tsx";

const PEOPLE: Readonly<Record<string, string>> = {
  "wavemaker.harbor": "0x9f2c7be1048d5a63f0c2914e6b7d85a03e6b3a1c",
  "tidal.harbor": "0x41d70e5cb29f3681a7d4c05e92fb163870c9b08e",
};
const short = (wallet: string) => `${wallet.slice(0, 6)}…${wallet.slice(-4)}`;

export const findPerson: FindRecipient = (typed) => {
  const text = typed.toLowerCase();
  if (/^0x[\da-f]{40}$/u.test(text)) {
    return { wallet: short(text), name: Object.keys(PEOPLE).find((name) => PEOPLE[name] === text) };
  }
  const wallet = PEOPLE[text];
  if (wallet) return { name: text, wallet: short(wallet) };
  return /\.(harbor|lights)$/u.test(text) ? null : undefined;
};
