const quick = new Map([
  ["👍", "Thumbs up"], ["❤️", "Heart"], ["😂", "Laugh"], ["🎉", "Celebrate"],
  ["👏", "Applause"], ["🙌", "Raised hands"], ["👀", "Eyes"], ["🔥", "Fire"],
]);
const validEmoji = /^\p{RGI_Emoji}$/v;
let openPicker;

export function emojiValue(value) {
  if (typeof value !== "string" || !value || value.length > 32) return "";
  if (validEmoji.test(value)) return value;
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
  const choices = document.createElement("div");
  choices.className = "quick-reactions";
  function choose(emoji) {
    picker.hidePopover();
    if (!trigger.isConnected) return;
    trigger.focus({ preventScroll: true });
    pick(emoji);
  }
  for (const [emoji, name] of quick) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = emoji;
    button.title = name;
    button.setAttribute("aria-label", name);
    button.onclick = () => choose(emoji);
    choices.append(button);
  }
  const custom = document.createElement("div");
  custom.className = "custom-reaction";
  const input = document.createElement("input");
  input.placeholder = "Other emoji…";
  input.setAttribute("aria-label", "Other emoji");
  input.autocomplete = "off";
  input.maxLength = 32;
  const add = document.createElement("button");
  add.className = "button";
  add.textContent = "Use";
  add.disabled = true;
  input.oninput = () => { add.disabled = !emojiValue(input.value.trim()); };
  picker.onsubmit = event => {
    event.preventDefault();
    const emoji = emojiValue(input.value.trim());
    if (emoji) choose(emoji);
  };
  custom.append(input, add);
  picker.append(choices, custom);
  (trigger.closest(":fullscreen, dialog[open]") || document.body).append(picker);
  const align = () => {
    if (!trigger.isConnected || !trigger.getClientRects().length) { picker.hidePopover(); return; }
    const anchor = trigger.getBoundingClientRect();
    const { width, height } = picker.getBoundingClientRect();
    const video = trigger.parentElement.classList.contains("video-tile");
    picker.style.left = Math.max(4, Math.min(anchor.right - width, innerWidth - width - 4)) + "px";
    picker.style.top = ((video && anchor.top >= height + 4) || anchor.bottom + height + 4 > innerHeight
      ? Math.max(4, anchor.top - height - 4) : anchor.bottom + 4) + "px";
  };
  picker.addEventListener("toggle", event => {
    if (event.newState !== "closed") return;
    window.removeEventListener("resize", align);
    document.removeEventListener("scroll", align, true);
    picker.remove();
    if (openPicker === picker) openPicker = null;
  });
  picker.showPopover();
  openPicker = picker;
  align();
  window.addEventListener("resize", align);
  document.addEventListener("scroll", align, true);
  choices.firstElementChild.focus({ preventScroll: true });
}
