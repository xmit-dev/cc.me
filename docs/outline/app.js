import init, { LoroDoc, LoroText, UndoManager } from "./loro-1.21.3/loro.js";
import { codeLineStarts, expandTasks, isParagraph, outlineMarkdown, renderMarkdown, toggleTask } from "./markdown.js";
import { showHistory } from "./history.js";
import { filterSuffix, linkTags, setupSearch } from "./search.js";
import { readNodes, setupSelection } from "./selection.js";
import { Sync } from "./sync.js";
import { setupAccount } from "./account.js";
import { Contributors, highlight } from "./contributors.js";
import { editorCaret, setupPresence } from "./presence.js";
import { mediaWiki } from "./mediawiki.js";

const $ = selector => document.querySelector(selector);
const list = $("#tree");
const title = $("#title");
const query = $("#query");
const formatToggle = $("#format-toggle");
const apple = /Mac|iPhone|iPad|iPod/.test(navigator.platform);
const editor = document.createElement("textarea");
editor.rows = 1;
editor.dir = "auto";
editor.placeholder = "Write in Markdown…";
editor.setAttribute("aria-label", "Node Markdown");
const field = document.createElement("div");
field.className = "source";
field.append(editor);
for (const input of [title, editor]) {
  const mirror = document.createElement("div");
  mirror.className = "mirror";
  mirror.dir = "auto";
  mirror.ariaHidden = "true";
  input.before(mirror);
}

let doc, tree, heading, sync, undo, selection, contributors, presence, showAccount;
let active, current, lastInput;
const rows = new Map();
const folded = new Set();
let connected;

function connection(live) {
  if (live === false && connected !== false) sync.check();
  connected = live;
  const state = $("#status").dataset.state;
  const indicator = $("#connection");
  const offline = !navigator.onLine || state === "offline" || state === "unsaved";
  indicator.dataset.state = offline ? "offline" : live ? "online" : live === false ? "limited" : "connecting";
  indicator.textContent = offline ? "Offline" : live ? "Connected" : live === false ? "Cursors disconnected" : "Connecting…";
  if (!live) contributors?.counts({ connections: 0 });
}

function status(state) {
  const box = $("#status");
  const label = {
    saved: sync.editable ? "Saved" : "Up to date", saving: "Saving…", offline: "Offline",
    unsaved: "Not saved", large: "Not saved",
  };
  box.hidden = false;
  box.dataset.state = state;
  connection(connected);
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

function create(source = "", parent, index, paragraph = false) {
  const node = tree.createNode(parent, index);
  if (!parent && paragraph) node.data.set("plain", true);
  const target = node.data.setContainer("text", new LoroText());
  if (typeof source === "string") contributors.update(target, source);
  else contributors.transfer(target, source);
  folded.delete(parent);
  return node.id;
}

async function start() {
  await init();
  doc = new LoroDoc();
  doc.setRecordTimestamp(true);
  tree = doc.getTree("outline");
  heading = doc.getText("title");
  sync = new Sync(doc, merge, status);
  selection = setupSelection({ list, rows, visible, focusPreview, editable: sync.editable, removeNodes });
  const blank = !sync.access;
  if (blank) sync.changed();
  else await sync.open();
  contributors = new Contributors(doc, sync);
  await contributors.preload();
  showAccount = await setupAccount(contributors, render);
  if (sync.version) sync.schedule(0);
  sync.beforeSnapshot = () => contributors.flush();
  if (sync.editable) undo = new UndoManager(doc, {
    mergeInterval: 0, excludeOriginPrefixes: ["merge-tasks", "contributors"],
    onPop: (_, __, range) => { contributors.undone = range; },
  });
  presence = setupPresence({ doc, access: sync.access, contributors, rows, title, editor, text, heading, active: () => active, connection });
  title.readOnly = !sync.editable;
  $("#mode").hidden = sync.editable;
  $("#editing").hidden = $("#add").hidden = !sync.editable;
  $("#empty").hidden = sync.editable;
  $("#share").disabled = false;
  $(".outline-head").hidden = $("#document").hidden = false;
  $("#loading").hidden = true;
  render();
  restoreFilter();
  if (blank) title.focus();
}

function resize(input) {
  // Measuring a tall textarea at one row can briefly shrink the page enough
  // for the browser to clamp its scroll position.
  if (input === editor) field.style.minHeight = input.style.height;
  input.style.height = "auto";
  input.style.height = input.scrollHeight + "px";
  if (input === editor) field.style.minHeight = "";
}

function resizeFields() {
  resize(title);
  if (active) resize(editor);
}
window.addEventListener("resize", resizeFields);
document.fonts.ready.then(resizeFields);

// Keep keyboard navigation and search results below the pinned controls,
// including when the title wraps or the search bar opens.
const head = $(".pinned");
new ResizeObserver(() => {
  document.documentElement.style.setProperty("--head-height", head.offsetHeight + "px");
}).observe(head);
title.onscroll = () => { title.previousElementSibling.scrollTop = title.scrollTop; };

function node(id) { return tree.getNodeByID(id); }
function text(id) { return node(id).data.get("text"); }

function mirror(input, source) {
  const layer = input.previousElementSibling;
  const value = source.toString();
  layer.textContent = value;
  highlight(layer, value, contributors.runs(source), contributors);
  if (!value || value.endsWith("\n")) layer.append("\u200b");
  presence?.update();
}

function preview(li, source) {
  if (li.source === source && li.revision === contributors.revision) return;
  li.revision = contributors.revision;
  li.source = source;
  const content = renderMarkdown(source, sync.editable);
  li.tags = linkTags(content, query.value);
  highlight(content, source, contributors.runs(text(li.dataset.id)), contributors);
  li.querySelector(".content").replaceChildren(content);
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
      // A fast release can otherwise start a fling and swallow the next tap.
      bullet.ontouchmove = event => {
        if (touch && drag && event.cancelable) event.preventDefault();
      };
      li.querySelector(".content").tabIndex = 0;
    } else {
      bullet.title = bullet.ariaLabel = "Select branch";
      bullet.draggable = false;
      bullet.removeAttribute("popovertarget");
      li.querySelector(".content").tabIndex = -1;
      li.querySelector(".row-add").remove();
    }
  }
  const row = li.firstElementChild;
  const paragraph = isParagraph(item);
  li.classList.toggle("plain", paragraph);
  li.role = paragraph ? "none" : null;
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
  if (!query.value.trim()) $("#nodes").textContent = plural(rows.size, "node");
  $("#words").textContent = plural(words, "word");
  document.title = (title.value.trim() || "Untitled outline") + " · Outliner · cc.me";
  if (undo) {
    $('[data-action="undo"]').disabled = !undo.canUndo();
    $('[data-action="redo"]').disabled = !undo.canRedo();
  }
}

