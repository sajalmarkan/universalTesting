// The testing page has three views: "New test" (the form), "Result" (what the run is doing, then its bugs) and
// "Previous runs". This file only shows and hides them; the form, the run and the lists are still made by app.js.
(() => {
  const $ = sel => document.querySelector(sel);
  const PANES = ["new", "result", "history"];
  const runbar = $(".runbar"), home = runbar.parentElement, dock = $("#runDock");
  const stop = $("#stop"), history = $("#history"), find = $("#histFind");

  function show(name, remember = true) {
    if (!PANES.includes(name)) name = "new";
    document.body.dataset.pane = name;
    for (const tab of document.querySelectorAll("[data-pane-tab]")) {
      const on = tab.dataset.paneTab === name;
      tab.setAttribute("aria-selected", String(on));
      tab.tabIndex = on ? 0 : -1;
    }
    // What the run is doing, and the Stop button, follow the reader to the Result view.
    (name === "result" ? dock : home).append(runbar);
    if (remember) { try { sessionStorage.setItem("qa-pane", name); } catch {} }
  }
  $(".views").addEventListener("click", event => { const tab = event.target.closest("[data-pane-tab]"); if (tab) show(tab.dataset.paneTab); });
  $(".views").addEventListener("keydown", event => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    const next = PANES[(PANES.indexOf(document.body.dataset.pane) + step + PANES.length) % PANES.length];
    show(next); $('[data-pane-tab="' + next + '"]').focus();
  });
  // Choosing what to test, or "Start a new test", leads to the form. "View" on an earlier run leads to its result.
  document.addEventListener("click", event => {
    if (event.target.closest(".kind, [data-go-new]")) show("new");
    else if (event.target.closest("#history [data-view]")) { show("result"); scrollTo({ top: 0 }); }
  });

  // A run that starts opens the Result view by itself; its tab shows a moving dot until the run ends.
  const running = () => !stop.hidden;
  function paintRunning() {
    $('[data-pane-tab="result"]').classList.toggle("live", running());
    document.body.classList.toggle("run-live", running());
  }
  let wasRunning = running();
  new MutationObserver(() => {
    if (running() && !wasRunning) { show("result"); scrollTo({ top: 0 }); }
    wasRunning = running();
    paintRunning();
  }).observe(stop, { attributes: true, attributeFilter: ["hidden"] });

  // Previous runs: how many there are, and the search box and the three filters above the list.
  let only = "all";
  function filterRuns() {
    const rows = [...history.querySelectorAll(".run")];
    const words = find.value.trim().toLowerCase();
    let shown = 0;
    for (const row of rows) {
      const failed = !!row.querySelector(".tag.failed, .tag.blocked");
      const ok = (only === "all" || (only === "failed") === failed) && (!words || row.textContent.toLowerCase().includes(words));
      row.hidden = !ok;
      if (ok) shown++;
    }
    const badge = $("#histCount");
    badge.textContent = rows.length; badge.hidden = !rows.length;
    $(".hist-tools").hidden = rows.length < 4;
    $("#histNone").hidden = !rows.length || shown > 0;
  }
  new MutationObserver(filterRuns).observe(history, { childList: true, subtree: true });
  find.addEventListener("input", filterRuns);
  $("#histOnly").addEventListener("click", event => {
    const chip = event.target.closest("[data-only]");
    if (!chip) return;
    only = chip.dataset.only;
    for (const c of $("#histOnly").children) c.setAttribute("aria-pressed", String(c === chip));
    filterRuns();
  });

  let first = "new";
  try { first = sessionStorage.getItem("qa-pane") || "new"; } catch {}
  show(running() ? "result" : first, false);
  paintRunning();
  filterRuns();
})();
