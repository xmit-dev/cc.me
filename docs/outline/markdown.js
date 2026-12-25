import { DOMPurify, marked } from "/rooms/vendor.js";

class OutlineRenderer extends marked.Renderer {
  html({ text }) {
    return this.text({ text });
  }

  // Opening a shared outline must not send requests to other sites.
  image(token) {
    if (/^data:image\/(?:png|jpeg|gif|webp|avif);base64,/i.test(token.href)) {
      return super.image(token);
    }
    return this.link({ ...token, autolink: true, text: token.text || "Open image" });
  }
}

export function renderMarkdown(source, editable = false) {
  let html;
  try {
    html = marked.parse(source, { gfm: true, breaks: true, renderer: new OutlineRenderer() });
  } catch {
    // Pathological nesting can exceed the parser's stack. Keep the node editable.
    const text = document.createDocumentFragment();
    text.append(source);
    return text;
  }
  const body = DOMPurify.sanitize(html, {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: ["p", "br", "strong", "em", "del", "blockquote", "ul", "ol", "li", "input",
      "pre", "code", "a", "img", "hr", "h1", "h2", "h3", "h4", "h5", "h6",
      "table", "thead", "tbody", "tr", "th", "td"],
    ALLOWED_ATTR: ["href", "src", "alt", "title", "start", "type", "checked", "align"],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
  });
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
  // Marked strips indentation and blockquote prefixes. Label potential markers
  // with their original offsets, then count only actual tasks, skipping code.
  const tagged = source.replace(/\[[ xX]\][ \t]+(?=\S)/g, (match, offset) => `${match}${offset} `);
  let position;
  marked.walkTokens(marked.lexer(tagged), token => {
    if (token.type === "list_item" && token.task && index-- === 0) {
      position = Number.parseInt(token.text, 10) + 1;
    }
  });
  if (!Number.isInteger(position)) return source;
  const mark = source[position] === " " ? "x" : " ";
  return source.slice(0, position) + mark + source.slice(position + 1);
}
