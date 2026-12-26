// Text helpers without DOM or CRDT dependencies.

/** The single replacement that turns one string into another, near the caret. */
export function difference(before, after, caret = after.length) {
  const shortest = Math.min(before.length, after.length);
  let end = 0;
  // Everything behind the caret is unchanged, so repeated letters resolve there.
  while (end < after.length - caret && end < shortest && before.at(-1 - end) === after.at(-1 - end)) end++;
  let start = 0;
  while (start < shortest - end && before[start] === after[start]) start++;
  while (end < shortest - start && before.at(-1 - end) === after.at(-1 - end)) end++;
  // Keep surrogate pairs whole.
  if (start && /[\uD800-\uDBFF]/.test(before[start - 1])) start--;
  if (end && /[\uDC00-\uDFFF]/.test(before.at(-end))) end--;
  return { index: start, remove: before.length - start - end, insert: after.slice(start, after.length - end) };
}

const MARKER = /^(?:[-*+•◦▪‣–]|\d{1,9}[.)])(?=\s|$)/u;
const TASK = /^\[([ xX])\](?:\s+|$)/;
const HEADING = /^(#{1,6})(?=\s)/;
const FENCE = /^(`{3,}(?!.*`)|~{3,})/;

/** Split "[x] text" into its task state and the remaining text. */
export function parseTask(text) {
  const box = TASK.exec(text);
  return box ? { task: box[1] === " " ? "open" : "done", text: text.slice(box[0].length) } : { task: null, text };
}

function measure(line) {
  let columns = 0;
  let length = 0;
  for (const c of line) {
    if (c === "\t") columns = (Math.floor(columns / 4) + 1) * 4;
    else if (c === " " || c === "\u00a0") columns++;
    else break;
    length++;
  }
  return { columns, text: line.slice(length) };
}

function dedent(line, columns) {
  const { columns: found, text } = measure(line);
  return " ".repeat(Math.max(0, found - columns)) + text;
}

/**
 * Turn pasted text into { text, task, children } items. Lists nest by
 * indentation and headings contain what follows them. Code blocks, tables,
 * quotes and indented continuations stay inside one item, as in Markdown.
 */
export function parseItems(source) {
  const root = { children: [] };
  const stack = [{ indent: -Infinity, item: root }];
  let fence = null;
  let blank = 0;
  for (const line of source.replace(/\r\n?/g, "\n").split("\n")) {
    const top = stack.at(-1);
    if (fence) {
      const text = dedent(line, fence.strip);
      top.item.text += "\n" + text;
      if (text.trimEnd() === fence.mark || (text.startsWith(fence.mark) && !text.trimEnd().replaceAll(fence.mark[0], ""))) fence = null;
      continue;
    }
    if (!line.trim()) { blank++; continue; }
    const { columns, text: content } = measure(line);
    const marker = MARKER.exec(content)?.[0];
    const quoted = !marker && /^[|>]/.exec(content)?.[0];
    if (!marker && top.strip !== undefined && columns >= top.strip) {
      const text = dedent(line, top.strip).trimEnd();
      top.item.text += "\n".repeat(blank + 1) + text;
      const open = FENCE.exec(text);
      if (open) fence = { mark: open[0], strip: top.strip };
    } else if (quoted && !blank && top.quoted === quoted && columns === top.indent) {
      top.item.text += "\n" + content.trimEnd();
    } else {
      const heading = !marker && HEADING.exec(content);
      const indent = heading ? heading[1].length - 10 : columns;
      const body = marker ? content.slice(marker.length).trimStart() : content;
      const item = { ...parseTask(body.trimEnd()), children: [] };
      while (stack.at(-1).indent >= indent) stack.pop();
      stack.at(-1).item.children.push(item);
      const entry = { indent, item, quoted };
      // Deeper lines without a marker of their own continue a list item.
      if (marker) entry.strip = columns + marker.length + 1;
      stack.push(entry);
      const open = FENCE.exec(item.text);
      if (open) fence = { mark: open[0], strip: entry.strip ?? columns };
    }
    blank = 0;
  }
  return root.children;
}

const BOXES = { open: "[ ] ", done: "[x] " };

/** Write items as a Markdown list that parseItems reads back. */
export function formatItems(items, depth = 0) {
  const indent = "  ".repeat(depth);
  return items.map(({ text, task, children }) => {
    const body = text.replace(/\n(?!\n|$)/g, `\n${indent}  `);
    return `${indent}- ${BOXES[task] ?? ""}${body}\n${formatItems(children, depth + 1)}`;
  }).join("");
}
