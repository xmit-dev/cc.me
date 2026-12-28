import { DOMPurify, marked } from "/rooms/vendor.js";
import { EmojiRenderer } from "/rooms/shortcodes.js";
import hljs from "./highlight-11.11.1/common.js";

const startsLine = (source, offset) => offset === 0 || source[offset - 1] === "\n";

// Marked removes list and quote prefixes but keeps the line breaks. Follow
// the selected lines down to a single code block, excluding the fences.
function codeLines(tokens, first, last) {
  for (const token of tokens) {
    const lines = token.raw.split("\n");
    const breaks = lines.length - 1;
    if (last <= breaks && token.type === "code") {
      const selected = lines.slice(first, last + 1);
      if (token.codeBlockStyle === "indented") {
        if (last === breaks && !lines[last]) return;
        return selected.map(line => line.replace(/^(?: {4}| {0,3}\t)/, ""));
      }
      if (!first) return;
      const [, indent, fence] = /^( *)(`+|~+)/.exec(lines[0]);
      const close = lines.at(-1) ? breaks : breaks - 1;
      const marker = /^ {0,3}(`+|~+)[ \t]*$/.exec(lines[close])?.[1];
      if (close > 0 && last >= close && marker?.startsWith(fence)) return;
      return selected.map(line => line.startsWith(indent) ? line.slice(indent.length) : line);
    }
    if (last <= breaks && ["list", "list_item", "blockquote"].includes(token.type)) {
      const selected = codeLines(token.items || token.tokens, first, last);
      if (selected) return selected;
    }
    first -= breaks;
    last -= breaks;
    if (first < 0) return;
  }
}

// Return the source offset after each line's Markdown prefix.
export function codeLineStarts(source, start, end = start) {
  // A selection ending at column zero stops on the preceding line.
  const stop = Math.max(start, end - 1);
  const first = source.slice(0, start).split("\n").length - 1;
  const last = first + source.slice(start, stop).split("\n").length - 1;
  let lines;
  try {
    lines = codeLines(marked.lexer(source), first, last);
  } catch {
    // Keep deeply nested Markdown editable even if the parser overflows.
    return;
  }
  if (!lines) return;
  let offset = source.slice(0, start).lastIndexOf("\n") + 1;
  const positions = [];
  for (const line of lines) {
    const next = source.indexOf("\n", offset);
    const raw = source.slice(offset, next < 0 ? source.length : next);
    let prefix = raw.length - line.length;
    if (!raw.endsWith(line)) {
      // Marked can expand tabs in list and quote indentation. Keep a tab
      // spanning the boundary with the Markdown prefix.
      const text = line.trimStart();
      if (!raw.endsWith(text)) return;
      const columns = [0];
      for (const c of raw.slice(0, raw.length - text.length)) {
        const col = columns.at(-1);
        columns.push(col + (c === "\t" ? 4 - col % 4 : 1));
      }
      const width = columns.at(-1) - (line.length - text.length);
      prefix = columns.findIndex(col => col >= width);
    }
    positions.push(offset + prefix);
    offset = next + 1;
  }
  return positions;
}

// Tag candidate markers with their source offsets. Marked strips indentation
// and quote prefixes but preserves these tags on actual tasks, skipping code.
function taskOffsets(source) {
  const tagged = source.replace(/\[[ xX]?\](?=[ \t]|$)/gm, (marker, offset) => {
    const bare = startsLine(source, offset);
    if (!bare && marker === "[]") return marker;
    return (bare ? "- " : "") + "[ ] " + offset + " ";
  });
  const offsets = [];
  try {
    marked.walkTokens(marked.lexer(tagged), token => {
      if (token.type === "list_item" && token.task) offsets.push(Number.parseInt(token.text, 10));
    });
  } catch {
    // Let the editor save the original source if parsing fails.
    return [];
  }
  return offsets;
}

// GFM previews and exports need a list bullet. Marked also requires some
// content after a task marker, even when the task has no label yet.
export function taskMarkdown(source) {
  if (!/^\[[ xX]?\](?=[ \t]|$)|\[[ xX]\][ \t]*$/m.test(source)) return source;
  const offsets = new Set(taskOffsets(source));
  return source.replace(/\[[ xX]?\][ \t]*/g, (marker, offset) => {
    if (!offsets.has(offset)) return marker;
    const next = source[offset + marker.length];
    return (startsLine(source, offset) ? "- " : "") + marker.replace("[]", "[ ]") +
      (!next || next === "\n" ? " &nbsp;" : "");
  });
}

// Ignore a stale root flag if a concurrent move has nested the node.
export function isParagraph(item) {
  return !item.parent && item.meta.plain === true;
}

// Descendants gain one list level, including the children of a paragraph.
export function outlineText(items, format) {
  const lines = [];
  let afterParagraph = false;
  function write(item, level) {
    if (lines.length && (afterParagraph || !level)) lines.push("");
    lines.push(format(item.meta.text || "", level));
    afterParagraph = !level;
    for (const child of item.children) write(child, level + 1);
  }
  for (const item of items) write(item, isParagraph(item) ? 0 : 1);
  return lines.join("\n");
}