function render() {
  showAccount?.();
  const value = heading.toString();
  if (value !== title.value) title.value = value;
  mirror(title, heading);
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
      if (li !== next) {
        // Moving an existing branch should keep its editor focused.
        if (li.isConnected && ul.moveBefore) ul.moveBefore(li, next);
        else ul.insertBefore(li, next);
      }
      reconcile(li.lastElementChild, item.children);
      // Undoing a deletion can move the next sibling back under this branch.
      next = li.nextElementSibling;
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
  if (drag && !drag.isConnected) endDrag();
  if (current && !seen.has(current)) {
    current = null;
    $("#actions").hidePopover();
  }
  if (active && !seen.has(active)) finish();
  if (active) mirror(editor, text(active));
  const fold = $("#fold-all");
  fold.disabled = !parents;
  fold.ariaLabel = fold.title = open ? "Collapse all" : "Expand all";
  fold.querySelector("use").setAttribute("href", open ? "#i-fold" : "#i-unfold");
  stats();
  resizeFields();
  if (query.value) search();
  if (selection.size) selection.refresh();
}

// Concurrent toggles insert two marks at the same position in LoroText.
// Only collapse duplicates produced by checkbox clicks, never typed Markdown.
function mergeTasks() {
  for (const id of rows.keys()) {
    if (tree.isNodeDeleted(id)) continue;
    const source = text(id);
    const duplicates = source.toString().matchAll(/\[(x{2,}| {2,})\]/g);
    for (const match of [...duplicates].reverse()) {
      const start = match.index + 1;
      const message = match[1][0] === "x" ? "Checked task" : "Unchecked task";
      if ([...match[1]].every((_, i) => {
        const op = source.getCursor(start + i)?.pos();
        return op && doc.getChangeAt(op).message === message;
      })) source.delete(start + 1, match[1].length - 1);
    }
  }
  doc.commit({ origin: "merge-tasks", message: "Merged task changes" });
}

// Exclude the pinned controls and the on-screen keyboard.
function outlineViewport() {
  const viewport = window.visualViewport;
  const top = Math.max(head.getBoundingClientRect().bottom, viewport?.offsetTop || 0);
  const bottom = viewport ? viewport.offsetTop + viewport.height : innerHeight;
  return { top, bottom };
}

