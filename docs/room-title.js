import { decrypt, encrypt } from "./rtc.js";

const $ = id => document.getElementById(id);

export class RoomTitle {
  constructor(key, fallback, showHash, save) {
    Object.assign(this, { key, fallback, showHash, save });
    this.data = null;
    this.text = "";
    this.closed = false;
    this.render();
    this.setEditable(false);
    $("edit-title").onclick = () => {
      this.previous = this.data;
      $("title-input").value = this.text;
      $("title-input").placeholder = this.fallback;
      $("title-error").textContent = "";
      $("title-dialog").showModal();
      $("title-input").select();
    };
    $("cancel-title").onclick = () => $("title-dialog").close();
    $("title-form").onsubmit = event => { event.preventDefault(); this.submit(); };
  }

  render() {
    const label = this.text || this.fallback;
    $("room-title").textContent = $("room-title").title = $("lobby-title").textContent = label;
    $("channel-hash").hidden = Boolean(this.text) || !this.showHash;
    document.title = this.text ? this.text + " · cc.me" : "Rooms · cc.me";
  }

  async receive(data) {
    if (this.closed || this.data === data) return;
    this.data = data;
    let title = "";
    if (data) {
      try {
        const [tag, text] = await decrypt(this.key, data);
        if (tag === "title" && typeof text === "string" && text.length <= 120) title = text.trim();
      } catch { /* Use the original room label for unreadable metadata. */ }
    }
    if (this.closed || this.data !== data) return;
    this.text = title;
    this.render();
  }

  setEditable(editable) {
    this.editable = editable;
    $("edit-title").hidden = !editable;
    if (!editable) $("title-dialog").close();
  }

  async submit() {
    if (this.closed || !this.editable || this.saving) return;
    const text = $("title-input").value.trim();
    const previous = this.previous;
    this.saving = true;
    $("save-title").disabled = true;
    try {
      if (previous !== this.data) throw new Error("The room name changed. Reopen the editor to edit the current name.");
      if (text !== this.text) {
        const data = await encrypt(this.key, ["title", text], 2048);
        if (this.closed || !this.editable) return;
        await this.save(previous, data);
        if (this.data === previous) await this.receive(data);
      }
      if (!this.closed) $("title-dialog").close();
    } catch (error) {
      if (!this.closed) $("title-error").textContent = error.message;
    } finally {
      this.saving = false;
      if (!this.closed) $("save-title").disabled = false;
    }
  }

  close() {
    this.closed = true;
    this.setEditable(false);
    $("save-title").disabled = false;
    document.title = "Rooms · cc.me";
  }
}
