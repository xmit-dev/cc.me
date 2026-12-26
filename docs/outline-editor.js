import { continues, highlight, plain, render, sourceOffset } from "./markdown.js";
import { descendants, position, within } from "./model.js";
import { difference, formatItems, parseItems, parseTask } from "./text.js";

const TASKS = [null, "open", "done"];
const DRAG_DISTANCE = 5;
const apple = /Mac|iPhone|iPad/.test(navigator.platform);

function element(tag, className, attributes = {}) {
  const el = document.createElement(tag);
  el.className = className;
  for (const [name, value] of Object.entries(attributes)) el.setAttribute(name, value);
  return el;
}

// Positions in an element's text, across the nodes that decorate it.

function textBefore(el, node, offset) {
  const range = document.createRange();
  range.selectNodeContents(el);
  range.setEnd(node, offset);
  return range.toString();
}

function readCaret(el) {
  const selection = getSelection();
  if (!selection.rangeCount || !el.contains(selection.anchorNode) || !el.contains(selection.focusNode)) return null;
  const range = selection.getRangeAt(0);
  return {
    start: textBefore(el, range.startContainer, range.startOffset).length,
    end: textBefore(el, range.endContainer, range.endOffset).length,
  };
}

function locate(el, offset) {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (offset <= node.length) return [node, offset];
    offset -= node.length;
  }
  return [el, el.lastChild?.nodeName === "BR" ? el.childNodes.length - 1 : el.childNodes.length];
}

function writeCaret(el, start, end = start) {
  getSelection().setBaseAndExtent(...locate(el, start), ...locate(el, end));
}

function pointIn(el, x, y) {
  const at = document.caretPositionFromPoint?.(x, y);
  const range = at ? null : document.caretRangeFromPoint?.(x, y);
  const node = at?.offsetNode ?? range?.startContainer;
  return node && el.contains(node) ? [node, at?.offset ?? range.startOffset] : null;
}

function caretBox(el) {
  if (!el.textContent) {
    const { left, top } = el.getBoundingClientRect();
    return { left, top, bottom: top + parseFloat(getComputedStyle(el).lineHeight) };
  }
  const selection = getSelection();
  const range = selection.getRangeAt(0).cloneRange();
  range.setStart(selection.focusNode, selection.focusOffset);
  range.collapse(true);
  let box = range.getClientRects()[0];
  if (!box) {
    // Empty lines have no text to measure. Measure a marker instead.
    const marker = document.createElement("span");
    marker.textContent = "\u200b";
    range.insertNode(marker);
    box = marker.getBoundingClientRect();
    const { parentNode } = marker;
    marker.remove();
    parentNode.normalize();
  }
  return box;
}

/** Draws an outline and turns keyboard, pointer and clipboard input into edits. */
export class Editor {
  zoom = null;
  query = "";
  hideDone = false;
  rows = new Map();
  drawn = new Set();
  kept = new Set();
  editing = null;
  selected = null;
  live = false;

  constructor(outline, { writable, list, head, touchbar, collapsed, events }) {
    Object.assign(this, { outline, writable, list, head, touchbar, collapsed, events });
    this.stop = new AbortController();
    const on = (target, name, handler) => target.addEventListener(name, handler.bind(this), { signal: this.stop.signal });
    outline.onchange = change => this.changed(change);
    this.surface = list.parentElement;
    list.replaceChildren();
    head.replaceChildren();
    head.classList.toggle("editable", writable);
    list.classList.toggle("editable", writable);
    on(this.surface, "click", this.click);
    on(this.surface, "pointerdown", this.press);
    on(list, "focus", this.enter);
    on(list, "blur", () => { if (!this.busy) this.select(null); });
    on(document, "keydown", this.key);
    // Controls inside a row leave the caret where it is.
    on(this.surface, "mousedown", event => { if (event.target.closest(".toggle, .bullet, .box")) event.preventDefault(); });
    on(document, "pointerdown", () => { this.pointing = true; });
    for (const name of ["pointerup", "pointercancel"]) on(document, name, () => {
      this.pointing = false;
      setTimeout(() => { this.surface.classList.remove("sweeping"); this.leave(); });
    });
    on(document, "copy", event => this.copy(event));
    on(document, "cut", event => this.copy(event, true));
    if (!writable) return;
    on(this.surface, "beforeinput", this.beforeInput);
    on(this.surface, "input", this.input);
    on(this.surface, "paste", this.paste);
    on(this.surface, "focusout", this.leave);
    on(this.surface, "compositionstart", () => { if (this.editing) this.editing.composing = true; });
    on(this.surface, "compositionend", () => {
      if (!this.editing) return;
      this.editing.composing = false;
      this.input();
    });
    on(touchbar, "pointerdown", event => event.preventDefault());
    on(touchbar, "click", event => {
      const command = event.target.closest("[data-command]")?.dataset.command;
      if (command) this.run(command);
    });
  }

  close() {
    this.stop.abort();
    this.outline.onchange = null;
    this.touchbar.hidden = true;
  }

  // Rendering

  get base() { return this.outline.get(this.zoom); }
  item(id) { return this.outline.get(id); }
  open(item) { return Boolean(this.filter) || item === this.base || !this.collapsed.has(item.id); }

  childrenOf(item) {
    if (!this.open(item)) return [];
    return item.children.filter(child =>
      (!this.filter || this.filter.has(child)) && !(this.hideDone && child.task === "done" && !this.kept.has(child.id)));
  }

