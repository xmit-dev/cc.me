import init, { LoroDoc, LoroText, UndoManager } from "./loro-1.21.3/loro.js";
import { renderMarkdown, toggleTask } from "./markdown.js";
import { Sync } from "./sync.js";

const $ = selector => document.querySelector(selector);
const list = $("#tree");
const title = $("#title");
const query = $("#query");
const formatToggle = $("#format-toggle");
const editor = document.createElement("textarea");
editor.rows = 1;
editor.dir = "auto";
editor.placeholder = "Write in Markdown…";
editor.setAttribute("aria-label", "Node Markdown");

let doc, tree, heading, sync, undo;
let active, selected, lastInput;
const rows = new Map();
const folded = new Set();

function status(state) {
  const box = $("#status");
  const label = {
    saved: sync.editable ? "Saved" : "Up to date", saving: "Saving…", offline: "Offline",
    unsaved: "Not saved", large: "Not saved",
  };
  box.hidden = false;
  box.dataset.state = state;
  box.querySelector("span").textContent = label[state];
  $("#notice").textContent = {
    unsaved: "Couldn’t save. Keep this tab open while we reconnect.",
    offline: "Connection lost. Retrying…",
    large: "This outline is too large to sync. Download a Markdown copy from More options.",
  }[state] || "";
  const pending = !sync.version;
  for (const button of document.querySelectorAll(".share-row button")) button.disabled = pending;
  $(".feedback").textContent = pending ? "Waiting for the first save…" : "";
}

function create(source = "", parent, index) {
  const node = tree.createNode(parent, index);
  node.data.setContainer("text", new LoroText()).update(source);
  folded.delete(parent);
  return node.id;
}

async function start() {
  await init();
  doc = new LoroDoc();
  tree = doc.getTree("outline");
  heading = doc.getText("title");
  sync = new Sync(doc, merge, status);
  const blank = !sync.access;
  if (blank) sync.changed();
  else await sync.open();
  if (sync.editable) undo = new UndoManager(doc, { mergeInterval: 0 });
  title.readOnly = !sync.editable;
  $("#mode").hidden = sync.editable;
  $("#editing").hidden = $("#add").hidden = !sync.editable;
  $("#empty").hidden = sync.editable;
  $("#share").disabled = false;
  $("#document").hidden = false;
  $("#loading").hidden = true;
  render();
  if (blank) title.focus();
}

function resize(input) {
  input.style.height = "auto";
  input.style.height = input.scrollHeight + "px";
}

function resizeFields() {
  resize(title);
  if (active) resize(editor);
}
window.addEventListener("resize", resizeFields);
document.fonts.ready.then(resizeFields);

function node(id) { return tree.getNodeByID(id); }
function text(id) { return node(id).data.get("text"); }

function preview(li, source) {
  if (li.source === source) return;
  li.source = source;
  li.querySelector(".content").replaceChildren(renderMarkdown(source, sync.editable));
}

// Keep existing rows (including the focused textarea) when neighbors change.
function branch(item) {
  let li = rows.get(item.id);
  if (!li) {
    li = $("#row").content.firstElementChild.cloneNode(true);
    li.dataset.id = item.id;
    rows.set(item.id, li);
    const bullet = li.querySelector(".bullet");
    if (sync.editable) {
      bullet.title = "Drag to move or click for actions";
      li.querySelector(".content").tabIndex = 0;
    } else {
      bullet.disabled = true;
      bullet.draggable = false;
      bullet.removeAttribute("popovertarget");
      bullet.setAttribute("aria-hidden", "true");
      li.querySelector(".row-add").remove();
    }
  }
  const row = li.firstElementChild;
  const toggle = row.querySelector(".toggle");
  const count = row.querySelector(".count");
  const children = item.children.length;
  const collapsed = children > 0 && folded.has(item.id);
  toggle.disabled = !children;
  toggle.ariaExpanded = String(!collapsed);
  toggle.ariaLabel = toggle.title = collapsed ? "Expand" : "Collapse";
  count.hidden = !collapsed;
  count.textContent = children;
  count.ariaLabel = "Show " + plural(children, "child", "children");
  li.lastElementChild.hidden = collapsed;
  preview(li, item.meta.text || "");
  li.item = item;
  return li;
}

