import { emojiSuggestions, shortcode } from "./shortcodes.js";

const $ = id => document.getElementById(id);

// Keep the handle reachable at either limit.
export function splitter(divider, container, defaultSize, storageKey, update) {
  let size = defaultSize;
  let collapsedLabel = "";
  let grabOffset = 0;
  const vertical = () => divider.getAttribute("aria-orientation") === "vertical";
  const dimension = () => vertical() ? "width" : "height";
  const origin = () => vertical() ? "left" : "top";
  const pointer = event => vertical() ? event.clientX : event.clientY;
  // The collapsed handle is wider. Use the expanded track length when reopening it.
  function trackLength() {
    const handle = parseFloat(getComputedStyle(divider).getPropertyValue("--divider-thickness"));
    return container.getBoundingClientRect()[dimension()] - handle;
  }
  function measure() {
    if (!divider.getClientRects().length) return;
    const bounds = container.getBoundingClientRect(), handle = divider.getBoundingClientRect();
    const pixels = Math.round(handle[origin()] - bounds[origin()]);
    divider.dataset.pixels = pixels + " px";
    divider.setAttribute("aria-valuenow", pixels);
    divider.setAttribute("aria-valuemax", Math.round(bounds[dimension()] - handle[dimension()]));
    divider.setAttribute("aria-valuetext", collapsedLabel ? collapsedLabel + " collapsed" : pixels + " pixels");
  }
  const observer = new ResizeObserver(measure);
  observer.observe(container);
  observer.observe(divider);
  function render(value) {
    size = Math.max(0, Math.min(100, value));
    divider.classList.toggle("collapsed", size === 0 || size === 100);
    collapsedLabel = update(size);
    measure();
  }
  function setPixels(position, available) {
    if (available <= 0) return;
    const pixels = Math.round(position);
    render(position >= available || pixels >= available ? 100 : Math.max(0, pixels) / available * 100);
  }
  function save() {
    try { localStorage.setItem(storageKey(), String(size)); } catch {}
  }
  function restore() {
    let value = defaultSize;
    try {
      const saved = localStorage.getItem(storageKey());
      if (saved !== null && saved.trim() && Number.isFinite(Number(saved))) value = Number(saved);
    } catch {}
    render(value);
  }
  divider.onpointerdown = event => {
    if (event.button !== 0 || !event.isPrimary) return;
    grabOffset = pointer(event) - container.getBoundingClientRect()[origin()] - size / 100 * trackLength();
    divider.setPointerCapture(event.pointerId);
    divider.toggleAttribute("data-dragging", true);
    document.body.classList.add("resizing");
  };
  divider.onpointermove = event => {
    if (!divider.hasPointerCapture(event.pointerId)) return;
    const bounds = container.getBoundingClientRect();
    setPixels(pointer(event) - bounds[origin()] - grabOffset, trackLength());
  };
  divider.onlostpointercapture = () => {
    divider.removeAttribute("data-dragging");
    document.body.classList.remove("resizing");
    save();
  };
  divider.onkeydown = event => {
    const less = vertical() ? "ArrowLeft" : "ArrowUp";
    const more = vertical() ? "ArrowRight" : "ArrowDown";
    if (event.key === less || event.key === more) {
      const available = trackLength();
      const step = event.shiftKey ? 10 : 1;
      setPixels(size / 100 * available + (event.key === less ? -step : step), available);
    } else if (event.key === "Home") render(0);
    else if (event.key === "End") render(100);
    else if (event.key === "Enter") render(defaultSize);
    else return;
    event.preventDefault();
    save();
  };
  function reset() { render(defaultSize); save(); }
  divider.ondblclick = reset;
  return { restore, reset, get size() { return size; } };
}

function nicknameDivider() {
  const handle = $("nick-divider"), stream = handle.parentElement;
  const key = "cc.me nickname column width";
  const max = () => Math.max(32, stream.clientWidth - 170);
  const width = () => stream.querySelector(".chat-line .nick")?.offsetWidth ?? 0;
  function measure() {
    if (!handle.getClientRects().length) return;
    handle.setAttribute("aria-valuemax", max());
    handle.setAttribute("aria-valuenow", width());
    handle.setAttribute("aria-valuetext", width() + " pixels");
  }
  function set(pixels) {
    stream.style.setProperty("--nick-width", Math.max(32, Math.min(max(), Math.round(pixels))) + "px");
    measure();
  }
  function save() {
    try { localStorage.setItem(key, stream.style.getPropertyValue("--nick-width")); } catch {}
  }
  function reset() { stream.style.removeProperty("--nick-width"); measure(); save(); }
  try {
    const value = localStorage.getItem(key);
    if (value && /^\d+px$/.test(value)) stream.style.setProperty("--nick-width", value);
  } catch {}
  let start, initial;
  handle.onpointerdown = e => {
    if (!e.isPrimary || e.button !== 0) return;
    start = e.clientX; initial = width();
    handle.setPointerCapture(e.pointerId);
    handle.toggleAttribute("data-dragging", true);
    document.body.classList.add("resizing");
  };
  handle.onpointermove = e => { if (handle.hasPointerCapture(e.pointerId)) set(initial + e.clientX - start); };
  handle.onlostpointercapture = () => {
    handle.removeAttribute("data-dragging"); document.body.classList.remove("resizing"); save();
  };
  handle.ondblclick = reset;
  handle.onkeydown = e => {
    const step = e.shiftKey ? 10 : 1;
    if (e.key === "ArrowLeft") set(width() - step);
    else if (e.key === "ArrowRight") set(width() + step);
    else if (e.key === "Home") set(32);
    else if (e.key === "End") set(max());
    else if (e.key === "Enter") reset();
    else return;
    e.preventDefault(); save();
  };
  const observer = new ResizeObserver(measure);
  observer.observe(stream); observer.observe(handle);
}

