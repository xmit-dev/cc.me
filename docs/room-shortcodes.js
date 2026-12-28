import { groups } from "./emoji.js";
import { marked } from "./vendor.js";

// GitHub aliases take precedence over Unicode names, so :cat: gives 🐱.
// The remaining search keywords are only for the reaction picker.
const codes = new Map();
for (const entries of Object.values(groups)) {
  for (const [glyph, name, keywords] of entries) {
    const title = name.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "")
      .replace("#", "hash").replace("*", "asterisk")
      .replace(/[^a-z0-9+-]+/g, "_").replace(/^_|_$/g, "");
    const code = ":" + title + ":";
    if (!codes.has(code)) codes.set(code, glyph);
    if (keywords) {
      for (const alias of keywords.split(" ", 1)[0].split(",")) codes.set(":" + alias + ":", glyph);
    }
  }
}

export function shortcode(value) {
  return codes.get(value.toLowerCase());
}

export function replaceShortcodes(text, render = glyph => glyph) {
  if (!text.includes(":")) return text;
  return text.replace(/(?<![\p{L}\p{M}\p{N}_/\\]):[\w+-]+:(?![\p{L}\p{M}\p{N}_/])/gu, code => {
    const glyph = shortcode(code);
    return glyph ? render(glyph, code) : code;
  });
}

// Work only on literal Markdown text. Marked renders code, escapes, automatic
// links and link destinations separately, and recursively renders nested tokens.
export class EmojiRenderer extends marked.Renderer {
  text(token) {
    const text = super.text(token);
    if (token.type !== "text" || token.tokens || token.escaped) return text;
    return replaceShortcodes(text, this.emoji);
  }
}

const names = [...codes.keys()].sort((a, b) => a.length - b.length || a.localeCompare(b));

export function emojiSuggestions(input) {
  const { value, selectionStart: caret } = input;
  const prefix = /(?<![\p{L}\p{M}\p{N}_/\\`]):[\w+-]+$/u.exec(value.slice(0, caret));
  if (!prefix) return;
  // Don't overwrite a following word or take the colon from an adjacent emoji.
  const after = value.slice(caret);
  if (/^[\p{L}\p{M}\p{N}_/]/u.test(after)) return;
  const end = caret + (/^:(?![\w+-])/.test(after) ? 1 : 0);
  const query = prefix[0].toLowerCase();
  const choices = new Map();
  for (const name of names) {
    if (!name.startsWith(query)) continue;
    const glyph = codes.get(name);
    if (!choices.has(glyph)) choices.set(glyph, name);
    if (choices.size === 6) break;
  }
  if (!choices.size) return;
  // Probe the caret's token so Tab still indents code, even in a nested list.
  const probe = value.slice(0, prefix.index) + "\u0000" + value.slice(end);
  let prose = false;
  try {
    marked.walkTokens(marked.lexer(probe), token => {
      if (token.type === "text" && token.escaped === false && token.text.includes("\u0000")) prose = true;
    });
  } catch { return; }
  if (prose) return { start: prefix.index, end, choices: [...choices.values()] };
}