// Follow the caret only when it's on screen. Someone reading elsewhere
// should stay on that row, even in browsers without scroll anchoring.
function scrollAnchor() {
  const { top, bottom } = outlineViewport();
  function track(element, measure = () => element.getBoundingClientRect()) {
    const before = measure();
    if (before.top + before.height <= top || before.top >= bottom) return;
    return () => {
      if (!element.getClientRects().length) return;
      const delta = measure().top - before.top;
      if (Math.abs(delta) >= 1) window.scrollBy(0, delta);
    };
  }
  if (active) {
    const restore = track(editor, () => editorCaret(editor)) || track(editor);
    if (restore) return restore;
  }
  if (scrollY > 0) {
    const row = document.elementFromPoint(innerWidth / 2, top + 16)?.closest(".row");
    if (row) return track(row);
  }
}

// Resolve both ends against Loro character IDs after a remote edit.
function merge(snapshot) {
  const restoreScroll = scrollAnchor();
  const input = active ? editor : document.activeElement === title ? title : null;
  const source = active ? text(active) : heading;
  const id = active;
  const direction = input?.selectionDirection;
  const cursors = input && [input.selectionStart, input.selectionEnd].map(i => source.getCursor(i));
  contributors.flush();
  doc.import(snapshot);
  contributors.reset();
  contributors.refresh();
  if (sync.dirty) mergeTasks();
  // A collaborator can move the line being edited under a folded parent.
  // Unfold its new path before touching the DOM, so the editor stays visible.
  if (id && !tree.isNodeDeleted(id)) {
    for (let parent = node(id).parent(); parent; parent = parent.parent()) folded.delete(parent.id);
    const value = text(id).toString();
    if (editor.value !== value) editor.value = value;
  }
  render();
  if (input && (!id || rows.get(id)?.getClientRects().length)) {
    const [start, end] = cursors.map(c => c && doc.getCursorPos(c)?.offset);
    // insertBefore can blur the field on browsers without moveBefore. Only
    // restore focus in that case, and leave an unchanged selection alone.
    if (id && active !== id) edit(id, start, end, direction, false);
    else if (start !== input.selectionStart || end !== input.selectionEnd || direction !== input.selectionDirection) {
      input.setSelectionRange(start, end, direction);
    }
  }
  cursors?.forEach(cursor => cursor?.free());
  restoreScroll?.();
}

function save(input, message = input === "title" ? "Edited title" : "Edited node") {
  // Coalesce typing, but give each tree command its own undo step.
  const typing = input && lastInput === input;
  undo.setMergeInterval(typing ? 650 : 0);
  doc.setChangeMergeInterval(typing ? 2 : -1);
  lastInput = input;
  const changed = doc.getPendingTxnLength() > 0;
  doc.commit({ message });
  if (changed) contributors.contributed();
  sync.changed({ immediate: !input });
  if (input) {
    if (input === "title") mirror(title, heading);
    else mirror(editor, text(input));
    stats();
  } else render();
}

function edit(id, start, end = start, direction, reveal = true) {
  if (!sync.editable || !rows.get(id)?.getClientRects().length) return;
  if (active !== id) {
    selection.clear();
    finish();
    const row = rows.get(id).firstElementChild;
    const content = row.querySelector(".content");
    content.hidden = true;
    content.after(field);
    row.classList.add("editing");
    active = current = id;
  }
  const source = text(id).toString();
  if (source !== editor.value) editor.value = source;
  mirror(editor, text(id));
  resize(editor);
  editor.focus({ preventScroll: true });
  editor.setSelectionRange(start ?? source.length, end ?? source.length, direction);
  if (reveal) editor.scrollIntoView({ block: "nearest" });
}

function finish() {
  if (!active) return;
  const id = active;
  active = null;
  lastInput = null;
  field.parentElement?.classList.remove("editing");
  field.remove();
  presence.update();
  const li = rows.get(id);
  if (!li) return;
  li.querySelector(".content").hidden = false;
  if (tree.isNodeDeleted(id) === false) preview(li, text(id).toString());
}

function focusPreview(id) {
  finish();
  current = id;
  rows.get(id).querySelector(".content").focus({ preventScroll: true });
}

editor.onblur = finish;
editor.oninput = event => {
  expandTasks(editor, event, active);
  contributors.update(text(active), editor.value, editor.selectionEnd);
  resize(editor);
  save(active);
};
title.oninput = () => {
  contributors.update(heading, title.value, title.selectionEnd);
  resize(title);
  save("title");
};

