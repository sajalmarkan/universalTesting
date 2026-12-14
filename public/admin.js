// The super admin's page (/admin): the accounts of the users, and each user's keys on request.
try { const saved = localStorage.getItem("qa-theme"); if (saved === "dark" || saved === "light") document.documentElement.dataset.theme = saved; } catch {}

const $ = id => document.getElementById(id);
const esc = text => String(text ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const say = (node, text, kind = "good") => { node.textContent = text; node.className = "msg " + kind; node.hidden = !text; };

async function call(method, url, body) {
  const response = await fetch(url, { method, headers: { ...(body ? { "Content-Type": "application/json" } : {}), "X-QA-Area": "admin" }, body: body ? JSON.stringify(body) : undefined });
  if (response.status === 401) { location.replace("/admin/login"); throw new Error("Sign in first."); }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "The tool did not answer. Try again.");
  return data;
}

// Copying also has to work on a plain http address in the office network, where the browser's clipboard is switched off.
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch {}
  const box = document.createElement("textarea");
  box.value = text; box.setAttribute("readonly", ""); box.style.cssText = "position:fixed;opacity:0";
  document.body.append(box); box.select();
  let done = false;
  try { done = document.execCommand("copy"); } catch {}
  box.remove();
  return done;
}
function flash(button, text) {
  const before = button.dataset.label || (button.dataset.label = button.textContent);
  button.textContent = text;
  setTimeout(() => { button.textContent = before; }, 1500);
}

const signInUrl = location.origin + "/login";
$("userUrl").textContent = signInUrl;
$("copyUrl").addEventListener("click", async event => flash(event.currentTarget, await copyText(signInUrl) ? "Copied" : "Could not copy"));

// ---- the users ----
const randomPassword = () => {
  const letters = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
  return [...crypto.getRandomValues(new Uint32Array(14))].map(n => letters[n % letters.length]).join("");
};

let users = [];
let defaultPassword = "";   // what the password boxes start with; the server sends it to the super admin only
let selected = null;        // the user whose details are shown on the right
let shownKeys = null;       // that user's real keys, once asked for
let filter = "all";         // which users the list shows
const notes = {};           // the last message about each user

const count = (n, word) => "<b>" + n + "</b> " + word + (n === 1 ? "" : "s");
const FILTERS = [["all", "All", () => true], ["on", "Can sign in", u => u.active || u.isAdmin], ["off", "Switched off", u => !u.active && !u.isAdmin], ["asked", "Asked for a new password", u => u.askedForPassword]];
const initials = u => { const words = (u.name || u.email.split("@")[0]).trim().split(/[\s._-]+/).filter(Boolean); return ((words[0]?.[0] || "") + (words.length > 1 ? words[words.length - 1][0] : "")).toUpperCase(); };
const joined = u => { const made = new Date(u.createdAt); return isNaN(made) ? "" : "Joined " + made.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }); };
const hue = u => (u.id * 67 + 200) % 360;
const ICONS = {
  people: '<path d="M16 20v-1.5a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4V20"/><circle cx="9.5" cy="8" r="3.5"/><path d="M21 20v-1.5a4 4 0 0 0-3-3.8M15.5 4.7a3.5 3.5 0 0 1 0 6.6"/>',
  check: '<circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.7 2.7L16 9.5"/>',
  play: '<circle cx="12" cy="12" r="9"/><path d="M10 8.5l5 3.5-5 3.5z"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="M11 12l8-8M16 7l2.5 2.5M14 9l1.5 1.5"/>'
};
const tags = u => (u.isAdmin ? '<span class="tag accent">Super admin</span>' : u.active ? '<span class="tag good">Active</span>' : '<span class="tag off">Switched off</span>')
  + (u.localAi && !u.isAdmin ? ' <span class="tag accent" title="May run tests on the AI of this computer (Ollama), without a key">Local AI</span>' : "")
  + (u.running ? ' <span class="tag warn">Test running</span>' : "")
  + (u.askedForPassword ? ' <span class="tag bad">Asked for a new password</span>' : "");

