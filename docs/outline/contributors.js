import { Identity } from "./identity.js";

// Reverse the binary digits after the decimal point. Each new bit bisects
// the widest remaining gaps around the hue circle, starting opposite red.
export function hue(index) {
  let angle = 0;
  for (let step = 180; index; step /= 2, index = Math.floor(index / 2)) {
    if (index % 2) angle += step;
  }
  return angle;
}

const $ = selector => document.querySelector(selector);
const short = id => id.slice(0, 8);

export class Contributors extends Identity {
  people = new Map();
  revision = 0;
  peers = [];
  connections = 0;

  palette() {
    // All replicas agree on first contributions, including concurrent arrivals.
    const spans = [...this.ranges.values()].flat()
      .sort((a, b) => a.lamport - b.lamport || a.peer.localeCompare(b.peer));
    const ids = [...new Set(spans.map(s => this.aliases.get(s.id) || s.id))];
    const names = Array.from(this.profiles, ([id, profile]) => [id, profile.name]);
    const signature = JSON.stringify([ids, [...this.aliases], names, this.id]);
    if (this.signature === signature) return;
    this.signature = signature;
    this.revision++;
    this.people.clear();
    for (const [i, id] of ids.entries()) {
      const label = this.profiles.get(id)?.name || (id === this.id && this.account?.name) || "Contributor " + (i + 1);
      this.people.set(id, { id, label, hue: hue(i), title: label + " · " + short(id) });
    }
    this.participants();
  }

  person(id) { return this.people.get(this.aliases.get(id) || id); }

  counts({ connections }) {
    if (this.connections === connections) return;
    this.connections = connections;
    this.participants();
  }

  online(peers) {
    this.peers = peers;
    this.participants();
  }

  participants() {
    const live = new Map(this.peers.map(p => [p.id, p.name]));
    if (this.sync.editable) live.set(this.id, this.name);
    const details = [];
    for (const id of new Set([...this.people.keys(), ...live.keys()])) {
      const person = this.people.get(id);
      const entry = document.createElement("span");
      const self = id === this.id;
      const label = person?.label || live.get(id) || this.profiles.get(id)?.name || (self ? "You" : "Guest " + short(id));
      entry.textContent = label + (self && label !== "You" ? " (you)" : "");
      entry.className = "participant";
      if (person) identify(entry, person);
      const online = this.connections && live.has(id);
      const status = !this.connections ? "Unknown" : online ? "Online" : "Offline";
      entry.title = label + " · " + short(id) + " · " + status;
      entry.classList.toggle("online", !!online);
      const item = document.createElement("li");
      const type = document.createElement("small");
      type.textContent = (id.length === 43 ? "Guest" : "Passkey") + " · " + status;
      const identity = document.createElement("code");
      identity.textContent = id;
      item.append(entry, type, identity);
      details.push(item);
    }
    const readers = Math.max(0, this.connections - this.peers.length - Number(this.sync.editable));
    if (readers) {
      const viewers = document.createElement("li");
      viewers.textContent = readers + (readers === 1 ? " viewer" : " viewers") + (this.sync.editable ? "" : " (including you)");
      details.push(viewers);
    }
    const count = live.size + readers;
    const button = $("#participants");
    const label = this.connections
      ? count + (count === 1 ? " participant" : " participants") : "Participants";
    button.querySelector("span").textContent = button.ariaLabel = label;
    button.dataset.count = this.connections ? count : "";
    button.title = this.connections ? "Show participants · " + count + " online" : "Show participants";
    $("#contributors").replaceChildren(...details);
  }

  // Keep the true caret when inserting a repeated character, e.g. before "aaa".
  update(text, value, caret = value.length) {
    const old = text.toString();
    if (old === value) return;
    let start = 0, end = old.length, stop = value.length;
    const limit = Math.max(0, Math.min(caret, end - (stop - caret)));
    while (start < limit && old[start] === value[start]) start++;
    while (end > start && stop > start && old[end - 1] === value[stop - 1]) {
      end--;
      stop--;
    }
    // Never cut a surrogate pair in half when replacing one emoji with another.
    if (start && /[\uD800-\uDBFF]/.test(old[start - 1])) start--;
    if (/[\uDC00-\uDFFF]/.test(old[end])) { end++; stop++; }
    const delta = [];
    if (start) delta.push({ retain: start });
    if (end > start) delta.push({ delete: end - start });
    if (stop > start) delta.push({ insert: value.slice(start, stop) });
    text.applyDelta(delta);
  }

  // Loro's spans use Unicode scalar counters, while DOM offsets use UTF-16.
  // Read the immutable insert operation behind each visible span.
  runs(text, start = 0) {
    const runs = [];
    let offset = 0;
    text.iter(chunk => {
      const from = Math.max(start, offset);
      offset += chunk.length;
      if (from >= offset) return true;
      const cursor = text.getCursor(from);
      const pos = cursor?.pos();
      cursor?.free();
      if (!pos) return true;
      const { peer, counter } = pos;
      const span = this.range(peer, counter);
      const insert = chunk.slice(from - offset + chunk.length);
      if (!span?.moves.length) {
        runs.push({ peer, counter, id: span?.id, insert });
        return true;
      }
      const parts = [...insert];
      let at = 0;
      while (at < parts.length) {
        const current = counter + at;
        let n = parts.length - at;
        let origin = { peer, counter: current, id: span?.id };
        for (const move of span?.moves || []) {
          if (!Array.isArray(move)) continue;
          const [to, source, first, length] = move;
          if (current < to) { n = Math.min(n, to - current); break; }
          if (current >= to + length) continue;
          n = Math.min(n, to + length - current);
          const index = first + current - to;
          const sourceSpan = this.range(source, index);
          if (!sourceSpan) origin.id = undefined;
          else if (this.matches(sourceSpan, index, parts.slice(at, at + n).join(""))) {
            origin = { peer: source, counter: index, id: sourceSpan.id };
          }
          break;
        }
        runs.push({ ...origin, insert: parts.slice(at, at + n).join("") });
        at += n;
      }
      return true;
    });
    return runs;
  }

