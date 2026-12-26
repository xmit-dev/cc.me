import initialize from "./loro-1.21.3/index.js";
import { Editor } from "./editor.js";
import { newEditKey, openKeys, parseLink } from "./keys.js";
import { plain } from "./markdown.js";
import { Outline } from "./model.js";
import { OutlineSync } from "./sync.js";
import { formatItems } from "./text.js";

const $ = id => document.getElementById(id);
const RECENT = "cc.me outlines";
const HIDE_DONE = "cc.me outlines hide done";
const STATUS = {
  loading: "Opening…",
  saving: "Saving…",
  offline: "Offline",
  denied: "Not saved: this link cannot edit",
  full: "Not saved: this outline is full",
};
let current = null;
let opening = 0;
let creating = false;

function remembered(name, fallback) {
  try { return JSON.parse(localStorage.getItem(name)) ?? fallback; } catch { return fallback; }
}

function remember(name, value) {
  try { localStorage.setItem(name, JSON.stringify(value)); } catch { /* Outlines also work without browser storage. */ }
}

// The outlines this browser opened. Losing every link means losing the outline.

const recent = () => remembered(RECENT, []).filter(entry => parseLink(entry?.link ?? ""));

function rememberOutline({ keys, outline }) {
  const others = recent();
  const known = others.findIndex(entry => entry.id === keys.id);
  const [previous] = known < 0 ? [] : others.splice(known, 1);
  // Opening the read-only link later keeps the edit link listed.
  const link = keys.editKey ? `edit=${keys.editKey}` : previous?.link ?? `read=${keys.readKey}`;
  remember(RECENT, [{ id: keys.id, link, title: titleOf(outline), opened: Date.now() }, ...others].slice(0, 100));
}

function showRecent() {
  const entries = recent();
  $("recent").hidden = !entries.length;
  $("recent-list").replaceChildren(...entries.map(entry => {
    const row = document.createElement("li");
    const link = document.createElement("a");
    link.href = `/outlines#${entry.link}`;
    const title = document.createElement("span");
    title.textContent = entry.title || "Untitled outline";
    const detail = document.createElement("small");
    detail.textContent = [
      entry.link.startsWith("read") && "Read-only",
      new Date(entry.opened).toLocaleDateString(undefined, { dateStyle: "medium" }),
    ].filter(Boolean).join(" · ");
    link.append(title, detail);
    const forget = document.createElement("button");
    forget.type = "button";
    forget.className = "icon-button";
    forget.title = "Remove from this list";
    forget.ariaLabel = `Remove ${title.textContent} from this list`;
    forget.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#i-close"/></svg>';
    forget.onclick = () => {
      if (forget.dataset.sure === undefined) {
        forget.dataset.sure = "";
        forget.textContent = "Forget link";
        forget.onblur = showRecent;
        return;
      }
      remember(RECENT, recent().filter(other => other.id !== entry.id));
      showRecent();
    };
    row.append(link, forget);
    return row;
  }));
}

const titleOf = outline => outline.root.text.trim();

function address(link, item) {
  const url = new URL("/outlines", location.origin);
  url.hash = item ? `${link}&item=${item}` : link;
  return url;
}

function toast(text) {
  $("toast").textContent = text;
  $("toast").showPopover();
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => $("toast").hidePopover(), 2200);
}

async function copy(text, notice) {
  try { await navigator.clipboard.writeText(text); toast(notice); return true; }
  catch { toast("Your browser blocked copying"); return false; }
}

function close() {
  if (!current) return;
  current.sync.close();
  current.editor.close();
  current = null;
  $("share-dialog").close();
  $("help-dialog").close();
  $("search").value = "";
}

function fail(text) {
  $("loading").hidden = true;
  $("entry").hidden = false;
  $("entry-error").hidden = false;
  $("entry-error").textContent = text;
  showRecent();
}