function plural(n, singular, multiple = singular + "s") {
  return n + " " + (n === 1 ? singular : multiple);
}

function stats() {
  let words = 0;
  for (const li of rows.values()) {
    const source = li.dataset.id === active ? editor.value : li.source;
    words += source.match(/[\p{Letter}\p{Number}][^\s]*/gu)?.length || 0;
  }
  $("#nodes").textContent = plural(rows.size, "node");
  $("#words").textContent = plural(words, "word");
  document.title = (title.value.trim() || "Untitled outline") + " · Outliner · cc.me";
  if (undo) {
    $('[data-action="undo"]').disabled = !undo.canUndo();
    $('[data-action="redo"]').disabled = !undo.canRedo();
  }
}

function render() {
  const value = heading.toString();
  if (value !== title.value) title.value = value;
  const seen = new Set();
  let open = false, parents = false;
  function reconcile(ul, items) {
    let next = ul.firstElementChild;
    for (const item of items) {
      const li = branch(item);
      seen.add(item.id);
      if (item.children.length) {
        parents = true;
        if (!folded.has(item.id)) open = true;
      }
      if (li !== next) ul.insertBefore(li, next);
      next = li.nextElementSibling;
      reconcile(li.lastElementChild, item.children);
    }
  }
  reconcile(list, tree.toJSON());
  for (const [id, li] of rows) {
    if (!seen.has(id)) {
      li.remove();
      rows.delete(id);
      folded.delete(id);
    }
  }
  if (!seen.has(selected)) selected = null;
  if (active && !seen.has(active)) finish();
  const fold = $("#fold-all");
  fold.disabled = !parents;
  fold.ariaLabel = fold.title = open ? "Collapse all" : "Expand all";
  fold.querySelector("use").setAttribute("href", open ? "#i-fold" : "#i-unfold");
  stats();
  resizeFields();
  if (query.value) search();
}

// Resolve both ends against Loro character IDs after a remote edit.
function merge(snapshot) {
  const input = active ? editor : document.activeElement === title ? title : null;
  const source = active ? text(active) : heading;
  const id = active;
  const cursors = input && [input.selectionStart, input.selectionEnd].map(i => source.getCursor(i));
  doc.import(snapshot);
  render();
  if (!input || (id && !rows.get(id)?.getClientRects().length)) return;
  const positions = cursors.map(c => c && doc.getCursorPos(c)?.offset);
  if (id) edit(id, ...positions);
  else input.setSelectionRange(...positions);
}

function save(input) {
  // Coalesce typing, but give each tree command its own undo step.
  undo.setMergeInterval(input && lastInput === input ? 650 : 0);
  lastInput = input;
  doc.commit();
  sync.changed();
  if (input) stats();
  else render();
}

function edit(id, start, end = start) {
  if (!sync.editable || !rows.get(id)?.getClientRects().length) return;
  if (active !== id) {
    finish();
    const row = rows.get(id).firstElementChild;
    const content = row.querySelector(".content");
    content.hidden = true;
    content.after(editor);
    active = selected = id;
  }
  const source = text(id).toString();
  if (source !== editor.value) editor.value = source;
  resize(editor);
  editor.focus({ preventScroll: true });
  editor.setSelectionRange(start ?? source.length, end ?? source.length);
  editor.scrollIntoView({ block: "nearest" });
}

function finish() {
  if (!active) return;
  const id = active;
  active = null;
  editor.remove();
  const li = rows.get(id);
  if (!li) return;
  li.querySelector(".content").hidden = false;
  if (tree.isNodeDeleted(id) === false) preview(li, text(id).toString());
}

