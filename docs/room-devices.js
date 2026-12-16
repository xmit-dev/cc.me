const kinds = { audioinput: "Microphone", audiooutput: "Speaker", videoinput: "Camera" };
const $ = id => document.getElementById(id);

function align(menu, trigger) {
  if (!menu.matches(":popover-open")) return;
  const box = trigger.getBoundingClientRect(), gap = 5;
  const below = innerHeight - box.bottom - 2 * gap, above = box.top - 2 * gap;
  const upwards = menu.scrollHeight > below && above > below;
  menu.style.maxHeight = Math.max(64, upwards ? above : below) + "px";
  menu.style.left = Math.max(gap, Math.min(innerWidth - menu.offsetWidth - gap, box.right - menu.offsetWidth)) + "px";
  menu.style.top = (upwards ? box.top - menu.offsetHeight - gap : box.bottom + gap) + "px";
}

export class CallDevices {
  selected = { audioinput: "", audiooutput: "", videoinput: "" };
  available = [];
  revision = 0;

  constructor(media) {
    this.media = media;
    for (const kind of Object.keys(kinds)) {
      try { this.selected[kind] = localStorage.getItem("cc.me device " + kind) || ""; } catch {}
    }
    if (!HTMLMediaElement.prototype.setSinkId) this.selected.audiooutput = "";
  }

  remember(kind, id) {
    this.selected[kind] = id;
    try { localStorage.setItem("cc.me device " + kind, id); } catch {}
  }

  start() {
    this.controller = new AbortController();
    const { signal } = this.controller;
    const devices = navigator.mediaDevices;
    for (const kind of Object.keys(kinds)) {
      const menu = $(kind + "-menu");
      menu.querySelector("fieldset").disabled = false;
      menu.addEventListener("toggle", () => {
        if (!menu.matches(":popover-open")) return;
        this.render(kind);
        this.refresh();
      }, { signal });
      menu.addEventListener("change", event => {
        if (event.target.name === kind) this.choose(kind, event.target.value);
      }, { signal });
      const permission = menu.querySelector(".device-permission");
      permission.disabled = false;
      permission.addEventListener("click", async () => {
        permission.disabled = true;
        try {
          if (kind === "audiooutput") {
            const device = await devices.selectAudioOutput();
            if (!signal.aborted) {
              await this.choose(kind, device.deviceId);
              await this.refresh();
            }
          } else {
            const stream = await devices.getUserMedia(kind === "videoinput" ? { video: true } : { audio: true });
            try { if (!signal.aborted) await this.refresh(); }
            finally { stream.getTracks().forEach(track => track.stop()); }
          }
        } catch (error) {
          if (!signal.aborted && error.name !== "AbortError") {
            $("media-error").textContent = "Device access was unavailable. Check your browser permissions.";
          }
        } finally {
          if (!signal.aborted) permission.disabled = false;
        }
      }, { signal });
    }
    for (const trigger of $("call-controls").querySelectorAll("[popovertarget]")) {
      const menu = trigger.popoverTargetElement;
      const position = () => align(menu, trigger);
      menu.addEventListener("toggle", position, { signal });
      window.addEventListener("resize", position, { signal });
      document.addEventListener("scroll", position, { capture: true, signal });
    }
    devices?.addEventListener("devicechange", () => this.refresh(), { signal });
    this.refresh();
  }

  stop() {
    this.controller?.abort();
    this.revision++;
    $("screen-menu").hidePopover();
    for (const kind of Object.keys(kinds)) $(kind + "-menu").hidePopover();
  }

  async refresh() {
    const revision = ++this.revision;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      if (revision !== this.revision || this.controller?.signal.aborted) return;
      this.available = devices;
      for (const kind of Object.keys(kinds)) this.render(kind);
    } catch { /* System defaults remain usable when the browser withholds the list. */ }
  }

  async choose(kind, id) {
    const menu = $(kind + "-menu"), fields = menu.querySelector("fieldset");
    if (fields.disabled || (kind !== "audiooutput" && this.selected[kind] === id)) return;
    const { signal } = this.controller;
    fields.disabled = true;
    try {
      await this.media.switchDevice(kind, id);
    } catch {
      if (!signal.aborted) $("media-error").textContent = "Could not switch " + kinds[kind].toLowerCase() + ". Choose another device or check its permissions.";
    } finally {
      if (!signal.aborted) { fields.disabled = false; this.render(kind); }
    }
  }

  render(kind) {
    const menu = $(kind + "-menu");
    if (!menu.matches(":popover-open")) return;
    const output = kind === "audiooutput";
    const supported = !output || Boolean(HTMLMediaElement.prototype.setSinkId);
    const list = menu.querySelector(".device-list"), permission = menu.querySelector(".device-permission");
    const devices = this.available.filter(device => device.kind === kind && device.deviceId && device.deviceId !== "default");
    const options = [["", "System default"]];
    for (const [i, device] of devices.entries()) options.push([device.deviceId, device.label || kinds[kind] + " " + (i + 1)]);
    const current = this.selected[kind];
    if (current && !options.some(([id]) => id === current)) options.push([current, "Previously selected " + kinds[kind].toLowerCase()]);
    const signature = JSON.stringify(options);
    if (list.dataset.options !== signature) {
      const focused = list.contains(document.activeElement);
      list.dataset.options = signature;
      list.replaceChildren(...options.map(([id, title]) => {
        const label = document.createElement("label"), radio = document.createElement("input");
        radio.type = "radio"; radio.name = kind; radio.value = id;
        label.append(radio, title);
        return label;
      }));
      if (focused) Array.from(list.querySelectorAll("input")).find(input => input.value === current)?.focus();
    }
    for (const input of list.querySelectorAll("input")) input.checked = input.value === current;
    list.hidden = !supported;
    permission.hidden = output ? !supported || !navigator.mediaDevices?.selectAudioOutput
      : !navigator.mediaDevices?.getUserMedia || devices.some(device => device.label);
    if (output) menu.querySelector(".system-output").hidden = supported && (devices.length > 0 || !permission.hidden);
    align(menu, $(kind + "-picker"));
  }
}
