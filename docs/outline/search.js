import { codeLineStarts } from "./markdown.js";
import { emojiSuggestions, shortcode } from "/rooms/shortcodes.js";

const $ = selector => document.querySelector(selector);
const lower = value => value.normalize().toLowerCase();
const tag = /(?<![\p{L}\p{M}\p{N}_@#/.])[@#][\p{L}\p{N}_][\p{L}\p{M}\p{N}_-]*/gu;

// Keep the filter in the fragment with the key. Clicking a tag creates a
// browser history entry, typing into the filter only updates the current one.
const key = () => location.hash.split("&", 1)[0];
export const filterSuffix = value => value.trim() ? "&q=" + encodeURIComponent(value.trim()) : "";

function updateLink(link, terms) {
  const label = link.textContent;
  const other = terms.filter(term => lower(term) !== lower(label));
  const active = other.length !== terms.length;
  if (!active) other.push(label);
  link.href = key() + filterSuffix(other.join(" "));
  link.title = active ? "Remove " + label + " filter" : "Filter by " + label;
  link.classList.toggle("active", active);
}

// Work on sanitized text nodes so tags never break Markdown links or code.
export function linkTags(fragment, query) {
  const terms = query.trim().split(/\s+/).filter(Boolean);
  const labels = [];
  const walker = document.createTreeWalker(fragment, NodeFilter.SHOW_TEXT);
  const parts = [];
  while (walker.nextNode()) {
    if (!walker.currentNode.parentElement?.closest("a, pre, code")) parts.push(walker.currentNode);
  }
  for (const part of parts) {
    let start = 0;
    for (const match of part.data.matchAll(tag)) {
      const link = document.createElement("a");
      link.className = "tag";
      link.textContent = match[0];
      updateLink(link, terms);
      labels.push(match[0]);
      part.before(part.data.slice(start, match.index), link);
      start = match.index + match[0].length;
    }
    if (start) part.data = part.data.slice(start);
  }
  return labels;
}

export function setupSearch({ list, query, rows, render, editor }) {
  let result = 0;
  let lastQuery = "";
  function search(step = 0) {
    const parts = lower(query.value.trimStart()).split(/\s+/);
    const terms = parts.filter(Boolean);
    if (query.value !== lastQuery) {
      lastQuery = query.value;
      const original = query.value.trim().split(/\s+/).filter(Boolean);
      for (const link of list.querySelectorAll("a.tag")) updateLink(link, original);
    }
    const hasTags = terms.some(term => /^[@#]/.test(term));
    const found = [];
    let shown = 0;

    // A result completes the path, or matches again under an existing result.
    // Only keep branches leading to such a node. Never change the user's folds.
    function filter(ul, missing) {
      let any = false;
      for (const li of ul.children) {
        const row = li.firstElementChild;
        const editing = row.contains(editor);
        const source = lower(editing ? editor.value : li.source);
        const tags = hasTags && (editing ? source.match(tag) || [] : li.tags.map(lower));
        // A space (including the one inserted by completion) finishes a tag.
        const matches = term => /^[@#]/.test(term)
          ? tags.some(t => t === term || (term === parts.at(-1) && t.startsWith(term)))
          : source.includes(term);
        const rest = missing.filter(term => !matches(term));
        const hit = !rest.length && (missing.length > 0 || terms.some(matches));
        row.classList.toggle("match", hit);
        row.classList.remove("found");
        if (hit) found.push(row);
        const children = li.lastElementChild;
        const descendant = filter(children, rest);
        li.hidden = !hit && !descendant && !editing;
        if (!li.hidden) shown++;
        children.hidden = !descendant;
        row.querySelector(".count").hidden = true;
        const toggle = row.querySelector(".toggle");
        toggle.disabled = true;
        toggle.ariaExpanded = "true";
        any ||= !li.hidden;
      }
      return any;
    }

    if (terms.length) {
      list.classList.add("filtering");
      $("#fold-all").disabled = true;
      filter(list, terms);
      $("#nodes").textContent = `Showing ${shown} of ${rows.size} ${rows.size === 1 ? "node" : "nodes"}`;
    } else if (list.classList.contains("filtering")) {
      list.classList.remove("filtering");
      for (const li of rows.values()) {
        li.hidden = false;
        li.firstElementChild.classList.remove("match", "found");
      }
      render();
    }

    $("#prev").disabled = $("#next").disabled = found.length < 2;
    if (!found.length) {
      $("#matches").textContent = terms.length ? "No results" : "";
      return;
    }
    result = (result + step + found.length) % found.length;
    $("#matches").textContent = found.length === 1 ? "1 match" : `Match ${result + 1} of ${found.length}`;
    found[result].classList.add("found");
    if (step || document.activeElement === query) found[result].scrollIntoView({ block: "nearest" });
  }

  $("#find").onclick = () => {
    $("#search-bar").hidden = false;
    query.focus();
    query.select();
    search();
  };
  function applyFilter() {
    result = 0;
    search();
  }
  function restoreFilter() {
    const filter = new URLSearchParams(location.hash.slice(1)).get("q");
    query.value = filter ? filter + " " : "";
    $("#search-bar").hidden = !filter;
    applyFilter();
  }
  window.addEventListener("hashchange", event => {
    if (new URL(event.oldURL).hash.split("&", 1)[0] !== key()) location.reload();
    else restoreFilter();
  });
  query.oninput = () => {
    history.replaceState(null, "", key() + filterSuffix(query.value));
    applyFilter();
  };
  query.onkeydown = event => {
    if (event.key === "Enter" && !event.isComposing) search(event.shiftKey ? -1 : 1);
  };
  editor.addEventListener("blur", () => {
    if (query.value.trim()) search();
  });
  $("#next").onclick = () => search(1);
  $("#prev").onclick = () => search(-1);
  function dismiss() {
    const bar = $("#search-bar");
    const restoreFocus = bar.contains(document.activeElement);
    query.value = "";
    query.oninput();
    bar.hidden = true;
    if (restoreFocus) $("#find").focus();
  }
  $("#dismiss").onclick = dismiss;
  setupSuggestions(query, editor, rows);
  return { search, dismiss, restoreFilter };
}

function setupSuggestions(query, editor, rows) {
  const menu = $("#tag-options");
  let field, selected, start, end;

  function close() {
    if (!field) return;
    field.removeAttribute("aria-activedescendant");
    field.ariaExpanded = "false";
    menu.hidden = true;
    field = null;
  }

  function position() {
    if (!field) return;
    const rect = field.getBoundingClientRect();
    const below = rect.bottom + 5;
    const above = rect.top - menu.offsetHeight - 5;
    const bottom = innerHeight - menu.offsetHeight - 8;
    menu.style.top = Math.max(8, below <= bottom ? below : above > 0 ? above : bottom) + "px";
    menu.style.left = Math.max(8, Math.min(rect.left, innerWidth - menu.offsetWidth - 8)) + "px";
  }

  function select(index) {
    if (selected) selected.ariaSelected = "false";
    selected = menu.children[(index + menu.children.length) % menu.children.length];
    selected.ariaSelected = "true";
    field.setAttribute("aria-activedescendant", selected.id);
    selected.scrollIntoView({ block: "nearest" });
  }

  function tagSuggestions(input, caret) {
    const prefix = input.value.slice(0, caret).match(/(?<![\p{L}\p{M}\p{N}_@#/.])[@#][\p{L}\p{M}\p{N}_-]*$/u);
    if (!prefix || (input === editor && codeLineStarts(input.value, caret))) return;
    const start = prefix.index;
    const end = caret + input.value.slice(caret).match(/^[\p{L}\p{M}\p{N}_-]*/u)[0].length;
    const needle = lower(prefix[0]);
    const choices = new Map();
    for (const li of rows.values()) {
      const labels = input === editor && li.firstElementChild.contains(editor)
        ? (editor.value.slice(0, start) + " " + editor.value.slice(end)).match(tag) || [] : li.tags;
      for (const label of labels) {
        const key = lower(label);
        if (key.startsWith(needle) && !choices.has(key)) choices.set(key, label);
      }
    }
    if (!choices.size || (choices.size === 1 && choices.has(needle))) return;
    return { start, end, choices: [...choices.values()].sort((a, b) => a.localeCompare(b)) };
  }

  function suggest(event) {
    close();
    const input = event.target;
    const caret = input.selectionStart;
    if (event.isComposing || caret !== input.selectionEnd) return;
    const emoji = input === editor && emojiSuggestions(input);
    const suggestions = emoji || tagSuggestions(input, caret);
    if (!suggestions) return;
    ({ start, end } = suggestions);
    field = input;
    menu.ariaLabel = emoji ? "Emoji suggestions" : "Tags in this outline";
    menu.replaceChildren();
    for (const label of suggestions.choices) {
      const option = document.createElement("div");
      option.role = "option";
      option.id = "tag-" + menu.children.length;
      option.dataset.value = label;
      option.textContent = emoji ? shortcode(label) + " " + label : label;
      menu.append(option);
    }
    menu.hidden = false;
    field.ariaExpanded = "true";
    position();
    select(0);
  }

  function accept(option) {
    const input = field;
    close();
    const space = end === input.value.length ? " " : "";
    input.setRangeText(option.dataset.value + space, start, end, "end");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }

  menu.onmousedown = e => e.preventDefault();
  menu.onclick = e => {
    if (field && e.target.role === "option") accept(e.target);
  };
  window.addEventListener("scroll", position);
  window.addEventListener("resize", position);
  for (const input of [query, editor]) {
    input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-controls", menu.id);
    input.ariaExpanded = "false";
    input.addEventListener("input", suggest);
    input.addEventListener("blur", close);
    input.addEventListener("click", close);
    input.addEventListener("keydown", event => {
      if (!field || event.isComposing) return;
      const { key } = event;
      if (key === "Escape") close();
      else if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return close();
      else if (key === "ArrowUp" || key === "ArrowDown") {
        select(Array.from(menu.children).indexOf(selected) + (key === "ArrowUp" ? -1 : 1));
      } else if (key === "Enter" || key === "Tab") accept(selected);
      else if (["Home", "End", "ArrowLeft", "ArrowRight"].includes(key)) return close();
      else return;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, true);
  }
}
