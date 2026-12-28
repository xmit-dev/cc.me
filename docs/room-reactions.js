import { groups } from "./emoji.js";
import { shortcode } from "./shortcodes.js";

const quick = new Map([
  ["👍", "Thumbs up"], ["❤️", "Heart"], ["😂", "Laugh"], ["🎉", "Celebrate"],
  ["👏", "Applause"], ["🙌", "Raised hands"], ["👀", "Eyes"], ["🔥", "Fire"],
]);
const validEmoji = /^\p{RGI_Emoji}$/v;
const entries = Object.values(groups).flat();
const names = new Map(entries.map(([glyph, name]) => [glyph, name]));
const storageKey = "cc.me recent reactions";
let recent = [], openPicker;

function recentReactions() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey));
    if (Array.isArray(saved)) recent = [...new Set(saved.map(emojiValue).filter(Boolean))].slice(0, 16);
  } catch {}
  return recent;
}

export function rememberReaction(emoji) {
  recent = [emoji, ...recentReactions().filter(item => item !== emoji)].slice(0, 16);
  try { localStorage.setItem(storageKey, JSON.stringify(recent)); } catch {}
}

function normalize(text) {
  return text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replaceAll("_", " ").replaceAll(":", "").trim();
}

const searchIndex = entries.map(([glyph, name, keywords = ""]) => {
  const aliases = keywords.split(/[ ,]/).map(normalize);
  const title = normalize(name);
  return { glyph, title, aliases, text: [title, ...aliases, normalize(quick.get(glyph) || "")].join(" ") };
});

function search(query) {
  const glyph = emojiValue(query) || shortcode(query);
  if (glyph) return [glyph];
  const text = normalize(query);
  if (!text) return [];
  const words = text.split(/\s+/);
  const exact = [], matches = [];
  for (const entry of searchIndex) {
    if (entry.title === text || entry.aliases.includes(text)) exact.push(entry.glyph);
    else if (words.every(word => entry.text.includes(word))) matches.push(entry.glyph);
  }
  return exact.concat(matches);
}

export function emojiValue(value) {
  if (typeof value !== "string" || !value || value.length > 32) return "";
  if (names.has(value) || validEmoji.test(value)) return value;
  const presented = value + "\uFE0F";
  return validEmoji.test(presented) ? presented : "";
}

export function reactionButton(label, pick) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "icon-button add-reaction";
  button.title = label;
  button.setAttribute("aria-label", label);
  button.setAttribute("aria-haspopup", "dialog");
  button.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#i-react"/></svg>';
  button.onclick = () => showPicker(button, pick);
  return button;
}

export function closeReactions() {
  openPicker?.hidePopover();
}

function showPicker(trigger, pick) {
  closeReactions();
  const picker = document.createElement("form");
  picker.className = "reaction-picker";
  picker.popover = "auto";
  picker.setAttribute("role", "dialog");
  picker.setAttribute("aria-label", "Choose a reaction");
  const input = document.createElement("input");
  input.type = "search";
  input.placeholder = "Search emoji or :shortcode:";
  input.setAttribute("aria-label", "Search emoji");
  input.autocomplete = "off";
  input.spellcheck = false;
  const shortcuts = document.createElement("section");
  const heading = document.createElement("h3");
  const quickGrid = document.createElement("div");
  quickGrid.className = "emoji-grid";
  const recent = recentReactions();
  heading.textContent = recent.length ? "Recent" : "Quick picks";
  shortcuts.append(heading, quickGrid);
  const category = document.createElement("select");
  category.setAttribute("aria-label", "Emoji category");
  category.add(new Option("All emoji", ""));
  for (const name of Object.keys(groups)) category.add(new Option(name));
  const results = document.createElement("div");
  results.className = "emoji-results";
  const grid = document.createElement("div");
  grid.className = "emoji-grid";
  const more = document.createElement("button");
  more.type = "button"; more.className = "emoji-more"; more.textContent = "Show more";
  const empty = document.createElement("p");
  empty.textContent = "No matching emoji";
  empty.setAttribute("role", "status");
  results.append(grid, more, empty);
  picker.append(input, shortcuts, category, results);
  function choose(emoji) {
    picker.hidePopover();
    if (!trigger.isConnected) return;
    trigger.focus({ preventScroll: true });
    pick(emoji);
  }
  function button(emoji) {
    const el = document.createElement("button");
    el.type = "button"; el.textContent = emoji;
    el.title = names.get(emoji) || emoji;
    el.setAttribute("aria-label", el.title);
    el.onclick = () => choose(emoji);
    return el;
  }
  for (const emoji of (recent.length ? recent : quick.keys())) quickGrid.append(button(emoji));
  let matches, count;
  function appendPage() {
    const fragment = document.createDocumentFragment();
    for (const emoji of matches.slice(count, count + 96)) fragment.append(button(emoji));
    count += fragment.childElementCount;
    grid.append(fragment);
    more.hidden = count >= matches.length;
  }
  function filter() {
    const query = input.value.trim();
    category.hidden = shortcuts.hidden = Boolean(query);
    matches = query ? search(query) : (groups[category.value] || entries).map(entry => entry[0]);
    grid.replaceChildren(); count = 0; results.scrollTop = 0;
    appendPage(); empty.hidden = matches.length > 0;
  }
  input.oninput = category.onchange = filter;
  more.onclick = appendPage;
  results.onscroll = () => {
    if (!more.hidden && results.scrollTop + results.clientHeight >= results.scrollHeight - 48) appendPage();
  };
  picker.onsubmit = event => {
    event.preventDefault();
    if (input.value.trim() && matches[0]) choose(matches[0]);
  };
  input.onkeydown = event => {
    if (event.key === "ArrowDown" && grid.firstElementChild) {
      event.preventDefault(); grid.firstElementChild.focus();
    }
  };
  filter();
  (trigger.closest(":fullscreen, dialog[open]") || document.body).append(picker);
  const viewport = window.visualViewport;
  const align = () => {
    if (!trigger.isConnected || !trigger.getClientRects().length) { picker.hidePopover(); return; }
    const anchor = trigger.getBoundingClientRect();
    const left = viewport?.offsetLeft || 0, top = viewport?.offsetTop || 0;
    const right = left + (viewport?.width || innerWidth), bottom = top + (viewport?.height || innerHeight);
    picker.style.maxHeight = Math.max(1, bottom - top - 8) + "px";
    const { width, height } = picker.getBoundingClientRect();
    const video = trigger.parentElement.classList.contains("video-tile");
    picker.style.left = Math.max(left + 4, Math.min(anchor.right - width, right - width - 4)) + "px";
    const above = (video && anchor.top - top >= height + 4) || anchor.bottom + height + 4 > bottom;
    picker.style.top = Math.max(top + 4, Math.min(above ? anchor.top - height - 4 : anchor.bottom + 4, bottom - height - 4)) + "px";
  };
  picker.addEventListener("toggle", event => {
    if (event.newState !== "closed") return;
    window.removeEventListener("resize", align);
    document.removeEventListener("scroll", align, true);
    viewport?.removeEventListener("resize", align);
    viewport?.removeEventListener("scroll", align);
    observer.disconnect();
    picker.remove();
    if (openPicker === picker) openPicker = null;
  });
  const observer = new ResizeObserver(align);
  observer.observe(picker);
  picker.showPopover();
  openPicker = picker;
  align();
  viewport?.addEventListener("resize", align);
  viewport?.addEventListener("scroll", align);
  window.addEventListener("resize", align);
  document.addEventListener("scroll", align, true);
  if (matchMedia("(pointer: fine)").matches) input.focus({ preventScroll: true });
}
