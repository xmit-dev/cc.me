import { base64url, decrypt, encrypt } from "./rtc.js";
const $ = id => document.getElementById(id);

// Index the identities actually sharing each displayed nickname.
export function nicknameCodes(people) {
  const names = new Map();
  for (const [name, id] of people) {
    if (!id) continue;
    if (!names.has(name)) names.set(name, new Map());
    names.get(name).set(id, "");
  }
  for (const members of names.values()) {
    if (members.size < 2) continue;
    const ids = [...members.keys()];
    for (const id of ids) {
      let length = 8;
      while (length < id.length && ids.some(other => other !== id && other.startsWith(id.slice(0, length)))) length++;
      members.set(id, "#" + id.slice(0, length));
    }
  }
  return names;
}

function bytes(s) { return Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0)); }
function options(value) {
  value.challenge = bytes(value.challenge);
  if (value.user) value.user.id = bytes(value.user.id);
  for (const entry of [...value.allowCredentials || [], ...value.excludeCredentials || []]) entry.id = bytes(entry.id);
  return value;
}
function credentialJSON(credential) {
  if (credential.toJSON) return credential.toJSON();
  const response = {};
  for (const key of ["clientDataJSON","attestationObject","authenticatorData","signature","userHandle"]) {
    if (credential.response[key]) response[key] = base64url(new Uint8Array(credential.response[key]));
  }
  return { id: credential.id, rawId: base64url(new Uint8Array(credential.rawId)), type: credential.type, response, extensions: credential.getClientExtensionResults() };
}

export class RoomAccess {
  constructor(id, key, setup, title, allow, revoke, changed) {
    Object.assign(this, { id, key, setup, title, allow, revoke, changed });
    this.controller = new AbortController();
    $("lobby-title").textContent = title;
    $("lobby-name").value = $("chat-nickname").value;
    $("lobby-error").textContent = $("access-status").textContent = "";
    $("lobby-status").textContent = "Checking room access…";
    for (const id of ["join-lobby","create-passkey","login-passkey","lobby-conduct","lobby-name-label"]) $(id).hidden = true;
    $("lobby").hidden = false;
    $("accept-code").onchange = () => this.joinEnabled();
    $("lobby-name").oninput = () => this.joinEnabled();
    $("join-lobby").onclick = () => this.run(() => this.requestAdmission(), false);
    $("member-login").onclick = $("login-passkey").onclick = () => this.passkey(false);
    $("create-passkey").onclick = $("enroll-passkey").onclick = () => this.passkey(true);
    const sound = $("lobby-sound");
    sound.checked = true;
    try { sound.checked = localStorage.getItem("cc.me lobby sound") !== "off"; } catch {}
    sound.onchange = () => {
      try { localStorage.setItem("cc.me lobby sound", sound.checked ? "on" : "off"); } catch {}
      if (sound.checked) this.enableSound();
    };
    const unlock = event => {
      if (!event.isTrusted || !sound.checked || this.audio?.state === "running") return;
      if (this.state?.admin || event.target.closest?.("#create-passkey,#login-passkey,#enroll-passkey,#member-login")) this.enableSound();
    };
    for (const type of ["pointerup", "keydown"]) document.addEventListener(type, unlock, { capture: true, signal: this.controller.signal });
    $("manage-room").onclick = () => { $("lobby-alert").hidePopover(); $("access-dialog").showModal(); };
    $("close-access").onclick = () => $("access-dialog").close();
    $("conduct-form").onsubmit = event => {
      event.preventDefault();
      const text = $("conduct-edit").value.trim();
      if (text === this.editVersion) { $("access-status").textContent = "Code of conduct saved."; return; }
      this.run(async () => {
        const data = text ? await encrypt(key, ["conduct", text], 32_000) : null;
        await this.post("set_code", {data,revision:this.editRevision});
        this.editVersion = undefined;
        $("access-status").textContent = "Code of conduct saved.";
      });
    };
    this.sync();
  }