// Structural edits need the full tree. Keep the current path visible when
// clearing a search that temporarily opened a folded branch.
function showPath(id) {
  if (!query.value.trim()) return;
  for (let parent = rows.get(id)?.item.parent; parent; parent = rows.get(parent).item.parent) {
    folded.delete(parent);
  }
  dismiss();
}

function add(after, child = false) {
  showPath(after);
  const target = after && rows.get(after)?.item;
  const id = !target ? create() : child ? create("", after)
    : create("", target.parent ?? undefined, target.index + 1, isParagraph(target));
  save(null, "Added node");
  edit(id);
}

title.onkeydown = event => {
  if (!sync.editable || event.isComposing || event.altKey || event.metaKey || event.ctrlKey) return;
  if (event.key === "Escape") title.blur();
  if (["Enter", "ArrowDown", "Tab"].includes(event.key) && !event.shiftKey) {
    event.preventDefault();
    showPath();
    if (list.firstElementChild) edit(list.firstElementChild.dataset.id, 0);
    else add();
  }
};
$("#add").onclick = () => add();

document.addEventListener("paste", event => {
  if (!sync?.editable || $("#document").hidden || $("dialog[open]") || event.defaultPrevented) return;
  if (!event.target.closest("#tree, #selection, #add") && event.target !== document.body) return;
  const items = readNodes(event.clipboardData);
  if (!items) return;
  event.preventDefault();
  const id = selection.last || event.target.closest(".branch")?.dataset.id;
  finish();
  showPath(id);
  const target = rows.get(id);
  const index = target ? target.item.index + 1 : list.childElementCount;
  const blank = target && !selection.size && !target.source && !target.item.children.length;
  selection.clear();
  function insert(items, parent, index = 0) {
    let last;
    for (const item of items) {
      last = create(item.meta.text, parent, index++, item.meta.plain === true);
      insert(item.children, last);
    }
    return last;
  }
  // Reuse a blank insertion line, but never overwrite an existing branch.
  if (blank) {
    const first = items.shift();
    if (!target.item.parent && isParagraph(target.item) !== isParagraph(first)) {
      if (isParagraph(first)) node(id).data.set("plain", true);
      else node(id).data.delete("plain");
    }
    contributors.update(text(id), first.meta.text);
    insert(first.children, id);
  }
  const last = insert(items, target?.item.parent ?? undefined, index) || id;
  save(null, "Pasted nodes");
  focusPreview(last);
  rows.get(last).firstElementChild.scrollIntoView({ block: "nearest" });
});

function visible() {
  return [...list.querySelectorAll(".branch")].filter(li => !li.closest("[hidden]")).map(li => li.dataset.id);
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
  showPath(id);
  const pos = active === id ? [editor.selectionStart, editor.selectionEnd, editor.selectionDirection] : [];
  const current = node(id);
  const parent = current.parent();
  const siblings = parent?.children() ?? tree.roots();
  const previous = siblings[current.index() - 1];
  const next = siblings[current.index() + 1];
  const paragraph = isParagraph(rows.get(id).item);
  if (action === "indent" && paragraph) {
    current.data.delete("plain");
  } else if (action === "outdent" && !parent && !paragraph) {
    current.data.set("plain", true);
  } else if (action === "indent" && previous) {
    current.move(previous);
    folded.delete(previous.id);
  } else if (action === "outdent" && parent) {
    // Keep the line under the caret in place, including between siblings.
    const following = siblings.slice(current.index() + 1);
    current.moveAfter(parent);
    if (isParagraph(rows.get(parent.id).item)) current.data.set("plain", true);
    for (const sibling of following) sibling.move(current);
    if (following.length) folded.delete(id);
  } else if (action === "up" && previous) current.moveBefore(previous);
  else if (action === "down" && next) current.moveAfter(next);
  else return;
  save(null, action === "outdent" ? "Outdented node" : action === "indent" ? "Indented node" : "Moved branch");
  edit(id, ...pos);
}

function remove(id, emptyKey) {
  showPath(id);
  const ids = visible();
  const index = ids.indexOf(id);
  const previous = ids[index - 1];
  const next = ids[index + 1];
  finish();
  if (emptyKey) {
    // Erasing an empty line must never delete the notes nested under it.
    const current = node(id);
    for (const child of current.children() ?? []) child.moveBefore(current);
  }
  tree.delete(id);
  save(null, emptyKey ? "Removed empty node" : "Deleted branch");
  if (!rows.size) title.focus();
  else if (emptyKey === "Delete" && next) edit(next, 0);
  else if (previous) edit(previous);
  else edit(list.firstElementChild?.dataset.id, 0);
}