editor.onblur = finish;
editor.oninput = () => {
  text(active).update(editor.value);
  resize(editor);
  save(active);
};
title.oninput = () => {
  heading.update(title.value);
  resize(title);
  save("title");
};

function add(after, child = false) {
  const target = after && rows.get(after)?.item;
  const id = child ? create("", after) : create("", target?.parent ?? undefined, target ? target.index + 1 : undefined);
  save();
  edit(id);
}

title.onkeydown = event => {
  if (!sync.editable || event.isComposing) return;
  if (event.key === "Escape") title.blur();
  if (["Enter", "ArrowDown", "Tab"].includes(event.key) && !event.shiftKey) {
    event.preventDefault();
    if (list.firstElementChild) edit(list.firstElementChild.dataset.id, 0);
    else add();
  }
};
$("#add").onclick = () => add();

function visible() {
  return [...list.querySelectorAll(".branch")].filter(li => !li.closest("ul[hidden]")).map(li => li.dataset.id);
}

function toggle(id, collapse = !folded.has(id)) {
  if (!rows.get(id).item.children.length) return;
  if (collapse) folded.add(id);
  else folded.delete(id);
  render();
}

$("#fold-all").onclick = event => {
  const close = event.currentTarget.ariaLabel === "Collapse all";
  folded.clear();
  if (close) for (const [id, li] of rows) if (li.item.children.length) folded.add(id);
  render();
};

function move(id, action) {
  if (!rows.get(id)?.getClientRects().length) return;
  const current = node(id);
  const parent = current.parent();
  const siblings = parent?.children() ?? tree.roots();
  const previous = siblings[current.index() - 1];
  const next = siblings[current.index() + 1];
  if (action === "indent" && previous) {
    current.move(previous);
    folded.delete(previous.id);
  } else if (action === "outdent" && parent) current.moveAfter(parent);
  else if (action === "up" && previous) current.moveBefore(previous);
  else if (action === "down" && next) current.moveAfter(next);
  else return;
  const pos = active === id ? [editor.selectionStart, editor.selectionEnd] : [];
  save();
  edit(id, ...pos);
}

function remove(id) {
  const ids = visible();
  const previous = ids[ids.indexOf(id) - 1];
  finish();
  tree.delete(id);
  save();
  edit(previous || list.firstElementChild?.dataset.id);
}

function historyStep(redo) {
  const id = active;
  const titleFocused = document.activeElement === title;
  const offset = editor.selectionStart;
  finish();
  if (redo ? undo.redo() : undo.undo()) {
    lastInput = null;
    sync.changed();
    render();
  }
  if (id && rows.get(id)?.getClientRects().length) edit(id, offset);
  else if (titleFocused) title.focus();
}

function format(action) {
  const marker = { bold: "**", italic: "*", code: "`", strike: "~~" }[action];
  const value = editor.value;
  let from = editor.selectionStart, to = editor.selectionEnd;
  const selectedText = value.slice(from, to);
  let replacement;
  if (action === "task") {
    const prefix = "- [ ] ";
    const remove = /^- \[[ xX]\] /.test(value);
    replacement = remove ? value.slice(prefix.length) : prefix + value;
    from = to = Math.max(0, to + (remove ? -1 : 1) * prefix.length);
  } else if (action === "link") {
    const label = selectedText || "link";
    replacement = "[" + label + "](https://)";
    from += label.length + 3;
    to = from + 8;
  } else if (marker) {
    if (value.slice(0, from).endsWith(marker) && value.slice(to).startsWith(marker)) {
      editor.setRangeText(selectedText, from - marker.length, to + marker.length, "select");
      from -= marker.length;
      to -= marker.length;
    } else {
      replacement = marker + selectedText + marker;
      from += marker.length;
      to += marker.length;
    }
  }
  if (action === "task") editor.value = replacement;
  else if (replacement !== undefined) editor.setRangeText(replacement);
  editor.setSelectionRange(from, to);
  editor.oninput();
}

