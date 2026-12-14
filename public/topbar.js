// The top bar of My account and Admin: the same bar as the testing page, so nothing moves when you change page.
(() => {
  const $ = id => document.getElementById(id);
  const ADMIN_AREA = location.pathname.startsWith("/admin");
  const TESTING = ADMIN_AREA ? "/admin/testing" : "/";
  const signIn = ADMIN_AREA ? "/admin/login" : "/login";

  // light or dark
  const SUN = '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>';
  const MOON = '<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/>';
  function paintTheme() {
    const dark = (document.documentElement.dataset.theme || (matchMedia("(prefers-color-scheme:dark)").matches ? "dark" : "light")) === "dark";
    const label = "Switch to " + (dark ? "light" : "dark") + " theme";
    $("themeToggle").setAttribute("aria-label", label); $("themeToggle").title = label;
    $("themeToggle").innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (dark ? SUN : MOON) + "</svg>";
    return dark;
  }
  paintTheme();
  $("themeToggle").addEventListener("click", () => {
    const next = paintTheme() ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem("qa-theme", next); } catch {}
    paintTheme();
  });

  for (const id of ["homeLink", "backLink"]) $(id).href = TESTING;

  // the account menu
  const menu = $("userMenu");
  $("menuAccount").href = ADMIN_AREA ? "/admin/account" : "/account.html";
  document.addEventListener("click", event => { if (menu.open && !menu.contains(event.target)) menu.open = false; });
  document.addEventListener("keydown", event => { if (event.key === "Escape" && menu.open) { menu.open = false; menu.querySelector("summary").focus(); } });
  $("logout").addEventListener("click", async () => {
    await fetch("/api/auth/logout", { method: "POST", headers: ADMIN_AREA ? { "X-QA-Area": "admin" } : {} }).catch(() => {});
    location.replace(signIn);
  });

  // Called by the page once it knows who is signed in.
  window.QATop = {
    fill(user) {
      $("userInitial").textContent = (user.name || user.email).trim().charAt(0).toUpperCase();
      $("userName").textContent = user.name || user.email;
      $("menuName").textContent = (user.name || user.email) + (user.isAdmin ? " (super admin)" : "");
      $("menuEmail").textContent = user.email;
      $("menuAdmin").hidden = !user.isAdmin;
    }
  };
})();
