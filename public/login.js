// Sign-in page. On the very first start it shows "Create the super admin account" instead.
try { const saved = localStorage.getItem("qa-theme"); if (saved === "dark" || saved === "light") document.documentElement.dataset.theme = saved; } catch {}

const $ = id => document.getElementById(id);
// /admin/login is the super admin's sign-in; /login is for the other users.
const ADMIN = location.pathname.startsWith("/admin");
const REGISTER = location.pathname === "/register";
const FORGOT = location.pathname.endsWith("/forgot");
const RESET = location.pathname === "/reset";
const signInAt = ADMIN ? "/admin/login" : "/login";
const home = user => user?.isAdmin ? "/admin" : "/";
try { localStorage.setItem("qa-area", ADMIN ? "admin" : "user"); } catch {}
if (ADMIN) {
  document.title = "Admin sign-in · Universal Website QA Agent";
  $("loginTitle").textContent = "Admin sign-in";
  $("loginHint").textContent = "For the super admin of this tool only.";
  $("adminBadge").hidden = false;
  $("userDoor").hidden = false;
}
// Every password box gets a Show / Hide button.
for (const input of document.querySelectorAll('input[type="password"]')) {
  const wrap = document.createElement("div");
  wrap.className = "pw";
  input.replaceWith(wrap);
  const button = document.createElement("button");
  button.type = "button"; button.className = "peek"; button.textContent = "Show";
  button.setAttribute("aria-label", "Show the password");
  button.addEventListener("click", () => {
    const hidden = input.type === "password";
    input.type = hidden ? "text" : "password";
    button.textContent = hidden ? "Hide" : "Show";
    button.setAttribute("aria-label", hidden ? "Hide the password" : "Show the password");
  });
  wrap.append(input, button);
}
const show = (node, text) => { node.textContent = text; node.hidden = !text; };

// What each field must hold. Checked next to the field when it is left, and all together when the form is sent.
{
  const { field, all, required, email, newPassword, same, name } = QAV;
  const again = id => all(required("Type the password once more."), same(id, "The two passwords are not the same."));
  field($("email"), email);
  field($("password"), required("Fill in your password."));
  field($("forgotEmail"), email);
  field($("resetPassword"), newPassword);
  field($("resetPassword2"), again("resetPassword"));
  field($("regName"), all(required("Fill in your name."), name));
  field($("regEmail"), email);
  field($("regPassword"), newPassword);
  field($("regPassword2"), again("regPassword"));
  field($("setupName"), name);
  field($("setupEmail"), email);
  field($("setupPassword"), newPassword);
  field($("setupPassword2"), again("setupPassword"));
}
const post = async (url, body) => {
  const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...(ADMIN ? { "X-QA-Area": "admin" } : {}) }, body: JSON.stringify(body) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "The tool did not answer. Try again.");
  return data;
};

fetch("/api/auth/state", { headers: ADMIN ? { "X-QA-Area": "admin" } : {} }).then(r => r.json()).then(state => {
  if (state.user) { location.replace(home(state.user)); return; }
  if (!state.setupNeeded) {
    for (const link of document.querySelectorAll(".backLink")) link.href = signInAt;
    if (RESET) { $("resetForm").hidden = false; $("resetPassword").focus(); return; }
    if (FORGOT) {
      $("forgotHint").textContent = state.mail
        ? "Fill in the email of your account. A link to set a new password is sent to it."
        : ADMIN ? "Fill in the email of the super admin account." : "Fill in the email of your account. The super admin is told and gives you a new password.";
      $("forgotForm").hidden = false; $("forgotEmail").focus();
      return;
    }
    $("forgotLink").href = ADMIN ? "/admin/forgot" : "/forgot";
    if (REGISTER && state.registration) { $("registerForm").hidden = false; $("regName").focus(); return; }
    if (REGISTER) { location.replace("/login"); return; } // creating your own account is switched off
    $("loginForm").hidden = false;
    $("registerHint").hidden = ADMIN || !state.registration;
    $("email").focus();
    return;
  }
  if (!ADMIN) { location.replace("/admin/login"); return; } // the first account is created on the admin address
  if (state.setupHere) { $("setupForm").hidden = false; $("setupName").focus(); }
  else $("setupElsewhere").hidden = false;
}).catch(() => { $("loginForm").hidden = false; show($("loginError"), "The tool does not answer. Is it running?"); });