  visible(item = this.base, found = []) {
    for (const child of this.childrenOf(item)) { found.push(child); this.visible(child, found); }
    return found;
  }

  changed({ structure, touched, remote }) {
    // Keep what people are working on in view while a filter is active.
    if (!remote) for (const id of touched) this.kept.add(id);
    if (!this.item(this.zoom)) {
      this.zoom = null;
      this.events.zoom(null, true);
    }
    const flash = remote && this.live;
    if (structure || this.query || this.hideDone) return this.draw(flash ? touched : null);
    // Typing changes one item. Leave the others alone.
    for (const id of touched) {
      if (id === this.zoom) this.drawHead();
      const row = this.rows.get(id);
      if (row) { this.drawRow(row, this.item(id)); if (flash) this.flash(row.row); }
    }
    this.events.drawn?.();
  }

  setQuery(query) {
    this.query = query.trim().toLowerCase();
    this.kept.clear();
    this.draw();
  }

  setHideDone(hidden) { this.hideDone = hidden; this.kept.clear(); this.draw(); }

  matches() {
    if (!this.query) return null;
    const words = this.query.split(/\s+/);
    const found = new Set();
    for (const item of descendants(this.base)) {
      const text = item.text.toLowerCase();
      if (!this.kept.has(item.id) && !words.every(word => text.includes(word))) continue;
      for (let at = item; at && at !== this.base; at = at.parent) found.add(at);
    }
    return found;
  }

  draw(flash = null) {
    this.busy = true;
    this.filter = this.matches();
    this.caret = this.editing && document.activeElement === this.editing.el ? readCaret(this.editing.el) : null;
    this.drawn = new Set();
    this.drawHead();
    this.lengths = new Map();
    this.arrange(this.list, this.base);
    for (const [list, length] of this.lengths) while (list.children.length > length) list.lastElementChild.remove();
    // Hidden rows stay around, so showing them again is quick.
    for (const [id, row] of this.rows) {
      if (this.drawn.has(id)) continue;
      row.li.remove();
      if (!this.item(id)) this.rows.delete(id);
    }
    if (this.editing && !this.editing.el.isConnected) this.finish();
    if (flash) for (const id of flash) this.flash(this.rows.get(id)?.row);
    if (this.selected && !(this.item(this.selected.anchor) && this.item(this.selected.head))) this.selected = null;
    this.drawSelection();
    this.drawMatches();
    this.busy = false;
    this.touchbar.hidden = !this.editing;
    this.events.drawn?.();
  }

  drawHead() {
    const item = this.base;
    if (this.head.dataset.id !== String(this.zoom)) {
      if (this.editing?.el === this.head) this.finish();
      this.head.dataset.id = String(this.zoom);
      this.head.source = null;
    }
    this.head.classList.toggle("done", item.task === "done");
    this.drawText(this.head, item);
  }

  // Rows move straight from list to list. Once all are in place, lists drop
  // what is left over.
  arrange(list, parent) {
    const items = this.childrenOf(parent);
    let at = list.firstChild;
    for (const item of items) {
      const row = this.rows.get(item.id) ?? this.build(item.id);
      this.drawn.add(item.id);
      if (row.li === at) at = at.nextSibling;
      else this.place(row.li, list, at);
      this.drawRow(row, item);
    }
    for (const item of items) this.arrange(this.rows.get(item.id).list, item);
    this.lengths.set(list, items.length);
  }

  // Moving the item that someone is editing drops their caret, and also their
  // focus in browsers without moveBefore. Put both back before painting.
  place(li, list, at) {
    if (list.moveBefore && li.isConnected) list.moveBefore(li, at);
    else list.insertBefore(li, at);
    if (!this.caret || !li.contains(this.editing.el)) return;
    if (document.activeElement !== this.editing.el) this.editing.el.focus({ preventScroll: true });
    writeCaret(this.editing.el, this.caret.start, this.caret.end);
  }

  build(id) {
    const li = element("li", "item");
    li.dataset.id = id;
    const row = element("div", "row");
    const toggle = element("button", "toggle", { type: "button", tabindex: "-1" });
    const bullet = element("button", "bullet", { type: "button", tabindex: "-1", "aria-label": "Zoom in" });
    const box = element("input", "box", { type: "checkbox", tabindex: "-1", "aria-label": "Done" });
    const body = element("div", "text", { dir: "auto" });
    const list = element("ul", "children");
    box.disabled = !this.writable;
    row.append(toggle, bullet, box, body);
    li.append(row, list);
    const result = { li, row, toggle, bullet, box, body, list };
    this.rows.set(id, result);
    return result;
  }

  drawRow({ row, toggle, bullet, box, body }, item) {
    const parent = item.children.length > 0;
    const open = this.open(item);
    toggle.hidden = !parent;
    toggle.setAttribute("aria-expanded", open);
    toggle.setAttribute("aria-label", open ? "Collapse" : "Expand");
    bullet.classList.toggle("folded", parent && !open);
    bullet.title = this.writable ? "Click to zoom, drag to move" : "Click to zoom";
    row.classList.toggle("done", item.task === "done");
    box.hidden = !item.task;
    box.checked = item.task === "done";
    this.drawText(body, item);
  }

