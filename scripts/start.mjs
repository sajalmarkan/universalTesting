// Starts the server and restarts it when a file under src, .env or package.json is really changed (saved).
//
// Node's own --watch-path is not used any more. On Windows it restarts the server when a watched file is only READ:
// Windows then updates the file's "last opened" time, and Node takes that for a change. A search in the editor, a virus
// scan or opening .env was enough to restart the server in the middle of a test, and the test and its report were lost.
// Here a file counts as changed only when its saved time or its size is different, and a restart never interrupts a
// test: it waits until the test has ended.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const WATCHED = ["src", ".env", "package.json"];
if (!fs.existsSync(".env")) {
  console.warn("No .env file was found, so the tool runs with its usual settings. To change a setting, copy .env.example to .env. AI keys are not kept there: every user saves their own on the My account page.");
}
// Already running (started earlier, by the desktop shortcut or in another terminal)? Say so and stop here. Without this
// the second copy cannot take the port.
const envPort = fs.existsSync(".env") ? (fs.readFileSync(".env", "utf8").match(/^\s*PORT\s*=\s*["']?(\d+)/m) || [])[1] : "";
const port = Number(process.env.PORT || envPort || 3100);
const health = () => fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2000) }).then(answer => answer.json());
// Asked up to three times: a copy that is restarting itself right now (a file was just saved) answers a moment later.
const isOurs = () => health().then(h => h?.ok === true && "aiProvider" in h).catch(err => err?.cause?.code === "ECONNREFUSED" ? null : false);
let alreadyRunning = await isOurs();
for (let i = 0; i < 2 && alreadyRunning === false; i++) { await new Promise(resolve => setTimeout(resolve, 1500)); alreadyRunning = await isOurs(); }
if (alreadyRunning) {
  console.log(`
The QA Agent is already running. Open it here: http://127.0.0.1:${port}
You do not need to start it again. To stop it, close the window (or press Ctrl+C in the terminal) where it runs.
`);
  process.exit(0);
}

/** Saved time and size of every watched file. Reading a file changes neither, so reading never looks like a change. */
function snapshot() {
  const seen = new Map();
  const add = file => {
    let stat;
    try { stat = fs.statSync(file); } catch { return; }
    if (stat.isDirectory()) {
      let names = [];
      try { names = fs.readdirSync(file); } catch {}
      for (const name of names) add(path.join(file, name));
    } else {
      seen.set(file, `${stat.mtimeMs}:${stat.size}`);
    }
  };
  for (const item of WATCHED) add(item);
  return seen;
}

/** Names of the files that differ between two snapshots (changed, new or removed). */
function changedFiles(before, after) {
  const names = [];
  for (const [file, mark] of after) if (before.get(file) !== mark) names.push(file);
  for (const file of before.keys()) if (!after.has(file)) names.push(file);
  return names;
}

let child = null;
let known = snapshot();
let pending = [];        // files changed since the server was started
let waitingSaid = false; // "waiting for the test to end" is said once, not every few seconds
let restarting = false;
let stopping = false;
let crashed = false;     // the server stopped with an error: it starts again when a file is saved

function start() {
  crashed = false;
  const mine = spawn(process.execPath, ["src/server.js"], { stdio: "inherit" });
  child = mine;
  mine.on("exit", code => {
    if (child !== mine) return; // an older copy that was stopped for a restart
    child = null;
    if (stopping || restarting) return;
    if (!code) process.exit(0);
    crashed = true;
    console.error(`\nThe QA Agent stopped with an error (see above). It starts again when a file under src, .env or package.json is saved. Press Ctrl+C to quit.`);
  });
}

/** True while a test or review is running. A server that does not answer is not busy. */
const busy = () => health().then(h => h?.busy === true).catch(() => false);

async function restartWhenFree() {
  if (restarting || stopping || !pending.length) return;
  restarting = true;
  try {
    if (child && await busy()) {
      if (!waitingSaid) console.log(`\nChanged: ${pending.join(", ")}. A test is running, so the QA Agent is NOT restarted now. It restarts when the test has ended.`);
      waitingSaid = true;
      return;
    }
    console.log(`\nChanged: ${pending.join(", ")}. Restarting the QA Agent...`);
    pending = [];
    waitingSaid = false;
    const old = child;
    if (old) {
      const gone = new Promise(resolve => old.once("exit", resolve));
      old.kill();
      await gone;
    }
    start();
  } finally {
    restarting = false;
  }
}

start();
setInterval(() => {
  const now = snapshot();
  const changed = changedFiles(known, now);
  known = now;
  for (const file of changed) if (!pending.includes(file)) pending.push(file);
  // After a crash the server is started again only by a new save, not by the save that crashed it.
  if (crashed && !changed.length) return;
  restartWhenFree();
}, 1000);

for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => {
  stopping = true;
  if (child) child.kill(signal);
  process.exit(0);
});