export function workspacePanels(changed) {
  nicknameDivider();
  const layout = $("room-layout"), work = $("workspace");
  const paneDivider = $("pane-divider"), videoDivider = $("video-divider");
  const wide = matchMedia("(min-width: 56.25em)");
  const pane = splitter(paneDivider, work, 60, () => wide.matches ? "cc.me horizontal room split" : "cc.me vertical room split", size => {
    const collapsed = size === 0 ? "Text chat" : size === 100 ? "Files" : "";
    $("chat-panel").hidden = size === 0;
    $("files-panel").hidden = size === 100;
    work.style.setProperty("--chat-track", size + "fr");
    work.style.setProperty("--files-track", (100 - size) + "fr");
    $("divider-label").textContent = collapsed;
    changed();
    return collapsed;
  });
  const video = splitter(videoDivider, layout, 20, () => "cc.me video height", size => {
    layout.style.setProperty("--video-track", size + "fr");
    layout.style.setProperty("--workspace-track", (100 - size) + "fr");
    layout.dataset.videoSize = size;
    const label = size === 0 ? "Video feeds" : size === 100 ? "Text chat and Files" : "";
    $("video-divider-label").textContent = label;
    changed();
    return label;
  });
  function restorePanes() {
    paneDivider.setAttribute("aria-orientation", wide.matches ? "vertical" : "horizontal");
    pane.restore();
  }
  wide.addEventListener("change", restorePanes);
  const visible = name => (video.size < 100 || $("video-stage").hidden) && (name === "chat" ? pane.size > 0 : pane.size < 100);
  return {
    restore() { restorePanes(); video.restore(); },
    visible,
    open(name) {
      if (video.size === 100 && !$("video-stage").hidden) video.reset();
      if (!visible(name)) pane.reset();
    },
  };
}

// @ opens the roster. Tab also completes an unadorned IRC-style nickname prefix.
export function chatCompletion(input, list, roster) {
  let matches = [], active = 0, range, bare = false, emoji;
  function close() {
    list.hidden = true; matches = []; bare = false; emoji = null;
    input.ariaExpanded = "false";
    list.replaceChildren();
    input.removeAttribute("aria-activedescendant");
  }
  function insert(value, start, end) {
    if (input.value.length - (end - start) + value.length > input.maxLength) return close();
    input.setRangeText(value, start, end, "end");
    close(); input.focus(); input.dispatchEvent(new Event("input", { bubbles: true }));
  }
  function accept(i) {
    const name = matches[i];
    if (!name) return;
    if (emoji) return insert(name + (emoji.end === input.value.length ? " " : ""), emoji.start, emoji.end);
    const [start, caret, prefix] = range;
    const after = input.value.slice(caret);
    // Complete the current word at the caret while preserving adjacent punctuation.
    const tail = /^[\p{L}\p{N}\p{M}_-]+/u.exec(after)?.[0] || "";
    const end = caret + (name.toLocaleLowerCase().startsWith((prefix + tail).toLocaleLowerCase()) ? tail.length : 0);
    const next = input.value.slice(end);
    const space = /^[\s.,!?;:)\]]/u.test(next) ? "" : " ";
    const suffix = bare && start === 0 && !next.startsWith(":") ? ":" + space : space;
    insert((bare ? "" : "@") + name + suffix, start, end);
  }
  function select(i) {
    active = (i + matches.length) % matches.length;
    Array.from(list.children).forEach((el,j) => el.setAttribute("aria-selected", String(j === active)));
    input.setAttribute("aria-activedescendant", list.children[active].id);
    list.children[active].scrollIntoView({ block: "nearest" });
  }
  function update(allowBare = false) {
    if (document.activeElement !== input || input.selectionStart !== input.selectionEnd) return close();
    emoji = emojiSuggestions(input);
    if (emoji) return show(emoji.choices);
    if (!roster) return close();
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
    show(names);
  }
  function show(names) {
    const label = emoji ? "Emoji suggestions" : "Nickname suggestions";
    if (list.ariaLabel === label && names.length === matches.length && names.every((n,i) => n === matches[i])) return;
    list.ariaLabel = label;
    matches = names;
    list.replaceChildren(...names.map((n,i) => {
      const el = document.createElement("div"); el.id = list.id + "-" + i; el.setAttribute("role", "option");
      el.textContent = emoji ? shortcode(n) + " " + n : n;
      el.onpointerdown = e => e.preventDefault(); el.onclick = () => accept(i); return el;
    }));
    input.ariaExpanded = "true";
    list.hidden = false; select(0);
  }
  input.addEventListener("input", e => e.isComposing ? close() : update());
  input.addEventListener("click", () => update());
  input.addEventListener("blur", close);
  input.addEventListener("keyup", e => { if (["ArrowLeft","ArrowRight","Home","End"].includes(e.key)) update(); });
  return { close, refresh() { if (!list.hidden && !emoji) update(bare); }, key(e) {
    if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return false;
    if (roster && list.hidden && e.key === "Tab") {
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
