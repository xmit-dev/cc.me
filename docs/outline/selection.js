import { outlineMarkdown } from "./markdown.js";

const $ = selector => document.querySelector(selector);
const type = "application/x-cc-me-outline+json";

// A Markdown list inside one node can look exactly like a nested outline.
// Keep the original text and node boundaries alongside the portable list.
export function readNodes(clipboard) {
  const json = clipboard?.getData(type);
  if (!json) return;
  function valid(items, depth) {
    return depth < 256 && Array.isArray(items) && items.every(item =>
      typeof item?.meta?.text === "string" && valid(item.children, depth + 1));
  }
  try {
    const items = JSON.parse(json);
    if (valid(items, 0) && items.length) return items;
  } catch { /* Leave unrecognized clipboard data to the browser. */ }
}

export function setupSelection({ list, rows, visible, focusPreview, editable, removeNodes }) {
  const bar = $("#selection");
  const copy = $("#copy-nodes");
  const ids = new Set();
  let anchor;

  function refresh() {
    for (const id of ids) if (!rows.has(id) || rows.get(id).hidden) ids.delete(id);
    if (!ids.size) anchor = null;
    bar.hidden = !ids.size;
    list.classList.toggle("selecting", !!ids.size);
    $("#selected-count").textContent = ids.size + " selected";
    copy.querySelector("span").textContent = "Copy";
    for (const [id, li] of rows) {
      const row = li.firstElementChild;
      row.classList.toggle("selected", ids.has(id));
      const bullet = row.querySelector(".bullet");
      bullet.ariaPressed = ids.size ? String(ids.has(id)) : null;
      if (bullet.draggable) {
        bullet.ariaLabel = ids.size ? "Select branch" : "Node actions";
        bullet.title = ids.size ? "Toggle branch selection" : "Drag to move or click for actions";
      }
    }
  }

  function clear() {
    if (!ids.size) return;
    ids.clear();
    refresh();
  }

  // Include folded children. A search hides unrelated paths on the li itself.
  function mark(li, include) {
    const id = li.dataset.id;
    if (li.hidden) return;
    if (include) ids.add(id);
    else ids.delete(id);
    for (const child of li.lastElementChild.children) mark(child, include);
  }

  function focus(id) {
    focusPreview(id);
    window.getSelection().removeAllRanges();
    refresh();
  }

  function toggle(id) {
    anchor = id;
    mark(rows.get(id), !ids.has(id));
    focus(id);
  }

  function range(order, from, to) {
    anchor = order.includes(from) ? from : to;
    const a = order.indexOf(anchor), b = order.indexOf(to);
    ids.clear();
    // Shift extends one visible row at a time. Folded branches are one row.
    for (const id of order.slice(Math.min(a, b), Math.max(a, b) + 1)) {
      const li = rows.get(id);
      if (li.lastElementChild.hidden) mark(li, true);
      else ids.add(id);
    }
    focus(to);
  }

  function selecting(event) {
    if (event.target.closest("a, input, textarea, .toggle, .count, .row-add")) return false;
    const bullet = event.target.closest(".bullet");
    return event.shiftKey || event.ctrlKey || event.metaKey || (bullet && (ids.size || !bullet.draggable));
  }

  // Suppress the browser's Shift-click text range and the bullet's popover.
  list.onmousedown = event => {
    if (selecting(event)) event.preventDefault();
  };
  function click(event, id, current) {
    if (!selecting(event)) return false;
    event.preventDefault();
    if (event.shiftKey) range(visible(), anchor || current, id);
    else toggle(id);
    return true;
  }

  function keydown(event, id) {
    const { key, shiftKey, altKey, ctrlKey, metaKey, target } = event;
    if (event.isComposing || altKey) return false;
    const editing = target.matches("textarea");
    if (editable && ids.size && !editing && !shiftKey && window.getSelection().isCollapsed) {
      if ((ctrlKey || metaKey) && key.toLowerCase() === "x") {
        event.preventDefault();
        cut();
        return true;
      }
      if (!ctrlKey && !metaKey && (key === "Backspace" || key === "Delete")) {
        event.preventDefault();
        remove(key);
        return true;
      }
    }
    if (ctrlKey || metaKey) {
      if (editing || shiftKey || key.toLowerCase() !== "a") return false;
      const order = visible();
      range(order, order[0], order.at(-1));
    } else {
      if (!["ArrowUp", "ArrowDown"].includes(key)) return false;
      // Escape leaves focus on the preview. Keep ordinary arrows in the
      // outline without taking them away from text fields or other controls.
      if (!shiftKey && !target.matches(".content")) return false;
      // Preserve text selection until the caret reaches the edge of a node.
      const down = key === "ArrowDown";
      if (editing && (target.selectionStart !== target.selectionEnd ||
          target.selectionStart !== (down ? target.value.length : 0))) return false;
      const order = visible();
      const next = order[order.indexOf(id) + (down ? 1 : -1)] || id;
      if (shiftKey) range(order, anchor || id, next);
      else if (ids.size) range(order, next, next);
      else focusPreview(next);
      if (next !== id) rows.get(next).firstElementChild.scrollIntoView({ block: "nearest" });
    }
    event.preventDefault();
    return true;
  }

  // Walk the live tree once, in outline order, even after a collaborator moves
  // a node. Selected descendants stay nested and never appear twice.
  function branches(ul = list, items = []) {
    for (const li of ul.children) {
      const id = li.dataset.id;
      const children = ids.has(id) ? [] : items;
      if (ids.has(id)) {
        const meta = { text: li.source };
        if (li.classList.contains("plain")) meta.plain = true;
        items.push({ id, meta, children });
      }
      branches(li.lastElementChild, children);
    }
    return items;
  }

  function remove(command) {
    const selected = new Set(ids);
    clear();
    removeNodes(selected, command);
  }

  let copied = false;
  function write(event) {
    if (!ids.size || event.defaultPrevented || !event.clipboardData || !window.getSelection().isCollapsed) return;
    const items = branches();
    event.clipboardData.setData("text/plain", outlineMarkdown(items));
    event.clipboardData.setData(type, JSON.stringify(items, ["meta", "text", "plain", "children"]));
    event.preventDefault();
    copied = true;
    copy.querySelector("span").textContent = "Copied";
    if (event.type === "cut") remove("Cut");
  }

  // Previews aren't native cut targets. WebKit returns false for a handled
  // copy event, so check that our handler actually wrote both formats.
  function cut() {
    copied = false;
    document.execCommand("copy");
    if (copied) remove("Cut");
  }
  document.addEventListener("copy", write);
  $("#cut-nodes").hidden = $("#delete-nodes").hidden = !editable;
  if (editable) {
    document.addEventListener("cut", write);
    $("#cut-nodes").onclick = cut;
    $("#delete-nodes").onclick = () => remove("Delete");
  }
  bar.onkeydown = event => { keydown(event, anchor); };
  copy.onclick = () => document.execCommand("copy");
  $("#clear-selection").onclick = clear;
  function clearOutside(event) {
    if (!event.target.closest("#tree, #selection")) clear();
  }
  document.addEventListener("pointerdown", clearOutside);
  document.addEventListener("focusin", clearOutside);
  window.addEventListener("hashchange", clear);

  return {
    toggle, clear, refresh, click, keydown,
    get size() { return ids.size; },
    get last() { return ids.size ? branches().at(-1)?.id : null; },
  };
}
