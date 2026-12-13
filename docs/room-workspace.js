const $ = id => document.getElementById(id);

export function workspacePanels(changed) {
  const work = $("workspace");
  const divider = $("pane-divider");
  const defaultSize = 60;
  const storageKey = "cc.me vertical room split";
  let size = defaultSize;
  let grabOffset = 0;
  function render(value) {
    size = Math.max(0, Math.min(100, Math.round(value)));
    const collapsed = size === 0 ? "Text chat" : size === 100 ? "Files" : "";
    $("chat-panel").hidden = size === 0;
    $("files-panel").hidden = size === 100;
    work.style.setProperty("--chat-track", size + "fr");
    work.style.setProperty("--files-track", (100 - size) + "fr");
    divider.classList.toggle("collapsed", Boolean(collapsed));
    $("divider-label").textContent = collapsed;
    divider.setAttribute("aria-valuenow", size);
    divider.setAttribute("aria-valuetext", collapsed ? collapsed + " collapsed" : "Text chat " + size + "%");
    changed();
  }
  function save() {
    try { localStorage.setItem(storageKey, String(size)); } catch {}
  }
  function restore() {
    let value = defaultSize;
    try {
      const saved = localStorage.getItem(storageKey);
      if (saved !== null && /^\d{1,3}$/.test(saved)) value = Number(saved);
    } catch {}
    render(value);
  }
  divider.onpointerdown = event => {
    if (event.button !== 0) return;
    grabOffset = event.clientY - divider.getBoundingClientRect().top;
    divider.setPointerCapture(event.pointerId);
    document.body.classList.add("resizing");
  };
  divider.onpointermove = event => {
    if (!divider.hasPointerCapture(event.pointerId)) return;
    const bounds = work.getBoundingClientRect();
    const available = bounds.height - divider.offsetHeight;
    if (available <= 0) return;
    const position = event.clientY - bounds.top - Math.min(grabOffset, divider.offsetHeight);
    // Snap the final few pixels to an edge, keeping the handle reachable.
    render(position <= 12 ? 0 : position >= available - 12 ? 100 : 100 * position / available);
  };
  divider.onlostpointercapture = () => { document.body.classList.remove("resizing"); save(); };
  divider.onkeydown = event => {
    const next = { ArrowUp: size - 5, ArrowDown: size + 5, Home: 0, End: 100, Enter: defaultSize }[event.key];
    if (next === undefined) return;
    event.preventDefault(); render(next); save();
  };
  divider.ondblclick = () => { render(defaultSize); save(); };
  const visible = name => name === "chat" ? size > 0 : size < 100;
  return { restore, visible, open(name) {
    if (!visible(name)) { render(defaultSize); save(); }
  }};
}

// @ opens the roster. Tab also completes an unadorned IRC-style nickname prefix.
export function nicknameCompletion(input, list, roster) {
  let matches = [], active = 0, range, bare = false;
  function close() {
    list.hidden = true; matches = []; bare = false;
    list.replaceChildren();
    input.removeAttribute("aria-activedescendant");
  }
  function accept(i) {
    const name = matches[i];
    if (!name || !range) return;
    const [start, caret, prefix] = range;
    const after = input.value.slice(caret);
    // Complete the current word at the caret while preserving adjacent punctuation.
    const tail = /^[\p{L}\p{N}\p{M}_-]+/u.exec(after)?.[0] || "";
    const end = caret + (name.toLocaleLowerCase().startsWith((prefix + tail).toLocaleLowerCase()) ? tail.length : 0);
    const next = input.value.slice(end);
    const space = /^[\s.,!?;:)\]]/u.test(next) ? "" : " ";
    const suffix = bare && start === 0 && !next.startsWith(":") ? ":" + space : space;
    const value = (bare ? "" : "@") + name + suffix;
    if (input.value.length - (end - start) + value.length > input.maxLength) return close();
    input.setRangeText(value, start, end, "end");
    close(); input.focus(); input.dispatchEvent(new Event("input", { bubbles: true }));
  }
  function select(i) {
    active = (i + matches.length) % matches.length;
    Array.from(list.children).forEach((el,j) => el.setAttribute("aria-selected", String(j === active)));
    input.setAttribute("aria-activedescendant", list.children[active].id);
    list.children[active].scrollIntoView({ block: "nearest" });
  }
  function update(allowBare = false) {
    if (document.activeElement !== input || input.selectionStart !== input.selectionEnd) return close();
    const caret = input.selectionStart;
    const prefix = input.value.slice(0, caret);
    const mention = /(?:^|\s)@([^@\s]*)$/u.exec(prefix);
    const word = mention || (allowBare && /(?:^|\s)([^@\s]+)$/u.exec(prefix));
    if (!word) return close();
    const query = word[1].toLocaleLowerCase();
    const names = [...new Set(roster())].filter(n => n.toLocaleLowerCase().startsWith(query)).sort((a,b) => a.localeCompare(b));
    if (!names.length) return close();
    const start = caret - word[1].length - (mention ? 1 : 0);
    range = [start, caret, word[1]];
    bare = !mention;
    if (!list.hidden && names.length === matches.length && names.every((n,i) => n === matches[i])) return;
    matches = names;
    list.replaceChildren(...names.map((n,i) => {
      const el = document.createElement("div"); el.id = "nick-option-" + i; el.setAttribute("role", "option");
      el.textContent = n; el.onpointerdown = e => e.preventDefault(); el.onclick = () => accept(i); return el;
    }));
    list.hidden = false; select(0);
  }
  input.addEventListener("input", e => e.isComposing ? close() : update());
  input.addEventListener("click", () => update());
  input.addEventListener("blur", close);
  input.addEventListener("keyup", e => { if (["ArrowLeft","ArrowRight","Home","End"].includes(e.key)) update(); });
  return { close, refresh() { if (!list.hidden) update(bare); }, key(e) {
    if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return false;
    if (list.hidden && e.key === "Tab") {
      update(true);
      if (list.hidden) return false;
      e.preventDefault();
      if (matches.length === 1) accept(0);
      return true;
    }
    if (list.hidden || !["Escape","Enter","Tab","ArrowUp","ArrowDown"].includes(e.key)) return false;
    e.preventDefault();
    if (e.key === "Escape") close();
    else if (e.key === "ArrowUp" || e.key === "ArrowDown") select(active + (e.key === "ArrowUp" ? -1 : 1));
    else accept(active);
    return true;
  }};
}