function act(action) {
  if (!sync.editable) return;
  if (action === "undo" || action === "redo") return historyStep(action === "redo");
  const id = active || selected;
  if (action === "child") return add(id, true);
  if (action === "delete" && id) return remove(id);
  if (["indent", "outdent", "up", "down"].includes(action)) {
    if (id) move(id, action);
    return;
  }
  if (!active) {
    if (id && rows.get(id).getClientRects().length) edit(id);
    else if (rows.size === 1 && !list.firstElementChild.source) edit(list.firstElementChild.dataset.id);
    else add();
  }
  format(action);
}

editor.onkeydown = event => {
  if (event.isComposing) return;
  const { key, altKey, shiftKey } = event;
  const id = active;
  const value = editor.value;
  const start = editor.selectionStart, end = editor.selectionEnd;
  if (key === "Escape") {
    finish();
    rows.get(id).querySelector(".content").focus({ preventScroll: true });
  } else if (key === "Tab") {
    move(id, shiftKey ? "outdent" : "indent");
  } else if (key === "Enter" && !shiftKey) {
    const current = rows.get(id).item;
    if (!value && current.parent) move(id, "outdent");
    else {
      const firstChild = current.children.length && !folded.has(id);
      const above = start === 0 && end === 0 && value;
      const tail = value.slice(end);
      if (!above) text(id).update(value.slice(0, start));
      const newId = above ? create("", current.parent ?? undefined, current.index)
        : firstChild ? create(tail, id, 0) : create(tail, current.parent ?? undefined, current.index + 1);
      save();
      edit(newId, 0);
    }
  } else if (key === "Backspace" && start === 0 && end === 0 && !rows.get(id).item.children.length) {
    const ids = visible();
    const previous = ids[ids.indexOf(id) - 1];
    if (!value && ids.length > 1) remove(id);
    else if (previous) {
      const before = text(previous);
      const offset = before.length;
      before.insert(offset, value);
      remove(id);
      edit(previous, offset);
    }
  } else if (altKey && (key === "ArrowUp" || key === "ArrowDown")) {
    move(id, key === "ArrowUp" ? "up" : "down");
  } else if (altKey && (key === "ArrowLeft" || key === "ArrowRight")) {
    toggle(id, key === "ArrowLeft");
  } else if (!shiftKey && key === "ArrowUp" && !value.slice(0, start).includes("\n")) {
    const ids = visible();
    const previous = ids[ids.indexOf(id) - 1];
    if (previous) edit(previous);
    else title.focus();
  } else if (!shiftKey && key === "ArrowDown" && !value.slice(end).includes("\n")) {
    const ids = visible();
    const next = ids[ids.indexOf(id) + 1];
    if (!next) return;
    edit(next, 0);
  } else return;
  event.preventDefault();
};

// Map a click in rendered text back to the Markdown, accounting for delimiters.
function clickOffset(content, source, event) {
  const caret = document.caretPositionFromPoint?.(event.clientX, event.clientY);
  if (!caret || !content.contains(caret.offsetNode)) return;
  const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
  let start = 0;
  for (let part = walker.nextNode(); part; part = walker.nextNode()) {
    const index = source.indexOf(part.data, start);
    if (index < 0) continue;
    if (part === caret.offsetNode) return index + caret.offset;
    start = index + part.length;
  }
}

list.onclick = event => {
  const target = event.target;
  const li = target.closest(".branch");
  if (!li) return;
  const id = li.dataset.id;
  if (target.closest(".toggle, .count")) return toggle(id);
  if (!sync.editable) return;
  if (target.closest(".row-add")) return add(id);
  if (target.closest(".bullet")) {
    selected = id;
    return;
  }
  if (target.closest("a, input, button, textarea") || !window.getSelection().isCollapsed) return;
  const content = target.closest(".content");
  if (content) edit(id, clickOffset(content, li.source, event));
};
list.onchange = event => {
  const box = event.target;
  if (!sync.editable || !box.matches("[data-task]")) return;
  const source = text(box.closest(".branch").dataset.id);
  source.update(toggleTask(source.toString(), box.dataset.task));
  save();
};
list.onkeydown = event => {
  if (!event.target.classList.contains("content")) return;
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    edit(event.target.closest(".branch").dataset.id);
  }
};

