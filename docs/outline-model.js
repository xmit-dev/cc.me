import { LoroDoc, LoroText, UndoManager } from "./loro-1.21.3/index.js";
import { difference } from "./text.js";

const TYPING_PAUSE = 700;

/**
 * A Loro movable tree of items with a plain JavaScript mirror for rendering.
 * Every item has { id, parent, children, text, task }. The root has a null id,
 * and its text is the outline's title. A task is "open", "done" or null.
 */
export class Outline {
  root = { id: null, parent: null, children: [], text: "", task: null };
  items = new Map();
  selection = { value: null, cursors: [] };

  constructor() {
    this.doc = new LoroDoc();
    this.tree = this.doc.getTree("items");
    this.title = this.doc.getText("title");
    this.history = new UndoManager(this.doc, {
      maxUndoSteps: 500,
      onPush: () => this.selection,
      onPop: (_, selection) => { this.restored = selection; },
    });
    this.doc.subscribe(batch => this.follow(batch));
  }

  get(id) { return id === null ? this.root : this.items.get(id); }

  follow(batch) {
    let structure = false;
    const touched = new Set();
    for (const { diff, path, target } of batch.events) {
      if (diff.type === "tree") {
        structure = true;
        for (const change of diff.diff) if (change.action === "create") touched.add(change.target);
        if (!this.patch(diff.diff)) this.mirror();
      } else if (target === this.title.id) touched.add(null);
      else if (path[0] === "items" && path[1]) touched.add(path[1]);
    }
    for (const id of touched) {
      const item = this.get(id);
      if (item) this.read(item);
    }
    this.onchange?.({ structure, touched, remote: batch.by === "import" });
  }

  // Applying Loro's changes keeps edits fast in outlines with many items.
  patch(changes) {
    for (const { action, target, parent, index } of changes) {
      let item = this.items.get(target);
      if (action === "create") {
        if (item) return false;
        this.items.set(target, item = { id: target, children: [], text: "", task: null });
      } else {
        if (!item) return false;
        item.parent.children.splice(item.parent.children.indexOf(item), 1);
        if (action === "delete") {
          this.items.delete(target);
          for (const child of descendants(item)) this.items.delete(child.id);
          continue;
        }
      }
      item.parent = this.get(parent ?? null);
      if (!item.parent || index > item.parent.children.length) return false;
      item.parent.children.splice(index, 0, item);
    }
    return true;
  }

  // Rebuild from Loro's own view of the tree.
  mirror() {
    this.items = new Map();
    const visit = (nodes, parent) => nodes.map(node => {
      const item = { id: node.id, parent };
      this.read(item);
      this.items.set(node.id, item);
      item.children = visit(node.children, item);
      return item;
    });
    this.root.children = visit(this.tree.getShallowValue(), this.root);
  }

  read(item) {
    if (item === this.root) { item.text = this.title.toString(); return; }
    const data = this.tree.getNodeByID(item.id).data;
    item.text = data.get("text")?.toString() ?? "";
    const task = data.get("task");
    item.task = task === "open" || task === "done" ? task : null;
  }

  textOf(id) {
    return id === null ? this.title : this.tree.getNodeByID(id).data.get("text");
  }

  // Loro cursors stay beside the same words while other people edit.
  hold(selection) {
    const text = selection && this.get(selection.id) ? this.textOf(selection.id) : null;
    this.selection = text
      ? { value: { id: selection.id, zoom: selection.zoom }, cursors: [text.getCursor(selection.start), text.getCursor(selection.end)] }
      : { value: null, cursors: [] };
  }

  /**
   * Run edits as one undo step. Edits sharing a `run` close together in time,
   * such as typing in one item, merge into the previous step.
   */
  edit(change, { run = null, selection = null } = {}) {
    this.hold(selection);
    this.history.setMergeInterval(run !== null && run === this.run ? TYPING_PAUSE : 0);
    this.run = run;
    const result = change();
    this.doc.commit();
    this.onedit?.();
    return result;
  }

  undo() { return this.travel("undo"); }
  redo() { return this.travel("redo"); }

  travel(direction, selection = null) {
    this.hold(selection);
    this.restored = null;
    this.run = null;
    if (!this.history[direction]()) return null;
    this.onedit?.();
    const { value, cursors } = this.restored ?? {};
    if (!value || !this.get(value.id)) return { selection: null };
    const [start, end] = cursors.map(cursor => this.doc.getCursorPos(cursor)?.offset ?? 0);
    return { selection: { ...value, start, end } };
  }

  // The methods below belong inside edit().

  setText(id, text, caret) {
    const container = this.textOf(id);
    const change = difference(container.toString(), text, caret);
    this.splice(id, change.index, change.remove, change.insert);
  }

  splice(id, index, remove, insert) {
    const container = this.textOf(id);
    if (remove) container.delete(index, remove);
    if (insert) container.insert(index, insert);
  }

  create(parent, index, text = "", task = null) {
    const node = this.tree.createNode(parent ?? undefined, index);
    const container = node.data.setContainer("text", new LoroText());
    if (text) container.insert(0, text);
    if (task) node.data.set("task", task);
    return node.id;
  }

  /** Insert parsed { text, task, children } items. Returns the new top-level ids. */
  insert(parent, index, items) {
    return items.map((item, offset) => {
      const id = this.create(parent, index + offset, item.text, item.task);
      this.insert(id, 0, item.children);
      return id;
    });
  }

  setTask(id, task) {
    const data = this.tree.getNodeByID(id).data;
    if (task) data.set("task", task);
    else data.delete("task");
  }

  move(id, parent, index) { this.tree.move(id, parent ?? undefined, index); }
  remove(id) { this.tree.delete(id); }
}

export function* descendants(item) {
  for (const child of item.children) { yield child; yield* descendants(child); }
}

export function within(item, ancestor) {
  for (let at = item; at; at = at.parent) if (at === ancestor) return true;
  return false;
}

export const position = item => item.parent.children.indexOf(item);