function removeNodes(selected, command) {
  if (!sync.editable || !selected.size) return;
  showPath(visible().find(id => selected.has(id)));
  const order = visible();
  const first = order.findIndex(id => selected.has(id));
  const previous = order[first - 1];
  const next = order.slice(first).find(id => !selected.has(id));

  // A range can stop partway through a branch. Move surviving subtrees
  // (including filtered-out ones) into the gap before deleting their parent.
  function promote(item, before) {
    for (const child of item.children) {
      if (selected.has(child.id)) promote(child, before);
      else node(child.id).moveBefore(before);
    }
  }
  for (const id of selected) {
    const item = rows.get(id).item;
    if (selected.has(item.parent)) continue;
    promote(item, node(id));
    tree.delete(id);
  }
  save(null, command === "Cut" ? "Cut nodes" : "Deleted nodes");
  const focus = command === "Delete" ? next || previous : previous || next;
  if (focus) {
    focusPreview(focus);
    rows.get(focus).firstElementChild.scrollIntoView({ block: "nearest" });
  } else $("#add").focus();
}

function historyStep(redo) {
  const id = active;
  const titleFocused = document.activeElement === title;
  const offset = editor.selectionStart;
  finish();
  const before = contributors.end();
  if (redo ? undo.redo() : undo.undo()) {
    lastInput = null;
    contributors.restore(before);
    contributors.contributed();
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
    const start = value.slice(0, from).lastIndexOf("\n") + 1;
    const line = value.slice(start);
    const prefix = /^(?:- )?\[[ xX]?\](?:[ \t]|(?=\n|$))/.exec(line);
    replacement = value.slice(0, start) + (prefix ? line.slice(prefix[0].length) : "[ ] " + line);
    from = to = Math.max(start, to + replacement.length - value.length);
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
  // A formatting command can edit both delimiters around another author's words.
  // Loro's multi-part diff keeps the enclosed insertions and their attribution.
  text(active).update(editor.value);
  editor.oninput();
}

function act(action) {
  if (!sync.editable) return;
  if (action === "undo" || action === "redo") return historyStep(action === "redo");
  const id = active || current;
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

function eraseEmptyLine(id, key, value, caret) {
  const from = value.slice(0, caret).lastIndexOf("\n") + 1;
  const next = value.indexOf("\n", caret);
  const to = next < 0 ? value.length : next;
  if (value.slice(from, to).trim()) return false;
  if (!from && next < 0) remove(id, key);
  else {
    // Include just one line break, even at either edge of a multiline node.
    const previous = next < 0 || (key === "Backspace" && from > 0);
    editor.setRangeText("", previous ? from - 1 : from, previous ? to : to + 1, "start");
    editor.oninput();
  }
  return true;
}

function indentCode(outdent) {
  const { value, selectionStart: start, selectionEnd: end, selectionDirection } = editor;
  const positions = codeLineStarts(value, start, end);
  if (!positions) return false;
  const source = text(active);
  let from = start, to = end;
  // Work backwards to keep earlier offsets stable. Editing only whitespace
  // preserves the code's authorship.
  for (const pos of positions.reverse()) {
    const remove = /^(?:\t| {0,2})/.exec(value.slice(pos, pos + 2))[0].length;
    if (outdent && !remove) continue;
    if (outdent) source.delete(pos, remove);
    else source.insert(pos, "  ");
    const shift = i => i < pos ? i : Math.max(pos, i + (outdent ? -remove : 2));
    from = shift(from);
    to = shift(to);
  }
  if (source.length !== value.length) {
    editor.value = source.toString();
    editor.setSelectionRange(from, to, selectionDirection);
    save(null, outdent ? "Outdented code" : "Indented code");
  }
  return true;
}

function handleTab(event, id) {
  if ((event.key !== "Tab" && event.code !== "Tab") || event.metaKey || event.ctrlKey || event.altKey) return false;
  // Consume the navigation key before a DOM move can blur the textarea.
  event.preventDefault();
  if (event.isComposing) return true;
  if (active && indentCode(event.shiftKey)) return true;
  if (!active) edit(id, editor.selectionStart, editor.selectionEnd, editor.selectionDirection);
  move(id, event.shiftKey ? "outdent" : "indent");
  return true;
}

editor.onkeydown = event => {
  if (event.defaultPrevented || handleTab(event, active) || event.isComposing) return;
  const { key, altKey, shiftKey, ctrlKey, metaKey } = event;
  const branchCommand = !metaKey && (apple ? ctrlKey && shiftKey && !altKey : altKey && !shiftKey && !ctrlKey);
  const plain = !shiftKey && !altKey && !ctrlKey && !metaKey;
  const id = active;
  const value = editor.value;
  const start = editor.selectionStart, end = editor.selectionEnd;
  if (key === "Escape") {
    focusPreview(id);
  } else if (key === "Enter" && !shiftKey) {
    showPath(id);
    const current = rows.get(id).item;
    if (!value && current.parent) move(id, "outdent");
    else {
      const paragraph = isParagraph(current);
      const firstChild = !paragraph && current.children.length && !folded.has(id);
      const above = start === 0 && end === 0 && value;
      const source = text(id);
      const tail = contributors.runs(source, end);
      if (!above && start < source.length) source.delete(start, source.length - start);
      const newId = above ? create("", current.parent ?? undefined, current.index, paragraph)
        : firstChild ? create(tail, id, 0) : create(tail, current.parent ?? undefined, current.index + 1, paragraph);
      save(null, "Added node");
      edit(newId, 0);
    }
  } else if ((key === "Backspace" || key === "Delete") && start === end && eraseEmptyLine(id, key, value, start)) {
    return event.preventDefault();
  } else if (key === "Delete" && start === value.length) {
    showPath(id);
    const ids = visible();
    const next = ids[ids.indexOf(id) + 1];
    if (!next || text(next).toString().trim()) return;
    remove(next, "Backspace");
  } else if (key === "Backspace" && start === 0 && end === 0 && !rows.get(id).item.children.length) {
    showPath(id);
    const ids = visible();
    const previous = ids[ids.indexOf(id) - 1];
    if (previous && !text(previous).toString().trim()) remove(previous, "Delete");
    else if (previous) {
      const before = text(previous);
      const offset = before.length;
      contributors.transfer(before, contributors.runs(text(id)));
      remove(id);
      edit(previous, offset);
    }
  } else if (branchCommand && (key === "ArrowUp" || key === "ArrowDown")) {
    move(id, key === "ArrowUp" ? "up" : "down");
  } else if (branchCommand && (key === "ArrowLeft" || key === "ArrowRight")) {
    toggle(id, key === "ArrowLeft");
  } else if (plain && key === "ArrowUp" && !value.slice(0, start).includes("\n")) {
    const ids = visible();
    const previous = ids[ids.indexOf(id) - 1];
    if (previous) edit(previous);
    else title.focus();
  } else if (plain && key === "ArrowDown" && !value.slice(end).includes("\n")) {
    const ids = visible();
    const next = ids[ids.indexOf(id) + 1];
    if (!next) return;
    edit(next, 0);
  } else return;
  event.preventDefault();
};

// Map a click in rendered text back to the Markdown, accounting for delimiters.
function clickOffset(content, event) {
  const caret = document.caretPositionFromPoint?.(event.clientX, event.clientY);
  if (!caret || !content.contains(caret.offsetNode) || caret.offsetNode.sourceOffset == null) return;
  if (caret.offset && caret.offsetNode.sourceEnd != null) return caret.offsetNode.sourceEnd;
  return caret.offsetNode.sourceOffset + caret.offset;
}

list.onclick = event => {
  // Some touch browsers also synthesize a click after a short drag.
  if (dragged && event.detail) return event.preventDefault();
  const target = event.target;
  const li = target.closest(".branch");
  if (!li) return;
  const id = li.dataset.id;
  if (selection.click(event, id, current)) return;
  selection.clear();
  if (target.closest(".toggle, .count")) return toggle(id);
  if (!sync.editable) {
    current = id;
    return;
  }
  if (target.closest(".row-add")) return add(id);
  if (target.closest(".bullet")) {
    current = id;
    return;
  }
  if (target.closest("a, input, button, textarea") || !window.getSelection().isCollapsed) return;
  const content = target.closest(".content");
  if (content) edit(id, clickOffset(content, event));
};
list.onchange = event => {
  const box = event.target;
  if (!sync.editable || !box.matches("[data-task]")) return;
  const source = text(box.closest(".branch").dataset.id);
  contributors.update(source, toggleTask(source.toString(), box.dataset.task));
  save(null, box.checked ? "Checked task" : "Unchecked task");
};
list.onkeydown = event => {
  if (event.defaultPrevented || !event.target.matches(".content, .bullet, textarea")) return;
  const id = event.target.closest(".branch").dataset.id;
  if (selection.keydown(event, id)) return;
  if (!sync.editable || !event.target.classList.contains("content")) return;
  // Escape puts focus on this preview. Preserve the last caret there, but
  // leave native Tab navigation alone on unrelated previews and controls.
  if (!selection.size && id === current && handleTab(event, id)) return;
  if (event.key === "Escape" && !selection.size) current = null;
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    edit(id);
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
$("#select-branch").onclick = () => {
  $("#actions").hidePopover();
  selection.toggle(current);
};
for (const button of document.querySelectorAll("button[aria-label]")) button.title = button.ariaLabel;
for (const menu of document.querySelectorAll(".menu")) {
  menu.addEventListener("beforetoggle", event => {
    if (event.newState !== "open") return;
    const target = event.source || document.activeElement;
    const rect = target.getBoundingClientRect();
    // Measure after the popover opens, when the user's font size and any
    // wrapped labels are reflected in its dimensions.
    requestAnimationFrame(() => {
      if (!menu.matches(":popover-open")) return;
      const { offsetHeight: height, offsetWidth: width } = menu;
      menu.style.left = Math.max(4, Math.min(rect.left, innerWidth - width - 4)) + "px";
      menu.style.top = (rect.bottom + height < innerHeight ? rect.bottom : Math.max(4, rect.top - height)) + "px";
    });
    if (menu.id !== "actions") return;
    const li = target.closest(".branch");
    if (!li) return;
    current = li.dataset.id;
    const outdent = menu.querySelector('[data-action="outdent"]');
    const indent = menu.querySelector('[data-action="indent"]');
    const paragraph = isParagraph(li.item);
    outdent.disabled = paragraph;
    indent.disabled = !paragraph && !li.previousElementSibling;
    outdent.querySelector("span").textContent = !li.item.parent && !paragraph ? "Remove bullet" : "Outdent";
    indent.querySelector("span").textContent = paragraph ? "Add bullet" : "Indent";
    menu.querySelector('[data-action="up"]').disabled = !li.previousElementSibling;
    menu.querySelector('[data-action="down"]').disabled = !li.nextElementSibling;
  });
}

let drag, drop, touch, scrollFrame, dragged;
function clearDrop() {
  if (drop) delete drop.dataset.drop;
  drop = null;
}
function endDrag() {
  cancelAnimationFrame(scrollFrame);
  touch = null;
  drag?.classList.remove("dragging");
  drag = null;
  clearDrop();
}

// Drop on the top or bottom of a row to place beside it, in the middle to nest.
function markDrop(target, clientY) {
  const row = target?.closest(".row");
  if (!row || !list.contains(row) || drag.contains(row)) return clearDrop();
  if (row !== drop) clearDrop();
  const rect = row.getBoundingClientRect();
  const y = (clientY - rect.top) / rect.height;
  drop = row;
  drop.dataset.drop = y < 0.3 ? "above" : y > 0.7 ? "below" : "inside";
}
function moveBranch() {
  if (!drop || !drop.isConnected || drag.contains(drop) || query.value.trim()) return;
  const source = node(drag.dataset.id);
  const target = node(drop.closest(".branch").dataset.id);
  if (drop.dataset.drop === "above") source.moveBefore(target);
  else if (drop.dataset.drop === "below") source.moveAfter(target);
  else {
    source.move(target);
    folded.delete(target.id);
  }
  if (source.parent() && isParagraph(drag.item)) source.data.delete("plain");
  save(null, "Moved branch");
}

list.ondragstart = event => {
  if (!sync.editable || !event.target.matches(".bullet")) return;
  if (touch || query.value.trim() || selection.size) return event.preventDefault();
  drag = event.target.closest(".branch");
  event.dataTransfer.effectAllowed = "move";
  event.dataTransfer.setData("text/plain", drag.source);
  const rect = drag.firstElementChild.getBoundingClientRect();
  event.dataTransfer.setDragImage(drag.firstElementChild, event.clientX - rect.left, event.clientY - rect.top);
  drag.classList.add("dragging");
};
list.ondragover = event => {
  if (!drag) return;
  markDrop(event.target, event.clientY);
  if (drop) event.preventDefault();
};
list.ondrop = event => {
  if (!drag || !drop) return;
  event.preventDefault();
  moveBranch();
};
list.ondragend = endDrag;

// Leave taps on the button. Once a finger moves, keep tracking it even
// outside the tree or if a collaborator moves the source row.
list.onpointerdown = event => {
  dragged = false;
  if (event.pointerType === "mouse" || !event.isPrimary || drag || selection.size || query.value.trim()) return;
  if (!event.target.matches(".bullet[draggable=true]")) return;
  touch = event;
};
list.onpointermove = event => {
  if (event.pointerId !== touch?.pointerId) return;
  if (!drag) {
    if (Math.hypot(event.clientX - touch.clientX, event.clientY - touch.clientY) < 6) return;
    list.setPointerCapture(event.pointerId);
    dragged = true;
    drag = touch.target.closest(".branch");
    drag.classList.add("dragging");
  }
  touch = event;
  cancelAnimationFrame(scrollFrame);
  trackTouch();
};
function touchTarget() {
  const { clientX, clientY } = touch;
  let target = document.elementFromPoint(clientX, clientY);
  // The half-em gap between roots also counts as above the next row.
  if (target === list) {
    const gap = parseFloat(getComputedStyle(list).fontSize) / 2;
    target = document.elementFromPoint(clientX, clientY + gap);
  }
  markDrop(target, clientY);
}
function trackTouch() {
  touchTarget();
  // Keep scrolling under a stationary finger at either edge of the usable area.
  const { top, bottom } = outlineViewport();
  const y = touch.clientY;
  const distance = y < top + 44 ? y - top - 44 : Math.max(0, y - bottom + 44);
  if (!distance) return;
  scrollFrame = requestAnimationFrame(() => {
    const before = scrollY;
    window.scrollBy(0, Math.max(-12, Math.min(12, distance / 4)));
    if (before !== scrollY) trackTouch();
  });
}
list.onpointerup = event => {
  if (event.pointerId !== touch?.pointerId) return;
  if (drag) {
    touch = event;
    touchTarget();
    moveBranch();
  }
  endDrag();
};
list.onpointercancel = list.onlostpointercapture = event => {
  if (event.pointerId === touch?.pointerId && (event.type === "pointercancel" || event.target === list)) endDrag();
};

const { search, dismiss, restoreFilter } = setupSearch({ list, query, rows, render, editor });

if (apple) {
  for (const key of document.querySelectorAll("#shortcuts kbd")) {
    if (key.textContent === "Ctrl") key.textContent = "⌘";
  }
  for (const keys of document.querySelectorAll(".branch-keys")) {
    keys.innerHTML = "<kbd>Ctrl</kbd> <kbd>Shift</kbd>";
  }
}

document.addEventListener("keydown", event => {
  if (!sync || $("#document").hidden || $("dialog[open]") || event.isComposing || event.defaultPrevented) return;
  if (event.key === "Escape") formatToggle.ariaExpanded = "false";
  if (event.key === "Escape" && selection.size) return selection.clear();
  if (event.key === "Escape" && !$("#search-bar").hidden) return dismiss();
  if (!event.metaKey && !event.ctrlKey) return;
  const key = event.key.toLowerCase();
  if (key === "f") $("#find").click();
  else if (!sync.editable || event.target === query) return;
  else if (key === "z" || key === "y") historyStep(key === "y" || event.shiftKey);
  else if (active && ["b", "i", "k"].includes(key)) act({ b: "bold", i: "italic", k: "link" }[key]);
  else return;
  event.preventDefault();
});

function download(name, items, wiki = false) {
  const data = wiki ? mediaWiki(name, items) : "# " + name + "\n\n" + (items.length ? outlineMarkdown(items) + "\n" : "");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([data], { type: wiki ? "text/plain" : "text/markdown" }));
  a.download = name + (wiki ? ".wiki" : ".md");
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
$("#history-button").onclick = () => showHistory(doc, download, contributors);
$("#download-md").onclick = $("#download-wiki").onclick = event => {
  $("#options").hidePopover();
  download(title.value.trim() || "Untitled outline", tree.toJSON(), event.currentTarget.id === "download-wiki");
};
$("#privacy").onclick = () => $("#privacy-details").showModal();
$("#participants").onclick = () => $("#roster").showModal();
$("#share").onclick = () => {
  const suffix = filterSuffix(query.value);
  $("#view-link").value = sync.access.view + suffix;
  $("#filter-reminder").hidden = !suffix;
  $("#writer").hidden = $("#reminder").hidden = !sync.editable;
  $("#edit-link").value = sync.editable ? sync.access.edit + suffix : "";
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
  $("#loading").hidden = $(".outline-head").hidden = $("#document").hidden = true;
  $("#error").hidden = false;
  $("#error p").textContent = error.message || "Check the link and try again.";
});