formatToggle.onmousedown = e => e.preventDefault();
formatToggle.onclick = () => {
  formatToggle.ariaExpanded = String(formatToggle.ariaExpanded !== "true");
};
document.addEventListener("click", event => {
  if (!formatToggle.contains(event.target)) formatToggle.ariaExpanded = "false";
});
for (const button of document.querySelectorAll("[data-action]")) {
  button.onmousedown = e => e.preventDefault();
  button.onclick = () => {
    $("#actions").hidePopover();
    act(button.dataset.action);
  };
}
for (const button of document.querySelectorAll("button[aria-label]")) button.title = button.ariaLabel;
for (const menu of document.querySelectorAll(".menu")) {
  menu.addEventListener("beforetoggle", event => {
    if (event.newState !== "open") return;
    const target = event.source || document.activeElement;
    const rect = target.getBoundingClientRect();
    const height = menu.id === "actions" ? 244 : 94;
    menu.style.left = Math.max(4, Math.min(rect.left, innerWidth - 238)) + "px";
    menu.style.top = (rect.bottom + height < innerHeight ? rect.bottom : Math.max(4, rect.top - height)) + "px";
    if (menu.id !== "actions") return;
    const li = target.closest(".branch");
    if (!li) return;
    selected = li.dataset.id;
    menu.querySelector('[data-action="outdent"]').disabled = !li.item.parent;
    menu.querySelector('[data-action="indent"]').disabled = !li.previousElementSibling;
    menu.querySelector('[data-action="up"]').disabled = !li.previousElementSibling;
    menu.querySelector('[data-action="down"]').disabled = !li.nextElementSibling;
  });
}

// Drop on the top or bottom of a row to place beside it, in the middle to nest.
let drag, drop;
function clearDrop() {
  if (drop) delete drop.dataset.drop;
  drop = null;
}
list.ondragstart = event => {
  if (!sync.editable || !event.target.matches(".bullet")) return;
  drag = event.target.closest(".branch");
  event.dataTransfer.effectAllowed = "move";
  event.dataTransfer.setData("text/plain", drag.source);
  event.dataTransfer.setDragImage(drag.firstElementChild, 34, 15);
  drag.classList.add("dragging");
};
list.ondragover = event => {
  clearDrop();
  const row = event.target.closest(".row");
  if (!drag || !row || drag.contains(row)) return;
  event.preventDefault();
  const rect = row.getBoundingClientRect();
  const y = (event.clientY - rect.top) / rect.height;
  drop = row;
  drop.dataset.drop = y < 0.3 ? "above" : y > 0.7 ? "below" : "inside";
};
list.ondrop = event => {
  if (!drag || !drop) return;
  event.preventDefault();
  const source = node(drag.dataset.id);
  const target = node(drop.closest(".branch").dataset.id);
  if (drop.dataset.drop === "above") source.moveBefore(target);
  else if (drop.dataset.drop === "below") source.moveAfter(target);
  else {
    source.move(target);
    folded.delete(target.id);
  }
  save();
};
list.ondragend = () => {
  drag?.classList.remove("dragging");
  drag = null;
  clearDrop();
};