  async post(op, fields = {}) {
    let res;
    try {
      res = await fetch(`/rooms/access/${this.id}`, {
        method: "POST", credentials: "same-origin", headers: {"Content-Type":"application/json","Accept":"application/json"},
        body: JSON.stringify({op,...fields}), signal: this.controller.signal,
      });
    } catch (error) {
      if (this.closed) throw error;
      throw Object.assign(new Error("Could not reach the room. Check your connection and try again."), { retryable: true });
    }
    const data = await res.json().catch(() => null);
    if (res.ok && data && typeof data === "object" && !Array.isArray(data) &&
        (op !== "state" && op !== "request" || typeof data.exists === "boolean")) return data;
    const message = typeof data?.error === "string" ? data.error : "Could not confirm room access. Please try again.";
    throw Object.assign(new Error(message), { retryable: res.ok || res.status >= 500 || [401, 409].includes(res.status) });
  }

  async requestAdmission() {
    const fields = { label: await this.label(), accepted: $("accept-code").checked ? this.state.revision : null };
    let state;
    try {
      state = await this.post("request", fields);
    } catch (error) {
      if (!error.retryable || this.closed) throw error;
      // The write can succeed even when the response is lost. Reconcile first,
      // then retry once using the original consent and browser session.
      state = await this.post("state");
      if (!state.admitted && (state.role !== "waiting" || state.stale)) {
        if (state.code && state.revision !== fields.accepted) throw new Error("The code of conduct changed. Review it and request to join again.");
        state = await this.post("request", fields);
      }
    }
    await this.applyState(state);
  }
  label() {
    const name = (this.state?.admitted ? $("chat-nickname") : $("lobby-name")).value.trim() || "Guest";
    return encrypt(this.key, ["nickname", name.slice(0,80)], 1024);
  }
  async read(data, kind) {
    if (!data) return "";
    const [tag, text] = await decrypt(this.key, data);
    if (tag !== kind || typeof text !== "string") throw new Error("Could not read the encrypted room policy.");
    return text;
  }
  async sync() {
    if (this.closed || this.acting || this.poll) return;
    this.poll = this.refresh();
    try {
      await this.poll;
      if (!this.closed && this.pollError && this.pollError.textContent === this.pollMessage) this.pollError.textContent = "";
      this.pollError = null;
    } catch (err) {
      if (!this.closed) {
        this.pollError = this.error(err);
        this.pollMessage = this.pollError.textContent;
      }
    }
    finally { this.poll = null; if (!this.acting) this.schedule(); }
  }
  schedule() {
    clearTimeout(this.timer);
    if (!this.closed) this.timer = setTimeout(() => this.sync(), 2000);
  }
  async refresh() {
    await this.applyState(await this.post("state"));
  }
  async applyState(state) {
    const signature = JSON.stringify(state);
    if (this.closed || (signature === this.signature && this.editVersion !== undefined)) return;
    const code = await this.read(state.code, "conduct");
    const people = await Promise.all((state.people || []).map(async person => {
      let name;
      try { name = await this.read(person.label,"nickname"); } catch { name = "Unknown guest"; }
      return {...person,name};
    }));
    if (this.closed) return;
    const previous = this.state;
    this.state = state;
    if (previous?.revision !== state.revision) $("accept-code").checked = false;
    if (state.admitted && !previous?.admitted) {
      if ($("lobby-name").value.trim()) $("chat-nickname").value = $("lobby-name").value.trim();
      this.allow();
    }
    if (!state.admitted && previous?.admitted) this.revoke();
    $("lobby").hidden = Boolean(state.admitted);
    $("lobby-conduct").hidden = !state.code;
    $("conduct-text").textContent = code;
    const waiting = state.role === "waiting" && !state.stale;
    if ((waiting && previous?.role !== "waiting") || (state.admitted && !previous?.admitted)) $("lobby-error").textContent = "";
    const create = !state.exists && Boolean(this.setup);
    $("lobby-status").textContent = !state.exists ? create ? "Create a passkey to administer this room." : "This moderated room has not been created."
      : waiting ? "Waiting for an admin to admit you." : state.stale ? "The code of conduct changed. Review it to rejoin the lobby." : "An admin approves requests to enter this room.";
    $("lobby-name-label").hidden = waiting || (!state.exists && !create);
    $("join-lobby").hidden = !state.exists || waiting;
    $("create-passkey").hidden = !create;
    $("login-passkey").hidden = !state.exists;
    this.joinEnabled();
    $("manage-room").hidden = !state.admitted;
    const pending = people.filter(p=>p.role==="waiting");
    $("manage-room").textContent = state.admin ? pending.length ? `Lobby (${pending.length})` : "Manage" : state.role==="nominated" ? "Admin invitation" : "Room access";
    this.notifyWaiting(state.admin ? pending : [], previous?.people || []);
    $("admin-offer").hidden = state.role !== "nominated";
    $("member-login").hidden = !state.admitted || state.admin;
    $("access-people").hidden = $("conduct-form").hidden = !state.admin;
    $("member-conduct").textContent = state.admin ? "" : code || "An admin approves everyone who joins this room.";
    const draft = $("conduct-edit");
    if (this.editVersion === undefined || (!state.admin || draft.value === this.editVersion)) {
      draft.value = code; this.editVersion = code; this.editRevision = state.revision;
    }
    const codes = nicknameCodes(people.map(person => [person.name, person.id]));
    this.people("waiting-list", pending, codes);
    this.people("member-list", people.filter(p=>p.role!=="waiting"), codes);
    this.signature = signature;
    await this.changed(state);
  }
  enableSound() {
    try {
      this.audio ??= new AudioContext();
      if (this.audio.state !== "running") return this.audio.resume().catch(() => {});
    } catch { /* The visual notice also works when audio is unavailable. */ }
  }
  notifyWaiting(pending, previousPeople) {
    const notice = $("lobby-alert");
    $("manage-room").classList.toggle("has-waiting", pending.length > 0);
    const previous = new Set(previousPeople.filter(p => p.role === "waiting").map(p => p.id));
    const arrivals = pending.filter(p => !previous.has(p.id));
    if (!pending.length || this.announced?.some(id => !pending.some(p => p.id === id))) notice.hidePopover();
    if (!arrivals.length) return;
    this.announced = arrivals.map(p => p.id);
    notice.textContent = arrivals.length === 1 ? arrivals[0].name + " is waiting in the lobby." : arrivals.length + " people joined the lobby.";
    notice.showPopover();
    clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => notice.hidePopover(), 6500);
    if ($("lobby-sound").checked) this.chime(this.announced);
  }
  async chime(arrivals) {
    await this.enableSound();
    const audio = this.audio;
    if (this.closed || audio?.state !== "running" || arrivals !== this.announced ||
        !$("lobby-sound").checked || !$("lobby-alert").matches(":popover-open")) return;
    const now = audio.currentTime;
    for (const [delay, frequency] of [[0, 587.33], [0.13, 783.99]]) {
      const tone = audio.createOscillator(), gain = audio.createGain();
      tone.frequency.value = frequency;
      gain.gain.setValueAtTime(0.0001, now + delay);
      gain.gain.exponentialRampToValueAtTime(0.07, now + delay + 0.018);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + delay + 0.22);
      tone.connect(gain).connect(audio.destination);
      tone.onended = () => { tone.disconnect(); gain.disconnect(); };
      tone.start(now + delay); tone.stop(now + delay + 0.23);
    }
  }
  joinEnabled() {
    for (const button of document.querySelectorAll("#waiting-list button,#member-list button")) button.disabled = Boolean(this.acting);
    $("join-lobby").disabled = this.acting || !this.state || (Boolean(this.state.code) && !$("accept-code").checked) || !$("lobby-name").value.trim();
  }
  canKick(id) {
    const person = this.state?.people?.find(person => person.id === id);
    return this.state?.admin && person && (person.role !== "admin" || this.state.admins > 1);
  }
  kick(id, label) {
    if (!this.canKick(id)) return;
    if (!confirm("Kick " + label.replace(/\p{Bidi_Control}/gu, "") + " from this room?")) return;
    $("access-status").textContent = "";
    this.run(() => this.post("decide", {action:"kick", person:id, revision:this.state.revision})).then(() => {
      if (!this.closed && $("access-status").textContent && !$("access-dialog").open) $("access-dialog").showModal();
    });
  }
  people(id, list, codes) {
    const target = $(id);
    target.replaceChildren();
    if (!list.length && id==="waiting-list") { const li=document.createElement("li");li.textContent="No one is waiting.";target.append(li); }
    for (const person of list) {
      const li = document.createElement("li");
      li.dataset.member = person.id;
      const name = document.createElement("span");
      const code = codes.get(person.name).get(person.id);
      const label = person.name + (code ? " · " + code : "");
      name.textContent = label + (person.id===this.state.me ? " (you)" : "");
      li.append(name);
      const role = document.createElement("small");
      role.textContent = {admin:"Admin", nominated:"Invited to be admin"}[person.role] || "";
      li.append(role);
      const action = (caption, value) => {
        const button = document.createElement("button");
        button.type = "button"; button.className="button"; button.textContent = caption; button.disabled = Boolean(this.acting);
        button.onclick = caption === "Kick" ? () => this.kick(person.id, label)
          : () => this.run(() => this.post("decide", {action:value,person:person.id,revision:this.state.revision}));
        li.append(button);
      };
      if (person.role==="waiting") action("Admit","approve");
      if (person.role==="member") action("Promote","promote");
      if (person.role==="nominated" || (person.role==="admin" && this.state.admins>1)) action("Demote","demote");
      if (person.role!=="admin" || this.state.admins>1) action(person.role==="waiting"?"Decline":"Kick","kick");
      target.append(li);
    }
  }
  error(err) {
    const message = err.name==="NotAllowedError" ? "Passkey request cancelled or unavailable." : err.message;
    const target = $(this.state?.admitted ? "access-status" : "lobby-error");
    target.textContent = message;
    return target;
  }
  async run(action, refresh = true) {
    if (this.closed || this.acting) return;
    this.acting = true;
    this.joinEnabled();
    clearTimeout(this.timer);
    try {
      if (this.poll) await this.poll.catch(() => {});
      if (this.closed) return;
      this.pollError = null;
      $("lobby-error").textContent = $("access-status").textContent = "";
      await action();
      if (refresh) await this.refresh();
    } catch(err) { if (!this.closed) this.error(err); }
    finally { this.acting = false; if (!this.closed) this.joinEnabled(); this.schedule(); }
  }
  passkey(register) {
    this.run(async () => {
      if (!window.PublicKeyCredential) throw new Error("This browser does not support passkeys.");
      const start = register ? await this.post("register",{setup:this.setup,label:await this.label()}) : await this.post("login");
      const method = register ? "create" : "get";
      const credential = await navigator.credentials[method]({publicKey:options(start.options),signal:this.controller.signal});
      await this.post(register ? "registered" : "authenticated",{credential:credentialJSON(credential)});
      this.setup = null;
    });
  }
  close() {
    this.closed = true; clearTimeout(this.timer); this.controller.abort();
    clearTimeout(this.noticeTimer); $("lobby-alert").hidePopover();
    this.audio?.close().catch(() => {});
    $("manage-room").classList.remove("has-waiting");
    $("lobby").hidden = $("manage-room").hidden = true;
    $("access-dialog").close();
  }
}