export function outlineMarkdown(items) {
  return outlineText(items, (text, level) => {
    if (!level) return text;
    const indent = "  ".repeat(level - 1);
    const source = taskMarkdown(text).replace(/^- (?=\[[ xX]\] )/, "");
    return indent + "- " + source.replaceAll("\n", "\n" + indent + "  ");
  });
}

let expanded;
export function expandTasks(editor, event, id) {
  const last = expanded;
  expanded = null;
  if (!event?.inputType?.startsWith("insert") || event.isComposing) return;
  const { value, selectionEnd: end } = editor;
  // Typing "[] Buy milk" should give the same result as pasting it.
  if (last && last.id === id && end === last.end + 1 && value.slice(last.start, last.end) === "[ ] ") {
    if (event.data === " ") editor.setRangeText("", last.end, end, "end");
    if (event.data === "(" || event.data === "[") editor.setRangeText("[]", last.start, last.end, "preserve");
    return;
  }
  // Also recognize [] typed immediately before an existing line of text.
  const beforeText = startsLine(value, end - 2) && value.slice(end - 2, end) === "[]" &&
    end < value.length && !/[\s[(]/.test(value[end]);
  const candidate = beforeText ? value.slice(0, end) + " " + value.slice(end) : value;
  if (!/^\[\](?=[ \t]|$)/m.test(candidate)) return;
  for (const offset of taskOffsets(candidate).reverse()) {
    if (beforeText && offset !== end - 2) continue;
    if (value.slice(offset, offset + 2) !== "[]") continue;
    const marker = /[ \t]/.test(value[offset + 2]) ? "[ ]" : "[ ] ";
    editor.setRangeText(marker, offset, offset + 2, "preserve");
    if (end === offset + 2) {
      const caret = offset + marker.length;
      editor.setSelectionRange(caret, caret);
      expanded = { id, start: offset, end: caret };
    }
  }
}

class OutlineRenderer extends EmojiRenderer {
  // Keep the original token for mapping contributor marks and caret positions.
  emoji(glyph, code) {
    return `<span class="emoji" title="${code}">${glyph}</span>`;
  }

  code(token) {
    const language = token.lang?.trim().split(/\s+/, 1)[0].toLowerCase();
    if (!language || !hljs.getLanguage(language)) return super.code({ text: token.text });
    const { value } = hljs.highlight(token.text, { language, ignoreIllegals: true });
    // Both the code and the generated spans go through the same sanitizer.
    return super.code({ text: value, escaped: true, lang: language });
  }

  html({ text }) {
    return this.text({ text });
  }

  image(token) {
    const href = token.href.trim();
    const inline = /^data:image\/(?:png|jpeg|gif|webp|avif);base64,/i.test(href);
    if (inline || (href && !href.startsWith("#") && URL.canParse(href, location.href) &&
        /^https?:$/.test(new URL(href, location.href).protocol))) return super.image(token);
    return this.text({ text: token.text });
  }
}

export function renderMarkdown(source, editable = false) {
  let html;
  try {
    html = marked.parse(taskMarkdown(source), { gfm: true, breaks: true, renderer: new OutlineRenderer() });
  } catch {
    // Pathological nesting can exceed the parser's stack. Keep the node editable.
    const text = document.createDocumentFragment();
    text.append(source);
    return text;
  }
  const body = DOMPurify.sanitize(html, {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: ["p", "br", "strong", "em", "del", "blockquote", "ul", "ol", "li", "input",
      "pre", "code", "span", "a", "img", "hr", "h1", "h2", "h3", "h4", "h5", "h6",
      "table", "thead", "tbody", "tr", "th", "td"],
    ALLOWED_ATTR: ["href", "src", "alt", "title", "start", "type", "checked", "align", "class"],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
  });
  for (const image of body.querySelectorAll("img")) {
    image.referrerPolicy = "no-referrer";
    image.decoding = "async";
  }
  for (const link of body.querySelectorAll("a")) {
    if (!/^(?:https?:\/\/|mailto:)/i.test(link.getAttribute("href"))) {
      link.replaceWith(...link.childNodes);
      continue;
    }
    link.target = "_blank";
    link.rel = "noopener noreferrer";
  }
  for (const [index, box] of body.querySelectorAll('input[type="checkbox"]').entries()) {
    box.disabled = !editable;
    box.dataset.task = index;
    box.closest("li")?.classList.add("task-list-item");
    const label = box.parentElement.textContent.trim().split("\n", 1)[0];
    box.setAttribute("aria-label", label || `Task ${index + 1}`);
  }
  return body;
}

export function toggleTask(source, index) {
  const offset = taskOffsets(source)[index];
  if (!Number.isInteger(offset)) return source;
  return source.slice(0, offset) + source.slice(offset).replace(/^\[[ xX]?\]/,
    marker => /x/i.test(marker) ? "[ ]" : "[x]");
}
