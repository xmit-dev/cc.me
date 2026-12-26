import { encode } from "./sync.js";
import { validName } from "./identity.js";

const $ = selector => document.querySelector(selector);
let pair;

async function post(op, fields = {}) {
  const response = await fetch("/outline/account", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ op, key: encode(pair.publicKey), ...fields }),
    signal: AbortSignal.timeout(op === "state" ? 1500 : 15000),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Couldn’t update your account. Try again.");
  return result;
}

async function passkey(register, name, signal) {
  if (!window.PublicKeyCredential?.parseCreationOptionsFromJSON) {
    throw new Error("Use a browser that supports passkeys over a secure connection.");
  }
  const { options } = register ? await post("register", { name }) : await post("login");
  const credential = register
    ? await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options), signal })
    : await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options), signal });
  return post(register ? "registered" : "authenticated", { credential: credential.toJSON() });
}

export async function setupAccount(contributors, render) {
  pair = nacl.sign.keyPair();
  const editable = contributors.sync.editable;
  const button = $("#account");
  const profile = $("#profile");
  const name = $("#name");
  const error = $("#account-error");
  let account, pending, authority, revision = 0;

  function update(next, issuer) {
    const initial = account === undefined;
    if (account && !next) pair = nacl.sign.keyPair();
    authority = issuer;
    account = next;
    contributors.identify(account, issuer, pair);
    button.title = account ? "Manage your Outliner account" : editable ? "Set your name or sign in" : "Sign in or create an account";
    $("#sign-in").hidden = !!account;
    $("#guest-info").hidden = !!account || !editable;
    $("#rename").hidden = !account && !editable;
    $("#logout").hidden = !account;
    if (!initial) render();
  }

  // The account is optional. A failed refresh must not sign out an active editor.
  async function refresh() {
    const current = ++revision;
    const state = await post("state").catch(() => null);
    if (current !== revision || (!state && account !== undefined)) return;
    const next = state?.account ?? null;
    if (account !== undefined && next?.id === account?.id && next?.revision === account?.revision && authority === state?.issuer) return;
    profile.close();
    update(next, state?.issuer);
  }
  await refresh();
  let channel;
  try {
    channel = new BroadcastChannel("outline-account");
    channel.onmessage = refresh;
  } catch {
    document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
  }
  window.addEventListener("online", refresh);
  setInterval(refresh, 5 * 60 * 1000);
  window.addEventListener("pageshow", event => { if (event.persisted) refresh(); });

  async function act(op) {
    if (pending) return;
    pending = new AbortController();
    const controls = profile.querySelectorAll("input, .button");
    for (const control of controls) control.disabled = true;
    error.textContent = "";
    let result;
    try {
      const value = name.value.trim();
      if (op === "login" || op === "register") result = await passkey(op === "register", value, pending.signal);
      else result = await post(op, op === "rename" ? { name: value } : {});
    } catch (e) {
      if (!pending.signal.aborted) {
        if (e.name === "NotAllowedError") error.textContent = "Passkey request cancelled or timed out.";
        else if (e.name === "Error") error.textContent = e.message;
        else if (e instanceof DOMException && e.name !== "TimeoutError") error.textContent = "Couldn’t use this passkey. Try another one.";
        else error.textContent = "Couldn’t reach cc.me. Check your connection and try again.";
        await refresh();
      }
      return;
    } finally {
      pending = null;
      for (const control of controls) control.disabled = false;
    }
    revision++;
    profile.close();
    update(result.account, result.issuer);
    channel?.postMessage(null);
  }

  button.onclick = () => {
    error.textContent = "";
    name.value = contributors.name;
    name.setCustomValidity("");
    profile.showModal();
    if (account || editable) name.focus();
    else $("#login").focus();
  };
  profile.onclose = () => pending?.abort();
  name.oninput = () => name.setCustomValidity(validName(name.value.trim()) ? "" : "Use up to 40 characters without control characters.");
  profile.querySelector("form").onsubmit = event => {
    event.preventDefault();
    if (account) return act("rename");
    if (!editable || event.submitter === $("#register")) return act("register");
    contributors.renameGuest(name.value.trim());
    profile.close();
    render();
  };
  $("#login").onclick = () => act("login");
  $("#logout").onclick = () => act("logout");
  return () => {
    button.querySelector("bdi").textContent = contributors.name || (account ? "Your account" : editable ? "Set name" : "Sign in");
  };
}