// One line of the list on the left.
function userRow(u) {
  return '<button type="button" class="urow' + (u.id === selected ? " on" : "") + (u.active || u.isAdmin ? "" : " is-off") + '" data-id="' + u.id + '" aria-pressed="' + (u.id === selected) + '">'
    + '<span class="mark round" style="--h:' + hue(u) + '" aria-hidden="true">' + esc(initials(u)) + "</span>"
    + '<span class="urow-text"><b>' + esc(u.name || u.email) + "</b><small>" + esc(u.email) + "</small></span>"
    + '<span class="urow-state">' + (u.askedForPassword ? '<i class="dot bad" title="Asked for a new password"></i>' : "") + (u.running ? '<i class="dot warn" title="A test is running"></i>' : "")
    + (u.isAdmin ? '<span class="tag accent">Admin</span>' : u.active ? "" : '<span class="tag off">Off</span>') + "</span></button>";
}

const switchRow = (action, on, title, line) => '<div class="setrow"><div><b>' + title + "</b><small>" + line + "</small></div>"
  + '<button type="button" class="toggle" role="switch" aria-checked="' + on + '" data-do="' + action + '" aria-label="' + title + '"></button></div>';

// Everything about the chosen user, on the right: nothing is hidden behind a button except the real keys.
function detailHtml(u) {
  const said = notes[u.id];
  return '<div class="user" data-id="' + u.id + '">'
    + '<div class="uhead"><span class="mark round big" style="--h:' + hue(u) + '" aria-hidden="true">' + esc(initials(u)) + "</span>"
    + "<div><h2>" + esc(u.name || u.email) + '</h2><p class="muted">' + esc(u.email) + "</p><p>" + tags(u) + "</p></div></div>"
    + '<p class="user-meta"><span>' + count(u.keyCount, "AI key") + "</span><span>" + count(u.runCount, "test") + "</span>" + (joined(u) ? "<span>" + joined(u) + "</span>" : "") + "</p>"
    + '<p class="msg ' + (said ? said.kind : "") + '" data-note role="status"' + (said ? "" : " hidden") + ">" + esc(said?.text || "") + "</p>"

    + (u.isAdmin ? "" : '<section class="usec"><h3>Access</h3>'
      + switchRow(u.active ? "off" : "on", u.active, "Can sign in", u.active ? "Switch off to sign them out and block the account. Nothing is deleted." : "The account is blocked. Switch on to let them sign in again.")
      + switchRow("localai", !!u.localAi, "May use the AI on this computer (Ollama)", "They can then test without an AI key of their own. It is slow and serves one test at a time, so your own tests wait while theirs run.")
      + "</section>")

    + '<section class="usec"><h3>Name and email</h3><form data-form="edit" novalidate><div class="grid2">'
    + '<div><label for="editName">Name</label><input id="editName" type="text" maxlength="120" autocomplete="off" value="' + esc(u.name || "") + '"></div>'
    + '<div><label for="editEmail">Email</label><input id="editEmail" type="email" maxlength="190" required autocomplete="off" value="' + esc(u.email) + '"></div>'
    + '</div><p class="hint">The email is what they sign in with.</p>'
    + '<div class="row end"><button type="submit" class="soft">Save name and email</button></div></form></section>'

    + '<section class="usec"><h3>Password</h3><form data-form="password" novalidate>'
    + '<label for="setPassword">New password</label>'
    + '<div class="inline"><input id="setPassword" type="text" minlength="10" required autocomplete="off" spellcheck="false" value="' + esc(defaultPassword) + '"><button type="button" class="ghost" data-do="another">Make a random one</button></div>'
    + '<p class="hint">At least 10 characters. It starts as the default password. Give it to them; they can change it after signing in. Their other devices are signed out.</p>'
    + '<div class="row end"><button type="submit" class="soft">Set this password</button></div></form></section>'

    + '<section class="usec"><h3>AI keys</h3>'
    + (shownKeys
      ? '<p class="muted">These are the real keys. Anyone who has a key can spend on that account, so do not leave this open on a shared screen.</p>'
        + (shownKeys.length ? shownKeys.map((k, i) =>
            '<div class="keyrow"><div><b>' + esc(k.label) + "</b>" + (k.chosen ? ' <span class="tag good">In use</span>' : "") + "<small>" + esc(k.model) + "</small></div>"
            + '<input type="text" readonly spellcheck="false" value="' + esc(k.key) + '" aria-label="' + esc(k.label) + ' key">'
            + '<button type="button" class="ghost small" data-do="copy" data-i="' + i + '">Copy</button></div>').join("")
          : '<p class="muted">This user has not saved a key yet.</p>')
        + '<div class="row end"><button type="button" class="ghost" data-do="hidekeys">Hide the keys</button></div>'
      : '<div class="setrow"><div><b>' + (u.keyCount ? u.keyCount + " saved" : "None saved yet") + "</b><small>" + (u.keyCount ? "The keys stay hidden until you ask for them." : "They add their own on their My account page.") + "</small></div>"
        + (u.keyCount ? '<button type="button" class="ghost small" data-do="keys">Show the keys</button>' : "") + "</div>")
    + "</section>"

    + (u.isAdmin ? "" : '<section class="usec danger"><div class="setrow"><div><b>Delete this account</b><small>Their saved keys are deleted. Their tests and reports stay and become yours.</small></div>'
      + '<button type="button" class="ghost danger" data-do="delete">Delete</button></div></section>')
    + "</div>";
}