  drawText(el, item) {
    const editing = this.editing?.el === el;
    const title = item.id === null;
    if (editing) {
      if (this.editing.composing) return;
      this.paint(el, item.text, title);
      this.editing.shown = item.text;
    } else if (el.source !== item.text) {
      if (title) el.textContent = item.text;
      else el.replaceChildren(render(item.text));
      el.source = item.text;
    }
    el.classList.toggle("empty", !item.text);
  }

  // Show Markdown source, touching the document only where it differs so
  // that the browser keeps its caret, spelling and input method state.
  paint(el, text, title) {
    const runs = title ? [{ text, kinds: [] }] : highlight(text);
    const heading = !title && runs[0]?.kinds.includes("heading") ? /^#*/.exec(text.trimStart())[0].length : 0;
    if (heading) el.dataset.heading = heading;
    else delete el.dataset.heading;
    const wanted = runs.filter(run => run.text).map(run => ({ ...run, className: run.kinds.join(" ") }));
    const nodes = [...el.childNodes].filter(node => node.nodeName !== "BR" && node.textContent);
    const same = nodes.length === wanted.length && nodes.every((node, i) =>
      node.textContent === wanted[i].text && (node.className ?? "") === wanted[i].className);
    const trailing = text.endsWith("\n");
    if (same && trailing === (el.lastChild?.nodeName === "BR") && nodes.length === el.childNodes.length - Number(trailing)) return;
    const caret = document.activeElement === el ? readCaret(el) : null;
    const change = caret && difference(el.textContent, text);
    el.replaceChildren(...wanted.map(run => {
      if (!run.className) return document.createTextNode(run.text);
      const span = element("span", run.className);
      span.textContent = run.text;
      return span;
    }), ...(trailing ? [document.createElement("br")] : []));
    if (!caret) return;
    // Someone else's edit before the caret pushes it along.
    const follow = offset => offset <= change.index ? offset
      : Math.max(change.index, offset + change.insert.length - change.remove);
    writeCaret(el, follow(caret.start), follow(caret.end));
  }

  flash(row) {
    if (!row) return;
    row.classList.remove("flash");
    void row.offsetWidth;
    row.classList.add("flash");
  }

