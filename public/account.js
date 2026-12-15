// "My account": the user's own AI keys and password, and for the super admin the list of users.
try { const saved = localStorage.getItem("qa-theme"); if (saved === "dark" || saved === "light") document.documentElement.dataset.theme = saved; } catch {}

const $ = id => document.getElementById(id);
const esc = text => String(text ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const say = (node, text, kind = "good") => { node.textContent = text; node.className = "msg " + kind; node.hidden = !text; };

// The super admin's own account page is /admin/account; a user's is /account.html. Each uses its own sign-in.
const ADMIN_AREA = location.pathname.startsWith("/admin");
async function call(method, url, body) {
  const response = await fetch(url, { method, headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(ADMIN_AREA ? { "X-QA-Area": "admin" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  if (response.status === 401) { location.replace(signInPage()); throw new Error("Sign in first."); }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "The tool did not answer. Try again.");
  return data;
}

// The sign-in page this person came through: the super admin's or the users'.
function signInPage() { return ADMIN_AREA ? "/admin/login" : "/login"; }


let account = null;

// ---- the three parts of the page: Profile, AI keys, Password ----
const TABS = ["profile", "keys", "password"];
function showTab(name, remember = true) {
  if (!TABS.includes(name)) name = "profile";
  for (const tab of TABS) {
    const on = tab === name;
    document.getElementById("tab-" + tab).setAttribute("aria-selected", String(on));
    document.getElementById("tab-" + tab).tabIndex = on ? 0 : -1;
    document.getElementById("panel-" + tab).hidden = !on;
  }
  if (remember) history.replaceState(null, "", "#" + name);
  if (name === "keys" && account) openSavedModels();
}
document.querySelector(".tabs").addEventListener("click", event => { const tab = event.target.closest("[data-tab]"); if (tab) showTab(tab.dataset.tab); });
document.querySelector(".tabs").addEventListener("keydown", event => {
  const step = ["ArrowRight", "ArrowDown"].includes(event.key) ? 1 : ["ArrowLeft", "ArrowUp"].includes(event.key) ? -1 : 0;
  if (!step) return;
  event.preventDefault();
  const next = TABS[(TABS.indexOf(document.activeElement.dataset.tab) + step + TABS.length) % TABS.length];
  showTab(next); document.getElementById("tab-" + next).focus();
});
addEventListener("hashchange", () => showTab(location.hash.slice(1), false));
showTab(location.hash.slice(1), false);
// An open card of a saved key asks for its models once the keys are on screen.
function openSavedModels() { for (const id of open) if (!modelLists[id] && !modelState[id] && account.ai.keys.some(k => k.provider === id)) loadModels(id); }


// ---- my AI keys ----
// The quick look at a key before it is sent: the server checks it again, and then asks the service itself.
function shapeProblem(id, key) {
  if (!key) return "";
  const p = account.providers.find(x => x.id === id);
  if (/\s/.test(key) || !/^[\x21-\x7e]+$/.test(key)) return "a key has no spaces or special letters. Copy it again.";
  if (key.length < 20) return "this is too short to be a key (" + key.length + " characters). Copy the whole key.";
  if (p.keyHint && !key.startsWith(p.keyHint)) return "these keys start with " + p.keyHint + ". This one does not.";
  return "";
}
// Which cards are open for editing, and the last message of each card. Both survive a repaint.
const open = new Set();
const notes = {};
// The models each service lists for the key (asked once per service), and how that question went.
const modelLists = {}, modelState = {};
const OTHER = "__other";
function modelOptions(p, wanted) {
  const list = modelLists[p.id] || [];
  const extra = wanted && wanted !== OTHER && !list.includes(wanted) ? [wanted] : [];
  return '<option value="">' + (p.noKey ? "Choose a model" : "Default: " + esc(p.defaultModel)) + "</option>"
    + [...extra, ...list].map(m => '<option value="' + esc(m) + '"' + (m === wanted ? " selected" : "") + ">" + esc(m) + "</option>").join("")
    + '<option value="' + OTHER + '"' + (wanted === OTHER ? " selected" : "") + ">Other: type the name…</option>";
}
function modelNote(p, hasKey) {
  const state = modelState[p.id];
  if (p.noKey) return state === "loading" ? "Asking Ollama which models it has…" : state === "done" ? modelLists[p.id].length + " models are installed in Ollama on this computer." : state || "";
  return state === "loading" ? "Asking " + p.label + " for its models…"
    : state === "done" ? modelLists[p.id].length + " models from " + p.label + ". Not sure? Keep the default."
    : state ? state + " You can still keep the default or type a name."
    : hasKey ? "" : "Paste the key and the models it can use appear here.";
}
const modelOf = id => $("model-" + id).value === OTHER ? $("modelx-" + id).value.trim() : $("model-" + id).value;
async function loadModels(id, typedKey = "") {
  const p = account.providers.find(x => x.id === id);
  if (modelState[id] === "loading") return;
  modelState[id] = "loading";
  paintModels(id);
  try {
    modelLists[id] = (await call("POST", "/api/me/keys/" + id + "/models", { key: typedKey })).models;
    modelState[id] = modelLists[id].length ? "done" : p.label + " gave an empty list.";
  } catch (err) {
    modelState[id] = err.message === "Sign in first." ? "" : "The list could not be loaded: " + err.message;
  }
  paintModels(id);
}
// Fills the drop-down of one card again, keeping what was chosen.
function paintModels(id) {
  const select = $("model-" + id), p = account.providers.find(x => x.id === id);
  if (!select) return;
  select.innerHTML = modelOptions(p, select.value);
  const note = select.closest(".service").querySelector("[data-models-note]");
  note.classList.toggle("field-error", !!p.noKey && !!modelState[id] && !["loading", "done"].includes(modelState[id]));
  note.textContent = modelNote(p, !select.closest(".service").classList.contains("empty"));
}

const HUES = { gemini: 217, openrouter: 262, groq: 18, claude: 28, mistral: 38, xai: 200, deepseek: 232, together: 190, openai: 160 };

function note(id, text, kind = "good") {
  notes[id] = text ? { text, kind } : null;
  const node = document.querySelector('.service[data-id="' + id + '"] [data-note]');
  if (node) say(node, text, kind);
}

// ---- how much of each key's limit is left ----
let limits = {};
const num = n => Number(n).toLocaleString(undefined, { maximumFractionDigits: 2 });
const WHAT = { tokens: "tokens", "input-tokens": "tokens read", "output-tokens": "tokens written", requests: "questions", "project-tokens": "project tokens", "tokens-minute": "tokens this minute", "tokens-month": "tokens this month", minute: "tokens this minute", month: "tokens this month" };
function waitText(seconds) {
  if (seconds == null) return "";
  if (seconds < 60) return Math.max(1, Math.round(seconds)) + " s";
  if (seconds < 3600) return Math.round(seconds / 60) + " min";
  if (seconds < 172800) return Math.round(seconds / 3600) + " h";
  return Math.round(seconds / 86400) + " days";
}
function agoText(at) {
  const s = (Date.now() - at) / 1000;
  return s < 60 ? "just now" : s < 3600 ? Math.round(s / 60) + " min ago" : s < 86400 ? Math.round(s / 3600) + " h ago" : "on " + new Date(at).toLocaleDateString();
}
// One line, e.g. "Limit left: 5,812 of 6,000 tokens (full again in 7 s) · 998 of 1,000 questions · seen 2 min ago".
function limitText(l) {
  if (!l) return "";
  if (l.kind === "none" || l.kind === "unlimited") return l.note || "";
  const parts = [];
  if (l.credits && l.credits.remaining != null) parts.push(l.credits.limit != null
    ? num(l.credits.remaining) + " of " + num(l.credits.limit) + " " + (l.credits.unit || "credits") + (l.credits.reset ? " (" + l.credits.reset + ")" : "")
    : num(l.credits.remaining) + " " + (l.credits.unit || "credits") + " balance");
  if (l.credits && l.credits.remaining == null) parts.push("no spending limit set" + (l.credits.used != null ? " (" + num(l.credits.used) + " credits used)" : ""));
  if (l.freeRequests) parts.push(num(l.freeRequests.remaining) + " of " + num(l.freeRequests.limit) + " free questions today");
  for (const i of l.items || []) {
    const left = i.limit != null ? num(i.remaining) + " of " + num(i.limit) : num(i.remaining);
    const reset = waitText(i.resetSeconds);
    parts.push(left + " " + (WHAT[i.what] || i.what.replace(/-/g, " ")) + (reset && i.limit != null && i.remaining < i.limit ? " (full again in " + reset + ")" : ""));
  }
  if (!parts.length) return "";
  return parts.join(" · ") + " · " + (l.kind === "live" ? "checked " : "seen ") + agoText(l.at);
}
function paintLimits() {
  for (const node of document.querySelectorAll(".service [data-limit]")) {
    const text = limitText(limits[node.closest(".service").dataset.id]);
    node.hidden = !text;
    node.querySelector("span").textContent = text;
    const low = (limits[node.closest(".service").dataset.id]?.items || []).some(i => i.limit && i.remaining / i.limit < 0.1);
    node.classList.toggle("low", low);
  }
}
async function loadLimits() {
  try { limits = (await call("GET", "/api/me/limits")).limits || {}; } catch { return; }
  paintLimits();
}

function card(p, k, chosen) {
  const isOpen = open.has(p.id);
  const usable = k && !k.unreadable;
  const line = p.noKey ? (k ? "<span>No key needed</span><span>Model: " + esc(k.model) + "</span>" : "Free, no key: the AI runs on this computer")
    : !k ? "No key yet"
    : k.unreadable ? "The saved key cannot be read. Save it again."
    : '<span class="keydots">••••••••' + esc(k.ending) + "</span><span>Model: " + esc(k.model || p.defaultModel) + "</span>";
  const said = notes[p.id];
  return '<div class="service' + (chosen ? " chosen" : "") + (k ? "" : " empty") + (p.noKey ? " nokey" : "") + '" data-id="' + p.id + '">'
    + '<div class="service-head">'
    + '<span class="mark" style="--h:' + (HUES[p.id] ?? 220) + '" aria-hidden="true">' + esc(p.label.replace(/[^A-Za-z]/g, "").charAt(0).toUpperCase()) + "</span>"
    + '<div class="service-name"><h3>' + esc(p.label)
    + (chosen ? ' <span class="tag good">In use for my tests</span>' : usable ? ' <span class="tag off">Saved</span>' : k ? ' <span class="tag bad">Needs saving again</span>' : "")
    + '</h3><p class="service-line">' + line + "</p>"
    + (usable ? '<p class="limitline" data-limit hidden><b>Limit left:</b> <span></span></p>' : "")
    + "</div>"
    + '<div class="service-acts">'
    + (usable && !chosen ? '<button type="button" class="ghost small" data-do="choose">Use for my tests</button>' : "")
    + (usable ? '<button type="button" class="ghost small" data-do="test">Test</button>' : "")
    + '<button type="button" class="' + (k ? "ghost" : "soft") + ' small" data-do="toggle" aria-expanded="' + isOpen + '" aria-controls="body-' + p.id + '">' + (isOpen ? "Close" : k ? "Change" : p.noKey ? "Set up" : "Add key") + "</button>"
    + "</div></div>"
    + '<p class="msg ' + (said ? said.kind : "") + '" data-note role="status"' + (said ? "" : " hidden") + ">" + esc(said?.text || "") + "</p>"
    + '<div class="service-body" id="body-' + p.id + '"' + (isOpen ? "" : " hidden") + ">"
    + '<div class="grid2">'
    + (p.noKey ? "" : '<div><label for="key-' + p.id + '">' + (k ? "New key (leave empty to keep the saved one)" : "Key") + '</label><input id="key-' + p.id + '" type="password" autocomplete="off" spellcheck="false" placeholder="' + (k ? "••••••••" + esc(k.ending) : "Paste the key here") + '"></div>')
    + '<div><label for="model-' + p.id + '">Model</label><select id="model-' + p.id + '" data-model>' + modelOptions(p, k?.model || "") + "</select>"
    + '<input id="modelx-' + p.id + '" type="text" autocomplete="off" spellcheck="false" maxlength="120" placeholder="Type the model name" aria-label="Model name" hidden>'
    + '<p class="hint" data-models-note>' + esc(modelNote(p, !!k)) + "</p></div>"
    + "</div>"
    + (p.noKey
      ? '<p class="muted">Ollama is a free program that runs the AI on this computer: no key, no cost, no daily limit. Install it from <a href="' + esc(p.keyPage) + '" target="_blank" rel="noopener noreferrer">' + esc(p.keyPage.replace(/^https:\/\//, "")) + "</a>, download a model in it, and choose that model here. It answers more slowly than an online service, and one test at a time. The super admin decides who may use it.</p>"
      : '<p class="muted">Get a key at <a href="' + esc(p.keyPage) + '" target="_blank" rel="noopener noreferrer">' + esc(p.keyPage.replace(/^https:\/\//, "")) + "</a>." + (p.keyHint ? " " + esc(p.label) + " keys start with " + esc(p.keyHint) + "." : "") + "</p>")
    + '<div class="row">'
    + '<button type="button" data-do="save">' + (k ? "Save" : p.noKey ? "Check and switch on" : "Check and save") + "</button>"
    + (k ? '<button type="button" class="ghost danger" data-do="remove">' + (p.noKey ? "Switch off Ollama" : "Remove this key") + "</button>" : "")
    + "</div></div></div>";
}

function paintKeys() {
  const { ai, providers } = account;
  const saved = Object.fromEntries(ai.keys.map(k => [k.provider, k]));
  const usable = ai.keys.filter(k => !k.unreadable);
  $("noKey").hidden = usable.length > 0;
  $("noKey").textContent = "You have no key yet, so a test cannot start. Add a key for one of the services below. One is enough.";
  $("otherKeys").checked = ai.otherKeys;

  const inUse = providers.find(p => p.id === ai.provider && saved[p.id] && !saved[p.id].unreadable);
  const summary = $("keySummary");
  summary.hidden = !usable.length;
  summary.innerHTML = '<div class="stat"><span class="stat-label">Tests run on</span><span class="stat-value">' + (inUse ? esc(inUse.label) : "Not chosen yet") + "</span></div>"
    + '<div class="stat"><span class="stat-label">Model</span><span class="stat-value">' + (inUse ? esc(saved[inUse.id].model || inUse.defaultModel) : "–") + "</span></div>"
    + '<div class="stat"><span class="stat-label">Saved keys</span><span class="stat-value">' + usable.length + " of " + providers.length + "</span></div>";

  $("keyCount").textContent = usable.length; $("keyCount").hidden = !usable.length;
  paintFacts();

  const mine = providers.filter(p => saved[p.id]).sort((a, b) => (b.id === ai.provider) - (a.id === ai.provider));
  const rest = providers.filter(p => !saved[p.id]);
  $("services").innerHTML =
    (mine.length ? '<h3 class="group">My saved keys</h3>' + mine.map(p => card(p, saved[p.id], p.id === inUse?.id)).join("") : "")
    + (rest.length ? '<h3 class="group">' + (mine.length ? "Add another service" : "Choose a service") + "</h3>" + rest.map(p => card(p, null, false)).join("") : "");
  for (const p of providers) {
    QAV.field($("key-" + p.id), value => {
      const typed = value.trim();
      if (!typed) return saved[p.id] ? "" : "Paste the key first.";
      const problem = shapeProblem(p.id, typed);
      return problem ? problem.charAt(0).toUpperCase() + problem.slice(1) : "";
    });
    QAV.field($("modelx-" + p.id), QAV.all(QAV.required("Type the model name, or choose one from the list."), QAV.model));
  }
  paintLimits();
}

// Choosing "Other" in the Model list shows a box to type the name in.
$("services").addEventListener("change", event => {
  const select = event.target.closest("select[data-model]");
  if (select) {
    const box = $("modelx-" + select.closest(".service").dataset.id);
    box.hidden = select.value !== OTHER;
    if (!box.hidden) box.focus(); else QAV.show(box, "");
    return;
  }
  // a key was typed or pasted: ask the service which models it can use
  const key = event.target.closest('input[id^="key-"]');
  if (key && key.value.trim() && QAV.run(key)) loadModels(key.closest(".service").dataset.id, key.value.trim());
});

$("services").addEventListener("click", async event => {
  const button = event.target.closest("button[data-do]");
  if (!button) return;
  const box = button.closest(".service");
  const id = box.dataset.id;
  const { label, noKey } = account.providers.find(p => p.id === id);
  if (button.dataset.do === "toggle") {
    const body = box.querySelector(".service-body");
    const nowOpen = body.hidden;
    body.hidden = !nowOpen;
    nowOpen ? open.add(id) : open.delete(id);
    button.setAttribute("aria-expanded", String(nowOpen));
    const noKey = box.classList.contains("nokey");
    button.textContent = nowOpen ? "Close" : !box.classList.contains("empty") ? "Change" : noKey ? "Set up" : "Add key";
    if (nowOpen) {
      ($("key-" + id) || $("model-" + id)).focus();
      if (noKey ? modelState[id] !== "done" : !box.classList.contains("empty") && !modelLists[id]) loadModels(id); // a saved key: its models are asked for once
    }
    return;
  }
  button.disabled = true;
  try {
    if (button.dataset.do === "save") {
      const typed = $("key-" + id)?.value.trim() || "";
      if (!QAV.ok(box.querySelector(".service-body"))) { note(id, ""); return; }
      if (noKey && !modelOf(id)) { note(id, "Choose the model Ollama should use.", "bad"); return; }
      note(id, noKey ? "Checking that Ollama is running…" : "Checking the key with " + label + "…", "warn");
      const { check, ...rest } = await call("PUT", "/api/me/keys/" + id, { key: typed, model: modelOf(id) });
      account = rest;
      open.delete(id);
      notes[id] = check?.warning ? { text: "Saved. " + check.warning, kind: "warn" } : { text: noKey ? "Ollama is running and switched on. Press Test to see how fast it answers." : typed ? "The key was accepted by " + label + " and saved." : "Saved.", kind: "good" };
      paintKeys();
      loadLimits();
    } else if (button.dataset.do === "test") {
      note(id, noKey ? "Asking Ollama one small question. The first answer can take a minute…" : "Asking the AI one small question…", "warn");
      await call("POST", "/api/me/keys/" + id + "/test");
      note(id, noKey ? "Ollama answered." : "The key works.");
      loadLimits(); // the answer said how much is left
    } else if (button.dataset.do === "choose") {
      account = await call("PUT", "/api/me/provider", { provider: id });
      notes[id] = { text: "Your tests now run on " + label + ".", kind: "good" };
      paintKeys();
    } else if (button.dataset.do === "remove") {
      if (!confirm(noKey ? "Switch off Ollama for your tests?" : "Remove your " + label + " key?")) return;
      account = await call("DELETE", "/api/me/keys/" + id);
      open.delete(id);
      notes[id] = { text: noKey ? "Ollama was switched off." : "The key was removed.", kind: "good" };
      paintKeys();
    }
  } catch (err) {
    note(id, err.message, "bad");
  } finally {
    button.disabled = false;
  }
});

$("otherKeys").addEventListener("change", async event => {
  try { account = await call("PUT", "/api/me/provider", { otherKeys: event.target.checked }); say($("keysMsg"), "Saved."); }
  catch (err) { say($("keysMsg"), err.message, "bad"); }
});

// ---- my name and email ----
const initials = user => { const words = (user.name || user.email.split("@")[0]).trim().split(/[\s._-]+/).filter(Boolean); return ((words[0]?.[0] || "") + (words.length > 1 ? words[words.length - 1][0] : "")).toUpperCase(); };
function since(user) {
  const made = new Date(user.createdAt);
  return isNaN(made) ? "–" : made.toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });
}
// The line of facts under the name, and the "Account" list beside the form.
function paintFacts() {
  if (!account) return;
  const { user, ai, providers } = account;
  const key = ai.keys.find(k => k.provider === ai.provider && !k.unreadable);
  const inUse = key && providers.find(p => p.id === ai.provider);
  const tests = account.stats?.runCount;
  const fact = (label, value, kind = "") => '<div class="fact ' + kind + '"><dt>' + label + "</dt><dd>" + esc(value) + "</dd></div>";
  $("facts").innerHTML = fact("Member since", since(user))
    + fact("Tests run", tests ?? "–")
    + fact("Saved AI keys", ai.keys.filter(k => !k.unreadable).length)
    + fact("Tests run on", inUse ? inUse.label : "No key yet", inUse ? "" : "warn");
  const row = (label, value) => "<div><dt>" + label + "</dt><dd>" + value + "</dd></div>";
  $("about").innerHTML = row("Role", user.isAdmin ? "Super admin" : "User")
    + row("Status", '<span class="tag good">Active</span>')
    + row("Sign-in email", esc(user.email))
    + row("Member since", esc(since(user)))
    + row("AI model", inUse ? esc(key.model || inUse.defaultModel) : '<a href="#keys">Add a key</a>');
}
function paintProfile(user) {
  $("hello").textContent = user.name || user.email.split("@")[0];
  $("who").textContent = user.email;
  $("role").textContent = user.isAdmin ? "Super admin" : "User";
  $("avatar").textContent = initials(user);
  paintFacts();
  $("profileName").value = user.name || "";
  $("profileEmail").value = user.email;
  askForPassword();
}
// The current password is asked for only while the email in the form differs from the saved one.
function askForPassword() {
  const changed = !!account && $("profileEmail").value.trim().toLowerCase() !== account.user.email.toLowerCase();
  $("profileCurrentBox").hidden = !changed;
  $("profileCurrent").required = changed;
  if (!changed) $("profileCurrent").value = "";
}
$("profileEmail").addEventListener("input", askForPassword);
QAV.field($("profileName"), QAV.name);
QAV.field($("profileEmail"), QAV.email);
QAV.field($("profileCurrent"), QAV.required("Fill in your current password to change the email."));
QAV.field($("passCurrent"), QAV.required("Fill in your current password."));
QAV.field($("passNext"), QAV.all(QAV.newPassword, value => value === $("passCurrent").value ? "The new password is the same as the current one." : ""));
QAV.field($("passAgain"), QAV.all(QAV.required("Type the new password once more."), QAV.same("passNext", "The two new passwords are not the same.")));
$("passShow").addEventListener("change", event => { for (const id of ["passCurrent", "passNext", "passAgain"]) $(id).type = event.target.checked ? "text" : "password"; });
$("profileReset").addEventListener("click", () => { QAV.clear($("profileForm")); say($("profileMsg"), ""); paintProfile(account.user); });
$("profileForm").addEventListener("submit", async event => {
  event.preventDefault();
  say($("profileMsg"), "");
  if (!QAV.ok(event.target)) return;
  try {
    const before = account.user.email;
    const { user } = await call("PUT", "/api/me/profile", { name: $("profileName").value.trim(), email: $("profileEmail").value.trim(), current: $("profileCurrent").value });
    account.user = user;
    $("profileCurrent").value = "";
    paintProfile(user);
    say($("profileMsg"), user.email === before ? "Saved." : "Saved. Sign in with " + user.email + " from now on.");
  } catch (err) {
    say($("profileMsg"), err.message, "bad");
  }
});

// ---- my password ----
$("passForm").addEventListener("submit", async event => {
  event.preventDefault();
  say($("passMsg"), "");
  if (!QAV.ok(event.target)) return;
  try {
    await call("POST", "/api/me/password", { current: $("passCurrent").value, next: $("passNext").value });
    event.target.reset();
    for (const id of ["passCurrent", "passNext", "passAgain"]) $(id).type = "password";
    say($("passMsg"), "The password was changed. Other devices signed in with this account were signed out.");
  } catch (err) {
    say($("passMsg"), err.message, "bad");
  }
});


// ---- start ----
call("GET", "/api/me").then(data => {
  account = data;
  paintProfile(data.user);
  paintKeys();
  loadLimits();
  QATop.fill(data.user);
  if (!location.hash && !data.ai.keys.length) showTab("keys", false); // nothing can be tested without a key, so start there
  openSavedModels();
}).catch(() => {});