function paintList() {
  if (!FILTERS.some(([id, , test]) => id === filter && users.some(test))) filter = "all";
  $("filters").hidden = users.length < 3;
  $("filters").innerHTML = FILTERS.filter(([id, , test]) => id === "all" || users.some(test)).map(([id, label, test]) =>
    '<button type="button" class="chip" data-filter="' + id + '" aria-pressed="' + (id === filter) + '">' + label + " <span>" + users.filter(test).length + "</span></button>").join("");
  const find = $("search").value.trim().toLowerCase();
  const wanted = FILTERS.find(x => x[0] === filter)[2];
  const shown = users.filter(u => wanted(u) && (!find || (u.name + " " + u.email).toLowerCase().includes(find)));
  $("users").innerHTML = shown.map(userRow).join("");
  $("noMatch").hidden = shown.length > 0 || !users.length;
  $("search").hidden = users.length < 6 && !find;
}
function paintDetail() {
  const u = users.find(x => x.id === selected);
  $("detail").innerHTML = u ? detailHtml(u) : '<p class="muted pick">Choose a user on the left to see and change their account.</p>';
  QAV.field($("editName"), QAV.name);
  QAV.field($("editEmail"), QAV.all(QAV.email, value => users.some(x => x.id !== selected && x.email.toLowerCase() === value.trim().toLowerCase()) ? "Another account already uses this email." : ""));
  QAV.field($("setPassword"), QAV.newPassword);
}
function paint() {
  const active = users.filter(u => u.active || u.isAdmin).length;
  const asked = users.filter(u => u.askedForPassword).length;
  const tile = (icon, label, value, kind = "") => '<div class="stat ' + kind + '"><span class="stat-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + ICONS[icon] + '</svg></span><div><span class="stat-value">' + value + '</span><span class="stat-label">' + label + "</span></div></div>";
  $("stats").innerHTML = tile("people", "Accounts", users.length) + tile("check", "Can sign in", active)
    + tile("play", "Tests run", users.reduce((sum, u) => sum + u.runCount, 0))
    + tile("key", "Asked for a new password", asked, asked ? "alert" : "");
  if (!users.some(u => u.id === selected)) { selected = users[0]?.id ?? null; shownKeys = null; }
  paintList();
  paintDetail();
}
QAV.field($("newName"), QAV.name);
QAV.field($("newEmail"), QAV.all(QAV.email, value => users.some(u => u.email.toLowerCase() === value.trim().toLowerCase()) ? "An account with this email already exists." : ""));
QAV.field($("newPassword"), QAV.newPassword);

async function loadUsers() {
  const data = await call("GET", "/api/admin/users");
  users = data.users;
  defaultPassword = data.defaultPassword || "";
  paint();
}
function note(id, text, kind = "good") { notes[id] = text ? { text, kind } : null; }

$("search").addEventListener("input", paintList);
$("filters").addEventListener("click", event => { const chip = event.target.closest("[data-filter]"); if (chip) { filter = chip.dataset.filter; paintList(); } });
// Choosing a user on the left shows their details on the right (below the list on a phone).
$("users").addEventListener("click", event => {
  const row = event.target.closest(".urow");
  if (!row) return;
  selected = Number(row.dataset.id);
  shownKeys = null;
  if (!$("userForm").hidden) { $("userForm").reset(); QAV.clear($("userForm")); showAdd(false); }
  paintList();
  paintDetail();
  if (matchMedia("(max-width: 900px)").matches) $("detail").scrollIntoView({ behavior: "smooth", block: "start" });
});

