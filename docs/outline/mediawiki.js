import { marked } from "/rooms/vendor.js";
import { replaceShortcodes } from "/rooms/shortcodes.js";
import { outlineText, taskMarkdown } from "./markdown.js";

// Escape wiki markup in literal text, including templates and signatures.
// Keep each node on one physical line so line breaks never end the list.
function literal(value, newline = "<br />") {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replace(/[{}[\]'~_]/g, c => "&#" + c.charCodeAt(0) + ";")
    .replace(/\r\n?|\n/g, newline);
}

function link(token) {
  const label = token.autolink ? literal(token.text) : render(token.tokens);
  const target = token.href.trim();
  if (!/^(?:https?:\/\/|mailto:)/i.test(target) || !URL.canParse(target)) return label;
  // A URL containing ] or a space must not be able to end the link.
  const href = target.replace(/[\x00-\x20\x7f{}[\]<>"'|~]|_(?=_)/g,
    c => "%" + c.charCodeAt(0).toString(16).padStart(2, "0"));
  return "[" + href + " " + (label || literal(target)) + "]";
}

function render(tokens) {
  return tokens.map(token => {
    switch (token.type) {
      case "text":
        if (token.tokens) return render(token.tokens);
        // Keep named Markdown entities such as &amp; and the blank task's &nbsp;.
        return literal(token.escaped ? token.text : replaceShortcodes(token.text)).replace(/&amp;([a-z][a-z0-9]*;)/gi, "&$1");
      case "escape": case "html": return literal(token.text);
      case "br": return "<br />";
      case "space": return "<br /><br />";
      case "hr": return "<hr />";
      case "def": return "";
      case "paragraph": return render(token.tokens);
      case "heading": return "<h" + token.depth + ">" + render(token.tokens) + "</h" + token.depth + ">";
      case "strong": return "'''" + render(token.tokens) + "'''";
      case "em": return "''" + render(token.tokens) + "''";
      case "del": return "<del>" + render(token.tokens) + "</del>";
      case "blockquote": return "<blockquote>" + render(token.tokens) + "</blockquote>";
      case "codespan": return "<code><nowiki>" + literal(token.text) + "</nowiki></code>";
      case "code": {
        const language = token.lang?.split(/\s+/, 1)[0];
        const attr = language && /^[a-z0-9+.-]+$/i.test(language) ? ' class="language-' + language + '"' : "";
        return "<pre" + attr + ">" + literal(token.text, "&#10;") + "</pre>";
      }
      // External images are links, so importing the outline needs no uploads.
      case "image": case "link": return link(token);
      case "checkbox": return token.checked ? "☑ " : "☐ ";
      case "list": {
        const tag = token.ordered ? "ol" : "ul";
        const start = token.ordered && token.start !== 1 ? ' start="' + token.start + '"' : "";
        const items = token.items.map(item => "<li>" + render(item.tokens) + "</li>");
        return "<" + tag + start + ">" + items.join("") + "</" + tag + ">";
      }
      case "table": {
        const row = (cells, tag) => "<tr>" + cells.map(cell =>
          "<" + tag + ">" + render(cell.tokens) + "</" + tag + ">").join("") + "</tr>";
        return '<table class="wikitable">' + row(token.header, "th") +
          token.rows.map(cells => row(cells, "td")).join("") + "</table>";
      }
      default: return literal(token.raw);
    }
  }).join("");
}

function node(source, level) {
  try {
    const tokens = marked.lexer(taskMarkdown(source), { gfm: true, breaks: true });
    const [list] = tokens;
    // Drop a redundant outline marker or one added for bare task shorthand.
    // An explicit list in a standalone block keeps its own marker.
    if ((level || /^\[[ xX]?\]/.test(source)) && tokens.length === 1 &&
        list.type === "list" && !list.ordered && list.items.length === 1 && list.items[0].task) {
      return render(list.items[0].tokens);
    }
    return render(tokens);
  } catch {
    // Match the preview fallback for very deeply nested Markdown.
    return literal(source);
  }
}

export function mediaWiki(title, items) {
  const body = outlineText(items, (text, level) => {
    const value = node(text, level);
    if (level) return "*".repeat(level) + " " + value;
    // A literal tag such as #project must not start a numbered wiki list.
    return value.replace(/^[*#:;=]/, c => "&#" + c.charCodeAt(0) + ";");
  });
  return "== " + literal(title) + " ==\n" + (items.length ? "\n" + body + "\n" : "");
}