$("loginForm").addEventListener("submit", async event => {
  event.preventDefault();
  show($("loginError"), "");
  if (!QAV.ok(event.target)) return;
  $("loginButton").disabled = true;
  try {
    const { user } = await post("/api/auth/login", { email: $("email").value.trim(), password: $("password").value, area: ADMIN ? "admin" : "user" });
    location.replace(await firstPage(user));
  } catch (err) {
    show($("loginError"), err.message);
    $("password").select();
  } finally {
    $("loginButton").disabled = false;
  }
});

// A user without a saved AI key cannot start a test, so they land on "My account" first.
async function firstPage(user) {
  if (user.isAdmin) return "/admin";
  const health = await fetch("/api/health").then(r => r.json()).catch(() => null);
  return health && health.aiConfigured === false ? "/account.html" : "/";
}

$("forgotForm").addEventListener("submit", async event => {
  event.preventDefault();
  show($("forgotError"), "");
  if (!QAV.ok(event.target)) return;
  $("forgotButton").disabled = true;
  try {
    const { via } = await post("/api/auth/forgot", { email: $("forgotEmail").value.trim(), area: ADMIN ? "admin" : "user" });
    $("forgotForm").hidden = true;
    $("forgotDoneTitle").textContent = via === "email" ? "Check your email" : "Your request was noted";
    $("forgotDoneText").textContent = via === "email"
      ? "If an account has this email, a link to set a new password was sent to it. The link works for one hour. Look in the spam folder too."
      : ADMIN ? "This tool has no email set up, so no link can be sent. On the computer the tool runs on, open a terminal in the tool's folder and run:  npm run reset-password -- your@email  It prints a new password."
        : "This tool has no email set up, so no link can be sent. If an account has this email, the super admin now sees your request and will give you a new password.";
    $("forgotDone").hidden = false;
  } catch (err) {
    show($("forgotError"), err.message);
  } finally {
    $("forgotButton").disabled = false;
  }
});

$("resetForm").addEventListener("submit", async event => {
  event.preventDefault();
  show($("resetError"), "");
  if (!QAV.ok(event.target)) return;
  $("resetButton").disabled = true;
  try {
    const done = await post("/api/auth/reset", { token: new URLSearchParams(location.search).get("token") || "", password: $("resetPassword").value });
    $("resetForm").hidden = true;
    $("resetSignIn").href = done.isAdmin ? "/admin/login" : "/login";
    $("resetDone").hidden = false;
  } catch (err) {
    show($("resetError"), err.message);
  } finally {
    $("resetButton").disabled = false;
  }
});

$("registerForm").addEventListener("submit", async event => {
  event.preventDefault();
  show($("regError"), "");
  if (!QAV.ok(event.target)) return;
  $("regButton").disabled = true;
  try {
    const made = await post("/api/auth/register", { name: $("regName").value.trim(), email: $("regEmail").value.trim(), password: $("regPassword").value });
    if (made.waiting) { $("registerForm").hidden = true; $("registerDone").hidden = false; return; }
    location.replace("/account.html"); // the AI key comes next
  } catch (err) {
    show($("regError"), err.message);
  } finally {
    $("regButton").disabled = false;
  }
});

$("setupForm").addEventListener("submit", async event => {
  event.preventDefault();
  show($("setupError"), "");
  if (!QAV.ok(event.target)) return;
  $("setupButton").disabled = true;
  try {
    await post("/api/auth/setup", { name: $("setupName").value.trim(), email: $("setupEmail").value.trim(), password: $("setupPassword").value });
    location.replace("/admin"); // next: add the users (your own AI keys are under My account)
  } catch (err) {
    show($("setupError"), err.message);
  } finally {
    $("setupButton").disabled = false;
  }
});