$("detail").addEventListener("click", async event => {
  const button = event.target.closest("button[data-do]");
  if (!button) return;
  const id = selected, u = users.find(x => x.id === id), action = button.dataset.do;
  try {
    if (action === "copy") { flash(button, await copyText(shownKeys[button.dataset.i].key) ? "Copied" : "Could not copy"); return; }
    if (action === "another") { $("setPassword").value = randomPassword(); QAV.run($("setPassword")); return; }
    if (action === "hidekeys") { shownKeys = null; paintDetail(); return; }
    if (action === "keys") { shownKeys = (await call("GET", "/api/admin/users/" + id + "/keys")).keys; paintDetail(); return; }
    button.disabled = true;
    if (action === "off" || action === "on") {
      await call("PATCH", "/api/admin/users/" + id, { active: action === "on" });
      note(id, action === "on" ? "They can sign in again." : "Switched off and signed out.");
    } else if (action === "localai") {
      const on = button.getAttribute("aria-checked") !== "true";
      await call("PATCH", "/api/admin/users/" + id, { localAi: on });
      note(id, on ? "They can now choose Ollama in their My account page, with no key." : "They can no longer use the AI on this computer.");
    } else if (action === "delete") {
      if (!confirm("Delete the account " + u.email + "? Their saved keys are deleted. Their tests and reports stay and become yours.")) { button.disabled = false; return; }
      await call("DELETE", "/api/admin/users/" + id);
      selected = null;
      say($("usersMsg"), u.email + " was deleted.");
    }
    await loadUsers();
  } catch (err) {
    note(id, err.message, "bad");
    paintDetail();
  }
});

$("detail").addEventListener("submit", async event => {
  event.preventDefault();
  const id = selected, u = users.find(x => x.id === id);
  if (!QAV.ok(event.target)) return;
  try {
    if (event.target.dataset.form === "edit") {
      const { user } = await call("PATCH", "/api/admin/users/" + id, { email: $("editEmail").value.trim(), name: $("editName").value.trim() });
      note(id, user.email !== u.email ? "Saved. They sign in with " + user.email + " from now on." : "Saved.");
    } else {
      const password = $("setPassword").value;
      await call("PATCH", "/api/admin/users/" + id, { password });
      note(id, "New password set: " + password);
    }
    await loadUsers();
  } catch (err) {
    note(id, err.message, "bad");
    say($("detail").querySelector("[data-note]"), err.message, "bad");
  }
});

// ---- add a user ----
function showAdd(on) {
  $("userForm").hidden = !on;
  $("addToggle").setAttribute("aria-expanded", String(on));
  $("addToggle").hidden = on;
  if (on) { if (!$("newPassword").value) $("newPassword").value = defaultPassword; $("newName").focus(); if (matchMedia("(max-width: 900px)").matches) $("userForm").scrollIntoView({ behavior: "smooth", block: "start" }); }
}
$("addToggle").addEventListener("click", () => showAdd(true));
$("addCancel").addEventListener("click", () => { $("userForm").reset(); QAV.clear($("userForm")); showAdd(false); });
$("makePassword").addEventListener("click", () => { $("newPassword").value = randomPassword(); QAV.run($("newPassword")); });

$("userForm").addEventListener("submit", async event => {
  event.preventDefault();
  if (!QAV.ok(event.target)) return;
  const email = $("newEmail").value.trim(), password = $("newPassword").value;
  try {
    const made = await call("POST", "/api/admin/users", { name: $("newName").value.trim(), email, password });
    if (made.user?.id) { selected = made.user.id; shownKeys = null; }
    event.target.reset();
    showAdd(false);
    say($("usersMsg"), "Account created. Give them this: email " + email + ", password " + password);
    await loadUsers();
  } catch (err) {
    say($("usersMsg"), err.message, "bad");
  }
});

// ---- start ----
call("GET", "/api/me").then(data => {
  if (!data.user.isAdmin) { location.replace("/"); return; }
  $("who").textContent = data.user.email;
  QATop.fill(data.user);
  return loadUsers();
}).catch(err => say($("usersMsg"), err.message, "bad"));