  // A move may credit another contributor only for the exact text that
  // contributor signed. A shared document editor can otherwise forge a mark.
  matches(span, counter, value) {
    const length = [...value].length;
    if (counter + length > span.counter + span.length) return false;
    const changes = this.doc.exportJsonInIdSpan({ peer: span.peer, counter, length });
    return changes.flatMap(c => c.ops).map(op => op.content.text).join("") === value;
  }

  transfer(target, runs) {
    const start = target.length;
    target.insert(start, runs.map(run => run.insert).join(""));
    if (!runs.length) return;
    const cursor = target.getCursor(start);
    let { counter } = cursor.pos();
    cursor.free();
    for (const run of runs) {
      const length = [...run.insert].length;
      if (run.id !== this.id) this.moves.push([counter, run.peer, run.counter, length]);
      counter += length;
    }
  }

  // Loro restores deleted characters with fresh insertion IDs on undo. Keep
  // credit for the exact fragments the undone operation removed.
  restore(before) {
    const ops = (start, end) => this.doc.exportJsonInIdSpan({
      peer: this.peer, counter: start, length: end - start,
    }).flatMap(change => change.ops);
    const removed = ops(this.undone.start, this.undone.end).filter(op =>
      op.container.endsWith(":Text") && op.content.type === "delete");
    for (const { container, counter, content } of ops(before, this.end())) {
      if (!content.text) continue;
      const fragments = [];
      for (const op of removed) {
        if (op.container !== container) continue;
        const [start, peer] = op.content.start_id.split("@");
        const length = Math.abs(op.content.len);
        const index = Number(start) + Math.min(0, op.content.len + 1);
        const span = this.range(peer, index);
        if (!span) continue;
        const source = this.doc.exportJsonInIdSpan({ peer, counter: index, length });
        const value = source.flatMap(c => c.ops).map(o => o.content.text).join("");
        const offset = content.text.indexOf(value);
        if (!value || offset < 0) continue;
        const at = counter + [...content.text.slice(0, offset)].length;
        const move = span.moves.find(([to, , , n]) => index >= to && index + length <= to + n);
        if (move) fragments.push([at, move[1], move[2] + index - move[0], length]);
        else if (span.id !== this.id) fragments.push([at, peer, index, length]);
      }
      let end = counter;
      for (const fragment of fragments.sort((a, b) => a[0] - b[0])) {
        if (fragment[0] < end) continue;
        this.moves.push(fragment);
        end = fragment[0] + fragment[3];
      }
    }
  }
}

export function identify(element, person) {
  element.dataset.author = person.id;
  element.style.setProperty("--hue", person.hue);
  element.title = person.title;
}

// Match the sanitized, rendered text back to the Markdown in document order.
// Retain offsets on the text nodes for both click-to-edit and live carets.
// Delimiters, link targets and other hidden syntax don't need a visible mark.
export function highlight(root, source, delta, contributors) {
  const runs = [];
  for (const { id, insert } of delta) {
    const person = contributors.person(id);
    if (runs.length && runs.at(-1).person === person) runs.at(-1).length += insert.length;
    else runs.push({ person, length: insert.length });
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const parts = [];
  while (walker.nextNode()) parts.push(walker.currentNode);
  let offset = 0, index = 0, end = 0, person;
  for (const part of parts) {
    if (!part.length || (part.data === "\n" && !part.parentElement?.closest("pre"))) continue;
    const shortcode = part.parentElement?.classList.contains("emoji") && part.parentElement.title;
    const raw = shortcode || part.data;
    let start = source.indexOf(raw, offset);
    if (start < 0) {
      // Marked adds whitespace around list items and at the end of code.
      const trimmed = raw.trim();
      if (!trimmed) continue;
      start = source.indexOf(trimmed, offset);
      if (start < 0) continue;
      start = Math.max(offset, start - raw.indexOf(trimmed));
    }
    offset = Math.min(source.length, start + raw.length);
    while (start < offset) {
      while (end <= start && index < runs.length) {
        const run = runs[index++];
        end += run.length;
        person = run.person;
      }
      // An emoji is atomic even when several authors typed its shortcode.
      const stop = shortcode ? offset : Math.min(offset, end);
      if (stop <= start) break;
      const node = document.createTextNode(shortcode ? part.data : part.data.slice(0, stop - start));
      node.sourceOffset = start;
      if (shortcode) node.sourceEnd = stop;
      if (person && stop <= end) {
        const mark = document.createElement("mark");
        identify(mark, person);
        mark.append(node);
        part.before(mark);
      } else part.before(node);
      part.deleteData(0, node.length);
      start = stop;
    }
    if (!part.length) part.remove();
  }
}
