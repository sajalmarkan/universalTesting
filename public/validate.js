// Field checks shared by the sign-in, My account and Admin pages. The server checks everything again; this only
// tells the person sooner, next to the field, in plain words.
(() => {
  const rules = new WeakMap();

  function show(input, message) {
    const anchor = input.closest(".pw, .inline") || input;
    let node = [...anchor.parentElement.children].find(n => n.classList.contains("field-error") && n.dataset.for === input.id);
    if (!message) { node?.remove(); input.removeAttribute("aria-invalid"); return; }
    if (!node) {
      node = document.createElement("p");
      node.className = "field-error"; node.dataset.for = input.id; node.id = "err-" + input.id;
      node.setAttribute("role", "alert");
      anchor.after(node);
    }
    node.textContent = message;
    input.setAttribute("aria-invalid", "true");
    input.setAttribute("aria-errormessage", node.id);
  }

  // true when the field is fine. A field that is not on screen or is switched off is not checked.
  function run(input) {
    const rule = rules.get(input);
    if (!rule) return true;
    const message = input.disabled || !input.getClientRects().length ? "" : rule(input.value, input) || ""; // not on screen (another step, a closed panel): not checked
    show(input, message);
    return !message;
  }

  // Checked when the person leaves the field (an empty one only when the form is sent), and again while they correct it.
  function field(input, rule) {
    if (!input) return;
    const fresh = !rules.has(input);
    rules.set(input, rule);
    if (!fresh) return;
    input.addEventListener("blur", () => { if (input.value !== "") run(input); });
    input.addEventListener("input", () => { if (input.getAttribute("aria-invalid") === "true") run(input); });
    input.addEventListener("change", () => { if (input.getAttribute("aria-invalid") === "true") run(input); });
  }

  // Checks every field inside; the first wrong one gets the cursor.
  function ok(scope) {
    let first = null;
    for (const input of scope.querySelectorAll("input, select, textarea")) if (!run(input) && !first) first = input;
    first?.focus();
    return !first;
  }
  function clear(scope) { for (const input of scope.querySelectorAll("[aria-invalid]")) show(input, ""); }

  const all = (...list) => (value, input) => { for (const rule of list) { const message = rule(value, input); if (message) return message; } return ""; };
  const required = message => value => String(value).trim() ? "" : message;
  const max = (n, what) => value => String(value).trim().length > n ? what + " can have at most " + n + " characters (now " + String(value).trim().length + ")." : "";
  const email = all(required("Fill in the email."), value => {
    const v = value.trim();
    if (/\s/.test(v)) return "An email address has no spaces.";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v)) return "This is not a valid email address. It looks like name@example.com.";
    return v.length > 190 ? "The email can have at most 190 characters." : "";
  });
  const newPassword = all(required("Fill in a password."), value =>
    value.length < 10 ? "The password needs at least 10 characters (now " + value.length + ")."
      : value.length > 200 ? "The password can have at most 200 characters." : "");
  const same = (otherId, message) => value => value === document.getElementById(otherId).value ? "" : message;
  const name = max(120, "The name");
  const model = value => {
    const v = value.trim();
    if (v && !/^[\w./:@-]+$/.test(v)) return "A model name has only letters, digits and . / : - _ @ (no spaces).";
    return v.length > 120 ? "A model name can have at most 120 characters." : "";
  };

  window.QAV = { field, run, ok, clear, show, all, required, max, email, newPassword, same, name, model };
})();