  drawMatches() {
    if (!globalThis.Highlight) return;
    const ranges = [];
    const words = this.query ? this.query.split(/\s+/) : [];
    if (words.length) for (const id of this.drawn) {
      const { body } = this.rows.get(id);
      const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node.data.toLowerCase();
        for (const word of words) for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + word.length)) {
          if (at + word.length > node.length) break;
          const range = document.createRange();
          range.setStart(node, at);
          range.setEnd(node, at + word.length);
          ranges.push(range);
        }
      }
    }
    CSS.highlights.set("outline-search", new Highlight(...ranges));
  }

  // Moving the caret

  where() {
    if (!this.editing) return null;
    const caret = readCaret(this.editing.el) ?? { start: 0, end: 0 };
    return { id: this.editing.id, zoom: this.zoom, ...caret };
  }

  elementOf(id) { return id === this.zoom ? this.head : this.drawn.has(id) ? this.rows.get(id).body : null; }

  reveal(id) {
    const item = this.item(id);
    if (!item || !within(item, this.base)) return false;
    let folded = false;
    for (let at = item.parent; at && at !== this.base && item !== this.base; at = at.parent) folded = this.collapsed.delete(at.id) || folded;
    if (folded) this.events.collapsed();
    if (!this.elementOf(id)) { this.kept.add(id); this.draw(); }
    return Boolean(this.elementOf(id));
  }

  /** Start or continue editing an item's source with the given selection. */
  focus(id, start = 0, end = start) {
    if (!this.writable || !this.reveal(id)) return false;
    const el = this.elementOf(id);
    if (this.editing?.el !== el) {
      const previous = this.editing;
      this.busy = true;
      this.editing = { id, el, shown: null, composing: false };
      this.select(null);
      try { el.contentEditable = "plaintext-only"; } catch { el.contentEditable = "true"; }
      el.setAttribute("role", "textbox");
      el.setAttribute("aria-label", id === null ? "Title" : "Item");
      el.setAttribute("aria-multiline", id !== null);
      el.replaceChildren();
      this.drawText(el, this.item(id));
      // Focus moves straight from one item to the next, so phones keep the keyboard up.
      el.focus({ preventScroll: true });
      if (previous) this.settle(previous);
      this.busy = false;
      this.touchbar.hidden = false;
    }
    writeCaret(el, start, end);
    this.goal = null;
    el.scrollIntoView({ block: "nearest" });
    return true;
  }

  settle({ el, id }) {
    for (const name of ["contenteditable", "role", "aria-label", "aria-multiline", "data-heading"]) el.removeAttribute(name);
    el.source = null;
    const item = this.item(id);
    if (item) this.drawText(el, item);
  }

  finish() {
    const editing = this.editing;
    if (!editing) return;
    this.editing = null;
    this.settle(editing);
    this.touchbar.hidden = true;
    if (this.query) this.drawMatches();
  }

  leave() {
    if (this.busy || !this.editing) return;
    const { el } = this.editing;
    // Switching windows blurs the element and leaves it active. During a click,
    // wait: showing the rendered text now could move the click's target.
    queueMicrotask(() => {
      if (this.editing?.el === el && document.activeElement !== el && !this.pointing) this.finish();
    });
  }

  /** Move to the item above or below, keeping the caret's horizontal position. */
  step(direction) {
    const { el, id } = this.editing;
    const box = caretBox(el);
    const frame = el.getBoundingClientRect();
    const line = parseFloat(getComputedStyle(el).lineHeight);
    if (direction < 0 ? box.top - frame.top > line * 0.7 : frame.bottom - box.bottom > line * 0.7) { this.goal ??= box.left; return false; }
    const goal = this.goal ?? box.left;
    const target = this.neighbor(id, direction);
    if (target === undefined) return false;
    this.focus(target, direction < 0 ? this.item(target).text.length : 0);
    const next = this.elementOf(target).getBoundingClientRect();
    const point = pointIn(this.elementOf(target), goal, direction < 0 ? next.bottom - line / 2 : next.top + line / 2);
    if (point) getSelection().collapse(...point);
    this.goal = goal;
    return true;
  }

  neighbor(id, direction) {
    const order = [this.zoom, ...this.visible().map(item => item.id)];
    return order[order.indexOf(id) + direction];
  }

  // Selecting whole items

  select(selection) {
    this.selected = selection;
    this.drawSelection();
    if (!selection) return;
    if (document.activeElement !== this.list) {
      this.busy = true;
      this.list.focus({ preventScroll: true });
      this.busy = false;
      if (this.editing) this.finish();
    }
    getSelection().removeAllRanges();
    this.rows.get(selection.head)?.row.scrollIntoView({ block: "nearest" });
  }

  range() {
    if (!this.selected) return [];
    const order = this.visible();
    const [a, b] = [this.selected.anchor, this.selected.head].map(id => order.findIndex(item => item.id === id));
    return a < 0 || b < 0 ? [] : order.slice(Math.min(a, b), Math.max(a, b) + 1);
  }

  drawSelection() {
    const chosen = new Set();
    for (const item of this.range()) { chosen.add(item.id); for (const child of descendants(item)) chosen.add(child.id); }
    for (const [id, { row }] of this.rows) row.classList.toggle("selected", chosen.has(id));
  }

  enter() {
    if (this.busy || this.selected || !this.list.matches(":focus-visible")) return;
    const first = this.visible()[0];
    if (first) this.select({ anchor: first.id, head: first.id });
  }

  /** The items a command applies to, without items inside other chosen ones. */
  targets() {
    if (this.editing) return this.editing.id === this.zoom ? [] : [this.item(this.editing.id)];
    const range = this.range();
    return range.filter(item => !range.some(other => other !== item && within(item, other)));
  }

  // Commands

  edit(change, run = null, selection = this.where()) {
    return this.outline.edit(change, { run, selection });
  }

  run(command) {
    if (command === "undo" || command === "redo") return this.travel(command);
    if (command === "dismiss") { document.activeElement?.blur(); return true; }
    if (!this.writable && command !== "fold") return false;
    const targets = this.targets();
    if (!targets.length) return false;
    this[command](targets);
    return true;
  }

  travel(direction) {
    if (!this.writable) return false;
    const { outline } = this;
    const result = outline.travel(direction, this.where());
    const target = result?.selection;
    if (!target) return true;
    if (target.zoom !== this.zoom && this.item(target.zoom) && !within(this.item(target.id), this.base)) this.zoomTo(target.zoom);
    this.focus(target.id, target.start, target.end);
    return true;
  }

  indent(targets) {
    this.edit(() => {
      for (const item of targets) {
        const siblings = this.childrenOf(item.parent);
        const at = siblings.indexOf(item);
        const above = siblings[at - 1];
        if (!above || targets.includes(above)) continue;
        // The mirror updates once the edit ends, so number the whole run here.
        for (let i = 0; targets.includes(siblings[at + i]); i++) this.outline.move(siblings[at + i].id, above.id, above.children.length + i);
        this.unfold(above);
      }
    });
  }

  outdent(targets) {
    const movable = targets.filter(item => item.parent !== this.base);
    this.edit(() => {
      for (const item of movable.toReversed()) this.outline.move(item.id, item.parent.parent.id, position(item.parent) + 1);
    });
  }

  up(targets) { this.shift(targets, -1); }
  down(targets) { this.shift(targets, 1); }

  shift(targets, direction) {
    const { parent } = targets[0];
    if (targets.some(item => item.parent !== parent)) return;
    const siblings = this.childrenOf(parent);
    const passed = siblings[siblings.indexOf(targets.at(direction < 0 ? 0 : -1)) + direction];
    this.edit(() => {
      if (passed && targets.length === 1) this.outline.move(targets[0].id, parent.id, position(passed));
      // Moving the item they pass is one change however many were selected.
      else if (passed) this.outline.move(passed.id, parent.id, position(targets.at(direction < 0 ? -1 : 0)));
      else if (parent !== this.base) {
        const uncles = this.childrenOf(parent.parent);
        const beside = uncles[uncles.indexOf(parent) + direction];
        if (!beside) return;
        targets.forEach((item, i) => this.outline.move(item.id, beside.id, direction < 0 ? beside.children.length + i : i));
        this.unfold(beside);
      }
    });
    this.follow(targets);
  }

  follow(targets) {
    const id = this.editing?.id ?? this.selected?.head ?? targets[0].id;
    this.rows.get(id)?.row.scrollIntoView({ block: "nearest" });
  }

  unfold(item) { if (this.collapsed.delete(item.id)) this.events.collapsed(); }

  fold(targets, folded) {
    const parents = targets.filter(item => item.children.length);
    folded ??= parents.some(item => !this.collapsed.has(item.id));
    for (const item of parents) {
      if (folded) this.collapsed.add(item.id);
      else this.collapsed.delete(item.id);
    }
    this.events.collapsed();
    this.draw();
  }

  foldAll(folded) {
    this.collapsed.clear();
    if (folded) for (const item of descendants(this.outline.root)) if (item.children.length) this.collapsed.add(item.id);
    this.events.collapsed();
    this.draw();
  }

  task(targets) {
    const next = TASKS[(TASKS.indexOf(targets[0].task) + 1) % TASKS.length];
    this.edit(() => { for (const item of targets) this.outline.setTask(item.id, next); });
  }

  remove(targets) {
    const order = this.visible();
    const gone = item => targets.some(target => within(item, target));
    const at = order.indexOf(targets[0]);
    const next = order.slice(at).find(item => !gone(item));
    const previous = order.slice(0, at).at(-1);
    const editing = Boolean(this.editing);
    const goal = editing ? previous ?? next : next ?? previous;
    this.edit(() => { for (const item of targets) this.outline.remove(item.id); });
    if (editing) this.focus(goal?.id ?? this.zoom, goal === previous ? goal?.text.length : 0);
    else if (goal) this.select({ anchor: goal.id, head: goal.id });
    else this.focus(this.zoom, this.base.text.length);
  }

  zoomTo(id) {
    if (id === this.zoom || !this.item(id)) return;
    const { editing, zoom } = this;
    this.finish();
    this.select(null);
    this.zoom = id;
    this.events.zoom(id);
    this.draw();
    scrollTo({ top: 0 });
    const origin = this.drawn.has(zoom) && this.rows.get(zoom);
    if (origin) { origin.row.scrollIntoView({ block: "center" }); this.flash(origin.row); }
    // Keep editing the same item, or the closest one in view.
    if (editing) this.focus([editing.id, zoom].find(at => at === id || this.drawn.has(at)) ?? id);
  }

  add() {
    const last = this.base.children.at(-1);
    if (last && !last.text && !last.children.length) return this.focus(last.id);
    const id = this.edit(() => this.outline.create(this.zoom, this.base.children.length));
    this.focus(id);
  }

  // Enter splits an item at the caret.
  split() {
    const { id } = this.editing;
    const item = this.item(id);
    const { start, end } = readCaret(this.editing.el);
    const before = item.text.slice(0, start);
    const after = item.text.slice(end);
    const newTask = item.task && "open";
    if (item === this.base) {
      const first = item.children[0];
      if (first && !first.text && !first.children.length) return this.focus(first.id);
      const rest = id === null ? "" : after;
      const created = this.edit(() => {
        if (rest) this.outline.splice(id, start, item.text.length - start, "");
        return this.outline.create(id, 0, rest);
      });
      return this.focus(created);
    }
    if (continues(item.text, start)) {
      const indent = /[^\n]*$/.exec(before)[0].match(/^\s*/)[0];
      return this.insertText("\n" + indent);
    }
    if (!item.text) {
      if (item.task) return this.edit(() => this.outline.setTask(id, null));
      if (item.parent !== this.base && !item.children.length && item.parent.children.at(-1) === item) return this.outdent([item]);
    }
    if (!start && item.text) {
      this.edit(() => {
        if (end) this.outline.splice(id, 0, end, "");
        this.outline.create(item.parent.id, position(item), "", newTask);
      });
      return this.focus(id, 0);
    }
    const inside = item.children.length > 0 && this.open(item);
    const kept = before.trimEnd().length;
    const created = this.edit(() => {
      if (kept < item.text.length) this.outline.splice(id, kept, item.text.length - kept, "");
      return inside ? this.outline.create(id, 0, after, item.children[0].task && "open")
        : this.outline.create(item.parent.id, position(item) + 1, after, newTask);
    });
    this.focus(created);
  }

  insertText(text) {
    const { id, el } = this.editing;
    const { start, end } = readCaret(el);
    this.edit(() => this.outline.splice(id, start, end - start, text));
    this.focus(id, start + text.length);
  }

  /** Backspace at the start of an item, or Delete at the end of the one before. */
  join(item, above) {
    if (!above || above === this.base && !(item && !item.text && !item.children.length)) return;
    if (!item.text && !item.children.length) {
      if (above === this.base && this.base.children.length === 1 && this.base.id === null && !this.base.text) return;
      this.edit(() => this.outline.remove(item.id));
      return this.focus(above.id, above.text.length);
    }
    if (!above.text && !above.children.length && above.parent === item.parent) {
      this.edit(() => this.outline.remove(above.id));
      return this.focus(item.id, 0);
    }
    const seam = above.text.length;
    const at = above === item.parent ? 0 : above.children.length;
    this.edit(() => {
      this.outline.splice(above.id, seam, 0, item.text);
      item.children.forEach((child, i) => this.outline.move(child.id, above.id, at + i));
      this.outline.remove(item.id);
      if (item.children.length) this.unfold(above);
    });
    this.focus(above.id, seam);
  }

  // Returns whether it handled the deletion.
  erase(direction) {
    const { id, el } = this.editing;
    const { start, end } = readCaret(el);
    const item = this.item(id);
    if (start !== end || id === this.zoom && direction < 0) return false;
    if (direction < 0) {
      if (start) return false;
      if (item.task) this.edit(() => this.outline.setTask(id, null));
      else this.join(item, this.item(this.neighbor(id, -1)));
      return true;
    }
    if (start < item.text.length) return false;
    const below = this.item(this.neighbor(id, 1));
    if (below && id !== this.zoom) this.join(below, item);
    return true;
  }

  // Input events

  key(event) {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.defaultPrevented || event.target.closest?.("dialog, [popover], input, textarea")) return;
    const command = apple ? event.metaKey : event.ctrlKey;
    if (this.shortcut(event, command) || (this.editing ? this.editKey(event, command) : this.selected && this.selectKey(event, command))) {
      event.preventDefault();
    }
  }

  shortcut(event, command) {
    const { key, shiftKey, altKey } = event;
    if (command && !altKey) {
      if (key.toLowerCase() === "z") return this.run(shiftKey ? "redo" : "undo");
      if (key === "y" && !apple) return this.run("redo");
      if (key === "Enter") return this.run("task");
      if (key === "." || key === ">") return this.run("fold");
      if (shiftKey && (key === "Backspace" || key === "Delete")) return this.run("remove");
      if (shiftKey && key === "ArrowUp") return this.run("up");
      if (shiftKey && key === "ArrowDown") return this.run("down");
      if (key === "]") {
        const [item] = this.targets();
        if (item) this.zoomTo(item.id);
        return true;
      }
      if (key === "[") {
        if (this.zoom !== null) this.zoomTo(this.base.parent.id);
        return true;
      }
    }
    if (altKey && !command && !event.ctrlKey && key === "ArrowUp") return this.run("up");
    if (altKey && !command && !event.ctrlKey && key === "ArrowDown") return this.run("down");
    if (key === "Tab" && !command && !altKey && this.targets().length) return this.run(shiftKey ? "outdent" : "indent");
    return false;
  }

  editKey(event, command) {
    const { key, shiftKey, altKey } = event;
    const { id, el } = this.editing;
    const { length } = this.item(id).text;
    const plainKey = !command && !altKey && !event.ctrlKey && !event.metaKey;
    if (key !== "ArrowUp" && key !== "ArrowDown") this.goal = null;
    if (key === "Enter" && plainKey) {
      if (!shiftKey) this.split();
      else if (id !== null) this.insertText("\n");
      return true;
    }
    if (key === "Escape") {
      if (id === this.zoom) el.blur();
      else this.select({ anchor: id, head: id });
      return true;
    }
    const caret = readCaret(el);
    if (!caret) return false;
    if (key.toLowerCase() === "a" && command && caret.start === 0 && caret.end === length && id !== this.zoom) return this.selectAll();
    if (!plainKey) return false;
    if (key === "Backspace" && !shiftKey) return this.erase(-1);
    if (key === "Delete" && !shiftKey) return this.erase(1);
    const vertical = key === "ArrowUp" ? -1 : key === "ArrowDown" ? 1 : 0;
    if (vertical && shiftKey && id !== this.zoom) {
      // Extend within the text first, then to whole items.
      const box = caretBox(el);
      const frame = el.getBoundingClientRect();
      const line = parseFloat(getComputedStyle(el).lineHeight);
      if (vertical < 0 ? box.top - frame.top > line * 0.7 : frame.bottom - box.bottom > line * 0.7) return false;
      this.select({ anchor: id, head: id });
      return true;
    }
    if (vertical && !shiftKey) return this.step(vertical);
    if (shiftKey || caret.start !== caret.end) return false;
    if (key === "ArrowLeft" && caret.start === 0) return this.hop(-1);
    if (key === "ArrowRight" && caret.start === length) return this.hop(1);
    return false;
  }

  hop(direction) {
    const target = this.neighbor(this.editing.id, direction);
    if (target === undefined) return false;
    return this.focus(target, direction < 0 ? this.item(target).text.length : 0);
  }

  selectAll() {
    const order = this.visible();
    if (order.length) this.select({ anchor: order[0].id, head: order.at(-1).id });
    return true;
  }

  selectKey(event, command) {
    const { key, shiftKey, altKey } = event;
    const { anchor, head } = this.selected;
    const item = this.item(head);
    if (command && key.toLowerCase() === "a") return this.selectAll();
    if (command || altKey || event.ctrlKey || event.metaKey) return false;
    const choose = id => { this.select({ anchor: shiftKey ? anchor : id, head: id }); return true; };
    if (key === "ArrowUp" || key === "ArrowDown") {
      const target = this.neighbor(head, key === "ArrowUp" ? -1 : 1);
      if (target === undefined || target === this.zoom) return true;
      return choose(target);
    }
    if (key === "ArrowLeft") {
      if (item.children.length && this.open(item)) this.fold([item], true);
      else if (item.parent !== this.base) choose(item.parent.id);
      return true;
    }
    if (key === "ArrowRight") {
      if (item.children.length && !this.open(item)) this.fold([item], false);
      return true;
    }
    if (key === "Escape") { this.select(null); this.list.blur(); return true; }
    if (!this.writable) return false;
    if (key === "Enter") return this.focus(head, item.text.length);
    if (key === "Backspace" || key === "Delete") return this.run("remove");
    return false;
  }

  beforeInput(event) {
    if (!this.editing) return;
    if (!this.editing.composing) this.before = this.where();
    // Phones report these keys only as input events.
    const handled = {
      insertParagraph: () => this.split(),
      insertLineBreak: () => this.split(),
      historyUndo: () => this.travel("undo"),
      historyRedo: () => this.travel("redo"),
      deleteContentBackward: () => this.erase(-1),
      deleteContentForward: () => this.erase(1),
    }[event.inputType];
    if (!handled || event.isComposing) {
      if (event.inputType.startsWith("format")) event.preventDefault();
      return;
    }
    if (handled() !== false) event.preventDefault();
  }

  input() {
    const { editing, outline } = this;
    if (!editing || editing.composing) return;
    const { id, el, shown } = editing;
    let text = el.textContent;
    if (id === null) text = text.replace(/\s*\n\s*/g, " ");
    const caret = readCaret(el)?.end ?? text.length;
    const change = difference(shown, text, caret);
    if (!change.remove && !change.insert) return this.draw();
    const item = this.item(id);
    if (item.text !== shown) {
      // Someone else changed this item while an input method was composing.
      const other = difference(shown, item.text);
      if (change.index > other.index) change.index = Math.max(other.index, change.index + other.insert.length - other.remove);
      change.index = Math.min(change.index, item.text.length);
      change.remove = Math.min(change.remove, item.text.length - change.index);
    }
    const typed = change.insert === " " && id !== null && !item.task ? parseTask(text) : null;
    if (typed?.task && change.index < text.length - typed.text.length) {
      const removed = text.length - typed.text.length;
      outline.edit(() => {
        outline.splice(id, 0, removed - 1, "");
        outline.setTask(id, typed.task);
      }, { selection: this.before });
      return this.focus(id, 0);
    }
    outline.edit(() => outline.splice(id, change.index, change.remove, change.insert), { run: `text ${id}`, selection: this.before });
  }

  // Clipboard

  copy(event, cut = false) {
    if (!this.selected || document.activeElement !== this.list) return;
    const targets = this.targets();
    if (!targets.length) return;
    event.clipboardData.setData("text/plain", formatItems(targets));
    event.preventDefault();
    if (cut && this.writable) this.remove(targets);
  }

  paste(event) {
    const selecting = this.selected && !this.editing;
    if (!this.editing && !selecting) return;
    event.preventDefault();
    const text = event.clipboardData.getData("text/plain").replace(/\r\n?/g, "\n");
    if (!text) return;
    if (this.editing) {
      const { id, el } = this.editing;
      const { start } = readCaret(el);
      if (id === null) return this.insertText(text.replace(/\s*\n\s*/g, " ").trim());
      if (!text.trim().includes("\n") && !/^\s*[-*+] /.test(text)) return this.insertText(text.replace(/\n+$/, ""));
      if (continues(this.item(id).text, start)) return this.insertText(text);
    }
    const items = parseItems(text);
    if (!items.length) return;
    const at = selecting ? this.item(this.selected.head) : this.item(this.editing.id);
    const last = this.edit(() => {
      if (at === this.base) return this.outline.insert(at.id, 0, items).at(-1);
      let index = position(at) + 1;
      let id = at.id;
      if (!at.text && !selecting) {
        const [first] = items.splice(0, 1);
        this.outline.splice(id, 0, 0, first.text);
        if (first.task) this.outline.setTask(id, first.task);
        this.outline.insert(id, 0, first.children);
      } else if (!selecting && this.where().start === 0) index--;
      return this.outline.insert(at.parent.id, index, items).at(-1) ?? id;
    });
    if (selecting) this.select({ anchor: last, head: last });
    else this.focus(last, this.item(last).text.length);
  }

  // Pointers

  idAt(target) { return target.closest?.("li.item")?.dataset.id; }

  click(event) {
    const { target } = event;
    if (target.closest("a[href], summary")) return;
    const id = this.idAt(target);
    if (target.closest(".toggle")) return this.fold([this.item(id)]);
    if (target.closest(".bullet")) { if (!this.dragged) this.zoomTo(id); return; }
    if (target.closest(".box")) {
      const item = this.item(id);
      return this.edit(() => this.outline.setTask(id, item.task === "done" ? "open" : "done"));
    }
    if (!this.writable || this.editing?.el.contains(target) || this.swept) return;
    if (this.head.contains(target)) return this.editAt(this.zoom, this.head, event);
    const row = target.closest(".row");
    if (!row) return;
    if (event.shiftKey && this.selected) return this.select({ anchor: this.selected.anchor, head: id });
    this.editAt(id, this.rows.get(id).body, event);
  }

  // Edit rendered text at the position that was clicked or selected.
  editAt(id, el, event) {
    const source = this.item(id).text;
    const selection = getSelection();
    const rendered = el.textContent;
    const map = ([node, offset]) => id === null ? textBefore(el, node, offset).length : sourceOffset(source, rendered, textBefore(el, node, offset).length);
    if (!selection.isCollapsed && el.contains(selection.anchorNode) && el.contains(selection.focusNode)) {
      const range = selection.getRangeAt(0);
      return this.focus(id, map([range.startContainer, range.startOffset]), map([range.endContainer, range.endOffset]));
    }
    const point = pointIn(el, event.clientX, event.clientY);
    this.focus(id, point ? map(point) : source.length);
  }

  press(event) {
    this.dragged = this.swept = false;
    if (event.button) return;
    const id = this.idAt(event.target);
    if (!id || !this.writable) return;
    if (event.target.closest(".bullet")) return this.drag(event, id);
    if (event.pointerType !== "mouse" || !event.target.closest(".text")) return;
    if (event.shiftKey && this.editing && this.editing.id !== id && this.editing.id !== this.zoom) {
      this.sweep({ anchor: this.editing.id, head: id });
      return;
    }
    // Dragging out of an item's text selects whole items.
    this.track(event, move => {
      const over = this.idAt(document.elementFromPoint(move.clientX, move.clientY) ?? this.list);
      if (!over || (over === id && !this.swept)) return;
      this.sweep({ anchor: id, head: over });
    }, () => {});
  }

  sweep(selection) {
    this.swept = true;
    this.surface.classList.add("sweeping");
    this.select(selection);
  }

  track(event, move, end) {
    const stop = new AbortController();
    const { signal } = stop;
    const { pointerId } = event;
    const done = (finished, cancelled) => {
      if (finished && finished.pointerId !== pointerId) return;
      stop.abort();
      end(finished, cancelled);
    };
    addEventListener("pointermove", next => { if (next.pointerId === pointerId) move(next); }, { signal });
    addEventListener("pointerup", next => done(next, false), { signal });
    addEventListener("pointercancel", next => done(next, true), { signal });
    addEventListener("keydown", next => {
      if (next.key !== "Escape" || !this.dragged) return;
      next.preventDefault();
      next.stopPropagation();
      done(null, true);
    }, { signal, capture: true });
  }

  drag(event, id) {
    event.preventDefault();
    const chosen = this.selected ? this.targets() : [];
    const targets = chosen.some(item => within(this.item(id), item)) ? chosen : [this.item(id)];
    const marker = element("div", "drop-marker");
    const ghost = element("div", "drag-ghost");
    ghost.textContent = targets.length > 1 ? `${targets.length} items` : plain(targets[0].text).slice(0, 80) || "Empty item";
    let drop = null;
    let latest = event;
    let frame;
    const update = () => {
      drop = this.dropTarget(latest, targets, marker);
      ghost.style.transform = `translate(${latest.clientX + 14}px, ${latest.clientY + 10}px)`;
    };
    const scroll = () => {
      const edge = 60;
      const speed = latest.clientY < edge ? latest.clientY - edge : Math.max(0, latest.clientY - innerHeight + edge);
      if (speed) { scrollBy(0, speed / 4); update(); }
      frame = requestAnimationFrame(scroll);
    };
    this.track(event, move => {
      latest = move;
      if (!this.dragged) {
        if (Math.hypot(move.clientX - event.clientX, move.clientY - event.clientY) < DRAG_DISTANCE) return;
        this.dragged = true;
        document.body.append(marker, ghost);
        document.body.classList.add("dragging");
        for (const item of targets) this.rows.get(item.id)?.li.classList.add("dragged");
        frame = requestAnimationFrame(scroll);
      }
      update();
    }, (_, cancelled) => {
      cancelAnimationFrame(frame);
      marker.remove();
      ghost.remove();
      document.body.classList.remove("dragging");
      for (const item of targets) this.rows.get(item.id)?.li.classList.remove("dragged");
      if (this.dragged && !cancelled && drop) this.drop(targets, drop);
    });
  }

  // The gap under the pointer allows several depths. The horizontal position picks one.
  dropTarget(event, targets, marker) {
    const order = this.visible().filter(item => !targets.some(target => within(item, target)));
    const frame = this.list.getBoundingClientRect();
    let above = null;
    let line = frame.top;
    let below = order[0] ?? null;
    for (const [i, item] of order.entries()) {
      const box = this.rows.get(item.id).row.getBoundingClientRect();
      if (event.clientY < box.top + box.height / 2) break;
      above = item;
      line = box.bottom;
      below = order[i + 1] ?? null;
    }
    const depth = item => { let count = 0; for (let at = item; at !== this.base; at = at.parent) count++; return count; };
    const step = parseFloat(getComputedStyle(this.list).getPropertyValue("--step"));
    const deepest = above ? depth(above) + 1 : 1;
    const shallowest = below ? depth(below) : 1;
    const wanted = Math.round((event.clientX - frame.left - step * 1.5) / step) + 1;
    const level = Math.max(Math.min(shallowest, deepest), Math.min(deepest, wanted));
    marker.style.left = `${frame.left + (level - 1) * step + step}px`;
    marker.style.top = `${line - 1}px`;
    marker.style.width = `${Math.max(40, frame.width - level * step)}px`;
    if (!above) return { parent: this.base, after: null };
    if (level === deepest) return { parent: above, after: null };
    let after = above;
    while (depth(after) > level) after = after.parent;
    return { parent: after.parent, after };
  }

  drop(targets, { parent, after }) {
    const order = [...parent.children];
    this.edit(() => {
      let previous = after;
      for (const item of targets) {
        if (order.includes(item)) order.splice(order.indexOf(item), 1);
        const index = previous ? order.indexOf(previous) + 1 : 0;
        order.splice(index, 0, item);
        this.outline.move(item.id, parent.id, index);
        previous = item;
      }
      this.unfold(parent);
    });
    for (const item of targets) this.flash(this.rows.get(item.id)?.row);
  }
}
