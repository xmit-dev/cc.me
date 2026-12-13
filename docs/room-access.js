import { base64url, decrypt, encrypt } from "./rtc.js";
const $ = id => document.getElementById(id);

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
    $("join-lobby").onclick = () => this.run(async () => {
      const label = await this.label();
      await this.post("request", { label, accepted: $("accept-code").checked ? this.state.revision : null });
    });
    $("member-login").onclick = $("login-passkey").onclick = () => this.passkey(false);
    $("create-passkey").onclick = $("enroll-passkey").onclick = () => this.passkey(true);
    $("manage-room").onclick = () => $("access-dialog").showModal();
    $("close-access").onclick = () => $("access-dialog").close();
    $("conduct-form").onsubmit = event => {
      event.preventDefault();
      const text = $("conduct-edit").value.trim();
      if (text === this.editVersion) { $("access-status").textContent = "Code of conduct saved."; return; }
      this.run(async () => {
        const data = text ? await encrypt(key, ["conduct", text]) : null;
        await this.post("set_code", {data,revision:this.editRevision});
        this.editVersion = undefined;
        $("access-status").textContent = "Code of conduct saved.";
      });
    };
    this.sync();
  }

  async post(op, fields = {}) {
    const res = await fetch(`/rooms/access/${this.id}`, {
      method: "POST", credentials: "same-origin", headers: {"Content-Type":"application/json"},
      body: JSON.stringify({op,...fields}), signal: this.controller.signal,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Could not update room access.");
    return data;
  }
  label() {
    const name = (this.state?.admitted ? $("chat-nickname") : $("lobby-name")).value.trim() || "Guest";
    return encrypt(this.key, ["nickname", name.slice(0,80)]);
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
    try { await this.poll; }
    catch (err) { if (!this.closed) this.error(err); }
    finally { this.poll = null; if (!this.acting) this.schedule(); }
  }
  schedule() {
    clearTimeout(this.timer);
    if (!this.closed) this.timer = setTimeout(() => this.sync(), 2000);
  }
  async refresh() {
    const state = await this.post("state");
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
    $("admin-offer").hidden = state.role !== "nominated";
    $("member-login").hidden = !state.admitted || state.admin;
    $("access-people").hidden = $("conduct-form").hidden = !state.admin;
    $("member-conduct").textContent = state.admin ? "" : code || "An admin approves everyone who joins this room.";
    const draft = $("conduct-edit");
    if (this.editVersion === undefined || (!state.admin || draft.value === this.editVersion)) {
      draft.value = code; this.editVersion = code; this.editRevision = state.revision;
    }
    this.people("waiting-list", pending);
    this.people("member-list", people.filter(p=>p.role!=="waiting"));
    this.signature = signature;
    this.changed();
  }
  joinEnabled() {
    $("join-lobby").disabled = !this.state || (Boolean(this.state.code) && !$("accept-code").checked) || !$("lobby-name").value.trim();
  }
  people(id, list) {
    const target = $(id);
    target.replaceChildren();
    if (!list.length && id==="waiting-list") { const li=document.createElement("li");li.textContent="No one is waiting.";target.append(li); }
    for (const person of list) {
      const li = document.createElement("li");
      const name = document.createElement("span");
      name.textContent = person.name + (person.id===this.state.me ? " (you)" : "");
      name.title = person.id;
      li.append(name);
      const role = document.createElement("small");
      role.textContent = {admin:"Admin", nominated:"Invited to be admin"}[person.role] || "";
      li.append(role);
      const action = (label, value) => {
        const button = document.createElement("button");
        button.type = "button"; button.className="button"; button.textContent = label;
        button.onclick = () => this.run(() => this.post("decide", {action:value,person:person.id,revision:this.state.revision}));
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
    $(this.state?.admitted ? "access-status" : "lobby-error").textContent = message;
  }
  async run(action) {
    if (this.closed || this.acting) return;
    this.acting = true;
    clearTimeout(this.timer);
    try {
      if (this.poll) await this.poll;
      $("lobby-error").textContent = $("access-status").textContent = "";
      await action(); await this.refresh();
    } catch(err) { if (!this.closed) this.error(err); }
    finally { this.acting=false;this.schedule(); }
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
    $("lobby").hidden = $("manage-room").hidden = true;
    $("access-dialog").close();
  }
}