async function open() {
  const link = parseLink(location.hash);
  // Zooming only changes the item in the address.
  if (current && link && (link.key === current.keys.editKey || link.key === current.keys.readKey && !current.keys.editKey)) {
    current.editor.zoomTo(link.item && current.outline.get(link.item) ? link.item : null);
    return;
  }
  const generation = ++opening;
  close();
  $("tools").hidden = $("outline").hidden = $("entry-error").hidden = true;
  $("entry").hidden = Boolean(link);
  $("loading").hidden = !link;
  document.title = "Outlines · cc.me";
  if (!link) {
    creating = false;
    showRecent();
    if (location.hash.length > 1) fail("This link is incomplete. Copy the whole address, including the part after #.");
    return;
  }
  let keys;
  try {
    [keys] = await Promise.all([openKeys(link), initialize()]);
  } catch (error) {
    console.error(error);
    if (generation === opening) fail("Could not open this outline. Outlines need a current browser and a secure connection.");
    return;
  }
  if (generation !== opening) return;
  const outline = new Outline();
  const writable = Boolean(keys.token);
  const foldKey = `cc.me outline folded ${keys.id}`;
  const collapsed = new Set(remembered(foldKey, []));
  const fresh = creating;
  creating = false;
  document.body.classList.toggle("reading", !writable);
  const editor = new Editor(outline, {
    writable, collapsed, list: $("items"), head: $("head"), touchbar: $("touchbar"),
    events: {
      collapsed: () => remember(foldKey, [...collapsed].filter(id => outline.get(id))),
      zoom: (item, replace) => {
        const target = address(location.hash.slice(1).split("&")[0], item);
        if (target.href !== location.href) history[replace ? "replaceState" : "pushState"](null, "", target);
      },
      drawn: draw,
    },
  });
  const sync = new OutlineSync(keys, outline.doc, {
    status: showStatus,
    loaded: exists => {
      if (!editor.live) {
        editor.live = true;
        $("loading").hidden = true;
        $("outline").hidden = $("tools").hidden = false;
        if (writable && !exists && !outline.items.size) {
          // The first change also registers who can edit.
          outline.edit(() => outline.create(null, 0));
          outline.history.clear();
        }
        if (link.item && outline.get(link.item)) editor.zoomTo(link.item);
        editor.setHideDone(remembered(HIDE_DONE, false));
        if (fresh) editor.focus(null);
      }
      draw();
    },
  });
  outline.onedit = () => sync.changed();
  current = { keys, outline, editor, sync };
  $("hide-done").checked = remembered(HIDE_DONE, false);
  showStatus(sync.status);
}

function showStatus(status) {
  if (!current) return;
  const live = status === "saved";
  $("status").dataset.state = status;
  $("status-text").textContent = STATUS[status] ?? (current.keys.token ? "Saved" : "Read-only");
  $("status").title = status === "offline" && current.keys.token ? "Your changes are kept in this browser until you reconnect."
    : live && !current.keys.token ? "Changes appear here live." : "";
}

function draw() {
  if (!current?.editor.live) return;
  const { outline, editor, keys } = current;
  const base = editor.base;
  $("undo").disabled = !outline.history.canUndo();
  $("redo").disabled = !outline.history.canRedo();
  $("add").hidden = !keys.token || Boolean(editor.query);
  const empty = !editor.visible().length;
  $("nothing").hidden = !empty || !(editor.query || !keys.token || editor.hideDone && base.children.length);
  $("nothing").textContent = editor.query ? "No items match."
    : base.children.length ? "Every item here is completed and hidden." : "Nothing here yet. Changes will appear as they are made.";
  const path = [];
  for (let at = base.parent; at; at = at.parent) path.unshift(at);
  $("crumbs").hidden = !path.length;
  $("crumbs").replaceChildren(...path.map(item => {
    const link = document.createElement("a");
    link.href = address(location.hash.slice(1).split("&")[0], item.id);
    link.textContent = (item.id === null ? item.text.trim() : plain(item.text)) || (item.id === null ? "Untitled outline" : "Empty item");
    link.onclick = event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey) return;
      event.preventDefault();
      editor.zoomTo(item.id);
    };
    return link;
  }));
  const title = titleOf(outline);
  document.title = `${(base.id !== null && plain(base.text)) || title || "Untitled outline"} · cc.me`;
  if (current.remembered !== title) { current.remembered = title; rememberOutline(current); }
}

