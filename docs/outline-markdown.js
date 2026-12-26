// GitHub-flavored Markdown, rendered with the same libraries as room chat.
import { DOMPurify, marked } from "../rooms/vendor.js";

const OPTIONS = { gfm: true, breaks: true };
const ALLOWED = {
  RETURN_DOM_FRAGMENT: true,
  ALLOWED_TAGS: ["p", "br", "strong", "b", "em", "i", "del", "s", "ins", "mark", "sub", "sup", "kbd", "blockquote", "ul", "ol", "li", "pre", "code", "a", "img", "hr", "h1", "h2", "h3", "h4", "h5", "h6", "table", "thead", "tbody", "tr", "th", "td", "input", "details", "summary"],
  ALLOWED_ATTR: ["href", "src", "alt", "title", "start", "align", "type", "checked", "open"],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
};
// Text without any of these reads the same as its source.
const SYNTAX = /[\\`*_~[\]<>&#|!:@\n]|www\.|^\s*(?:$|[-+=]|\d+[.)])|^\s{4}|\s{2,}/;

/** Render Markdown to elements. Scripts, styles and remote images never load. */
export function render(text) {
  if (!SYNTAX.test(text)) {
    const paragraph = document.createElement("p");
    paragraph.textContent = text;
    return paragraph;
  }
  const body = DOMPurify.sanitize(marked.parse(text, OPTIONS), ALLOWED);
  for (const link of body.querySelectorAll("a[href]")) {
    if (!/^(?:https?|mailto):/i.test(link.getAttribute("href"))) { link.replaceWith(...link.childNodes); continue; }
    link.target = "_blank";
    link.rel = "noopener noreferrer";
  }
  for (const image of body.querySelectorAll("img")) {
    const source = image.getAttribute("src") ?? "";
    if (source.startsWith("data:image/")) continue;
    // Loading it would tell the host who is reading. Link to it instead.
    const link = document.createElement("a");
    link.textContent = image.alt || source || "image";
    if (/^https?:/i.test(source) && !image.closest("a")) {
      link.href = source;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.className = "image-link";
    }
    image.replaceWith(link);
  }
  for (const input of body.querySelectorAll("input")) {
    if (input.type !== "checkbox") input.remove();
    else input.disabled = true;
  }
  for (const table of body.querySelectorAll("table")) {
    const scroller = document.createElement("div");
    scroller.className = "table";
    table.replaceWith(scroller);
    scroller.append(table);
  }
  // A comment alone renders as nothing, which would hide the item.
  if (text.trim() && !body.textContent.trim() && !body.querySelector("img, hr, input")) body.textContent = text;
  return body;
}

const NESTED = { strong: "bold", em: "italic", del: "strike", link: "link", heading: "heading", blockquote: "", list: "", list_item: "", paragraph: "", text: "" };
const LEAF = { codespan: "code", code: "code", table: "code", html: "mark", image: "mark", hr: "mark", escape: "" };

/** Split source into { text, kinds } runs for the editor. Their texts add up to the source. */
export function highlight(source) {
  const runs = [];
  const add = (text, kinds) => { if (text) runs.push({ text, kinds: kinds.filter(Boolean) }); };
  const walk = (tokens, text, kinds, gap) => {
    let at = 0;
    for (const token of tokens) {
      // Quoted and indented blocks lose their prefixes, so some never match.
      const start = token.raw ? text.indexOf(token.raw, at) : -1;
      if (start < 0) continue;
      add(text.slice(at, start), [...kinds, gap]);
      at = start + token.raw.length;
      const children = token.type === "list" ? token.items : token.tokens;
      if (children?.length && token.type in NESTED) walk(children, token.raw, [...kinds, NESTED[token.type]], "mark");
      else add(token.raw, [...kinds, LEAF[token.type]]);
    }
    add(text.slice(at), [...kinds, gap]);
  };
  if (!SYNTAX.test(source)) add(source, []);
  else walk(marked.lexer(source, OPTIONS), source, [], "");
  return runs;
}

/** What remains of the source for page titles, breadcrumbs and labels. */
export function plain(source) {
  const read = tokens => tokens.map(token => {
    if (token.type === "list") return token.items.map(item => read(item.tokens)).join(" ");
    if (token.type === "table") return [token.header, ...token.rows].flat().map(cell => read(cell.tokens)).join(" ");
    if (token.type === "html" || token.type === "hr" || token.type === "space") return " ";
    if (token.type === "br") return " ";
    return token.tokens ? read(token.tokens) + (token.type === "paragraph" ? " " : "") : token.text ?? "";
  }).join("");
  if (!SYNTAX.test(source)) return source.trim();
  return read(marked.lexer(source, OPTIONS)).replace(/\s+/g, " ").trim() || source.trim();
}

/** Whether Enter at the caret should continue a code block or table. */
export function continues(source, caret) {
  const line = source.slice(source.lastIndexOf("\n", caret - 1) + 1, caret);
  if (/^\s*\|./.test(line)) return true;
  let fence = null;
  let end = 0;
  for (const text of source.slice(0, caret).split("\n")) {
    end += text.length + 1;
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text);
    if (!match) continue;
    if (!fence) { if (match[1][0] === "~" || !match[2].includes("`")) fence = match[1]; }
    else if (match[1][0] === fence[0] && match[1].length >= fence.length && !match[2].trim()) fence = null;
  }
  return fence !== null;
}

/** Find the source position behind a position in the rendered text. */
export function sourceOffset(source, rendered, offset) {
  if (!rendered.slice(offset).trim()) return source.length;
  let at = 0;
  for (const c of rendered.slice(0, offset)) {
    if (/\s/.test(c)) continue;
    const found = source.indexOf(c, at);
    if (found >= 0) at = found + c.length;
  }
  if (/\s$/.test(rendered.slice(0, offset)) && /\s/.test(source[at] ?? "")) at++;
  return at;
}
