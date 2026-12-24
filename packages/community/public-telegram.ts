/** The public name of a community's Telegram bot, as Telegram shows it, and
 * nothing else about the bot. */
export function publicTelegram(value: unknown): { telegramBot?: string } {
  return typeof value === "string" && /^@[A-Za-z0-9_]{3,64}$/.test(value)
    ? { telegramBot: value }
    : {};
}
