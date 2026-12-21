import { nameToEmoji } from "gemoji";

export const ticketShortcodes = Object.fromEntries(
  Object.entries(nameToEmoji).map(([name, emoji]) => [`:${name}:`, emoji]),
);

const customEmoji = /^<(a?):(\w{2,32}):(\d{17,20})>$/;
const emojiId = /^\d{17,20}$/;
const unicodeEmoji = new RegExp("^\\p{RGI_Emoji}$", "v");

export class InvalidTicketEmoji extends Error {}

export function resolveTicketEmoji(value: string | null, name: string) {
  const text = value?.trim();
  if (!text) return null;
  const key = text.toLowerCase();
  if (Object.hasOwn(ticketShortcodes, key)) return ticketShortcodes[key];
  if (emojiId.test(text) || customEmoji.test(text)) return text;
  if (unicodeEmoji.test(text)) return text;
  if (unicodeEmoji.test(text + "\uFE0F")) return text + "\uFE0F";
  throw new InvalidTicketEmoji(`Invalid emoji for "${name}". Use one emoji, a shortcode like :fire:, or a custom Discord emoji ID.`);
}

export function panelEmoji(value: string | null, name: string) {
  const text = resolveTicketEmoji(value, name);
  if (!text) return null;
  if (emojiId.test(text)) return { id: text };
  const match = customEmoji.exec(text);
  return match ? { animated: !!match[1], name: match[2], id: match[3] } : text;
}