let result = 0;
function search(step = 0) {
  const match = query.value.trim().toLowerCase();
  const found = [];
  for (const li of list.querySelectorAll(".branch")) {
    li.firstElementChild.classList.remove("found");
    if (match && li.source.toLowerCase().includes(match)) found.push(li);
  }
  $("#prev").disabled = $("#next").disabled = !found.length;
  if (!found.length) {
    $("#matches").textContent = match ? "No results" : "";
    return;
  }
  result = (result + step + found.length) % found.length;
  $("#matches").textContent = `${result + 1} of ${found.length}`;
  const li = found[result];
  for (let parent = li.item.parent; parent; parent = rows.get(parent).item.parent) {
    folded.delete(parent);
    branch(rows.get(parent).item);
  }
  li.firstElementChild.classList.add("found");
  li.firstElementChild.scrollIntoView({ block: "nearest" });
}
$("#find").onclick = () => {
  $("#search-bar").hidden = false;
  query.focus();
  query.select();
  search();
};
query.oninput = () => { result = 0; search(); };
query.onkeydown = event => {
  if (event.key === "Enter") search(event.shiftKey ? -1 : 1);
};
$("#next").onclick = () => search(1);
$("#prev").onclick = () => search(-1);
$("#dismiss").onclick = () => {
  query.value = "";
  search();
  $("#search-bar").hidden = true;
  $("#find").focus();
};

document.addEventListener("keydown", event => {
  if (!sync || $("#document").hidden || $("dialog[open]") || event.isComposing) return;
  if (event.key === "Escape") formatToggle.ariaExpanded = "false";
  if (event.key === "Escape" && !$("#search-bar").hidden) return $("#dismiss").click();
  if (!event.metaKey && !event.ctrlKey) return;
  const key = event.key.toLowerCase();
  if (key === "f") $("#find").click();
  else if (!sync.editable || event.target === query) return;
  else if (key === "z" || key === "y") historyStep(key === "y" || event.shiftKey);
  else if (active && ["b", "i", "k"].includes(key)) act({ b: "bold", i: "italic", k: "link" }[key]);
  else return;
  event.preventDefault();
});

$("#download-md").onclick = () => {
  $("#options").hidePopover();
  const name = title.value.trim() || "Untitled outline";
  const lines = ["# " + name, ""];
  function write(items, indent) {
    for (const item of items) {
      const source = item.meta.text.replace(/^- (?=\[[ xX]\] )/, "");
      lines.push(indent + "- " + source.replaceAll("\n", "\n" + indent + "  "));
      write(item.children, indent + "  ");
    }
  }
  write(tree.toJSON(), "");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([lines.join("\n") + "\n"], { type: "text/markdown" }));
  a.download = name + ".md";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
$("#privacy").onclick = () => $("#privacy-details").showModal();
$("#share").onclick = () => {
  $("#view-link").value = sync.access.view;
  $("#writer").hidden = $("#reminder").hidden = !sync.editable;
  $("#edit-link").value = sync.access.edit || "";
  $("#sharing").showModal();
};
for (const row of document.querySelectorAll(".share-row")) {
  const input = row.querySelector("input");
  const button = row.querySelector("button");
  const label = button.querySelector("span");
  input.onclick = () => input.select();
  button.onclick = async () => {
    try {
      await navigator.clipboard.writeText(input.value);
      label.textContent = "Copied";
      setTimeout(() => label.textContent = "Copy", 1800);
    } catch {
      input.select();
      $(".feedback").textContent = "Copy the selected link using your device’s Copy command.";
    }
  };
}
for (const button of document.querySelectorAll(".help")) {
  button.onclick = () => {
    $("#options").hidePopover();
    $("#shortcuts").showModal();
  };
}
for (const modal of document.querySelectorAll("dialog")) {
  modal.querySelector(".close").onclick = () => modal.close();
  modal.onclick = event => {
    if (event.target !== modal) return;
    const rect = modal.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right ||
        event.clientY < rect.top || event.clientY > rect.bottom) modal.close();
  };
}

$("#retry").onclick = () => location.reload();
start().catch(error => {
  $("#loading").hidden = $("#document").hidden = true;
  $("#error").hidden = false;
  $("#error p").textContent = error.message || "Check the link and try again.";
});