function markdown() {
  const { base } = current.editor;
  const title = base.text.trim();
  const heading = title && (base.id === null ? `# ${title}` : title);
  return (heading ? `${heading}\n\n` : "") + formatItems(base.children);
}

$("create").onclick = () => {
  creating = true;
  location.hash = `edit=${newEditKey()}`;
};
$("undo").onclick = () => current.editor.run("undo");
$("redo").onclick = () => current.editor.run("redo");
for (const id of ["undo", "redo"]) $(id).onmousedown = event => event.preventDefault();
$("add").onclick = () => current.editor.add();
$("search").oninput = () => current.editor.setQuery($("search").value);
$("search").onkeydown = event => {
  if (event.key !== "Escape") return;
  event.preventDefault();
  $("search").value = "";
  current.editor.setQuery("");
  $("search").blur();
};
$("share").onclick = () => {
  const { keys } = current;
  $("read-link").value = address(`read=${keys.readKey}`).href;
  $("edit-card").hidden = !keys.editKey;
  $("edit-link").value = keys.editKey ? address(`edit=${keys.editKey}`).href : "";
  $("share-dialog").showModal();
};
for (const button of document.querySelectorAll("[data-copy]")) button.onclick = async () => {
  const input = $(button.dataset.copy);
  input.select();
  try { await navigator.clipboard.writeText(input.value); } catch { return; }
  button.textContent = "Copied";
  $("share-status").textContent = "Link copied";
  setTimeout(() => { button.textContent = "Copy"; $("share-status").textContent = ""; }, 1800);
};
for (const button of document.querySelectorAll("[data-close]")) button.onclick = () => button.closest("dialog").close();
for (const dialog of document.querySelectorAll("dialog")) dialog.onclick = event => { if (event.target === dialog) dialog.close(); };
for (const key of document.querySelectorAll("[data-mod]")) key.textContent = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl";

$("menu").onclick = event => { if (event.target.closest("button")) $("menu").hidePopover(); };
$("copy-markdown").onclick = () => copy(markdown(), "Copied as Markdown");
$("download-markdown").onclick = () => {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([markdown()], { type: "text/markdown" }));
  link.download = `${(plain(current.editor.base.text) || "outline").replace(/[\\/:*?"<>|\n]+/g, " ").slice(0, 80)}.md`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
};
$("expand-all").onclick = () => current.editor.foldAll(false);
$("collapse-all").onclick = () => current.editor.foldAll(true);
$("hide-done").onchange = () => { remember(HIDE_DONE, $("hide-done").checked); current.editor.setHideDone($("hide-done").checked); };
$("show-help").onclick = () => $("help-dialog").showModal();

document.addEventListener("keydown", event => {
  if (!current || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.target.closest("input, textarea, dialog, [contenteditable]")) return;
  if (event.key === "/") { event.preventDefault(); $("search").focus(); $("search").select(); }
  if (event.key === "?") { event.preventDefault(); $("help-dialog").showModal(); }
});
addEventListener("hashchange", open);
addEventListener("beforeunload", event => { if (current?.sync.unsafe) event.preventDefault(); });

// Keep the touch toolbar above on-screen keyboards that overlay the page.
function dock() {
  const { height, offsetTop } = visualViewport;
  $("touchbar").style.bottom = `${Math.max(0, innerHeight - height - offsetTop)}px`;
}
visualViewport?.addEventListener("resize", dock);
visualViewport?.addEventListener("scroll", dock);

if (new URLSearchParams(location.search).has("new") && !location.hash) {
  creating = true;
  history.replaceState(null, "", address(`edit=${newEditKey()}`));
}
open();
