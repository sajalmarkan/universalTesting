// Runs a branch's own checks the way a tester would: install the packages, then the project's lint, type check,
// build and unit tests. Everything runs in a TEMPORARY COPY (a git worktree in the system temp folder), so the
// tester's folder, branch, node_modules and uncommitted work are never touched. The copy is deleted afterwards.
// The checks run with a clean environment: none of this tool's keys (.env) are passed to the project's code.
import { spawn, execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const NO_HOOKS = path.join(os.tmpdir(), "qa-agent-no-hooks"); // a folder that does not exist: git runs no hooks
const exec = (cmd, args, opts = {}) => new Promise(resolve => execFile(cmd, args, { maxBuffer: 64 * 1024 * 1024, windowsHide: true, timeout: 300000, ...opts }, (err, stdout, stderr) => resolve({ ok: !err, stdout: String(stdout || ""), stderr: String(stderr || "") })));
export const gitIn = (dir, args, opts = {}) => exec("git", ["-C", dir, "-c", `core.hooksPath=${NO_HOOKS}`, ...args], { ...opts, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
const exists = p => fs.access(p).then(() => true, () => false);
const duration = ms => ms < 60000 ? `${Math.round(ms / 1000)} seconds` : `${Math.round(ms / 60000)} minutes`;

const stepMs = () => Number(process.env.TEST_STEP_TIMEOUT_MS || 10 * 60000);
const installMs = () => Number(process.env.TEST_INSTALL_TIMEOUT_MS || 15 * 60000);

// Only what programs need to run. Keys, tokens and this tool's settings are left out on purpose.
const KEEP_ENV = /^(path|pathext|systemroot|systemdrive|windir|comspec|temp|tmp|tmpdir|home|homedrive|homepath|userprofile|username|user|logname|shell|appdata|localappdata|programdata|programfiles|programfiles\(x86\)|programw6432|commonprogramfiles|commonprogramfiles\(x86\)|commonprogramw6432|allusersprofile|public|number_of_processors|processor_\w+|os|lang|lc_\w+|tz|nvm_\w+|node_extra_ca_certs|https?_proxy|no_proxy|npm_config_registry|npm_config_cache|xdg_\w+)$/i;
export function safeEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (KEEP_ENV.test(k)) env[k] = v;
  return { ...env, CI: "true", NODE_ENV: "test", FORCE_COLOR: "0", NO_COLOR: "1", npm_config_update_notifier: "false", npm_config_fund: "false", ...extra };
}

/** KEY=VALUE lines of a settings file the tester chose for the tests (for example a test database address). */
export async function readEnvFile(file) {
  if (!file) return {};
  const text = await fs.readFile(file, "utf8").catch(() => { throw new Error(`The settings file for the tests could not be read: ${file}`); });
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][\w.]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  return out;
}

export function killTree(child) {
  if (!child.pid) return;
  if (process.platform === "win32") execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }, () => {});
  else { try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} } }
}

/** Runs one program, keeps the end of its output, stops it on a timeout or when the tester presses Stop. */
export function runStep(cmd, args, { cwd, env, timeoutMs = stepMs(), shouldStop } = {}) {
  return new Promise(resolve => {
    const started = Date.now();
    let out = "", timedOut = false, stopped = false, finished = false;
    const child = spawn(cmd, args, { cwd, env, windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
    const keep = d => { out += d; if (out.length > 400000) out = out.slice(-300000); };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    const poll = setInterval(() => { if (!stopped && shouldStop?.()) { stopped = true; killTree(child); } }, 500);
    const done = code => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearInterval(poll);
      resolve({ code, out, timedOut, stopped, ms: Date.now() - started });
    };
    child.on("error", err => { keep(`\n${err.message}\n`); done(-1); });
    child.on("close", code => done(code ?? -1));
  });
}

export function npmCli() {
  const near = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  const unix = path.join(path.dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
  return { near, unix };
}
export async function npmPath() {
  const { near, unix } = npmCli();
  return (await exists(near)) ? near : unix;
}

const ANSI = /\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07]*\x07/g;
/** Output made readable and safe: no colour codes, no secrets, no values from the tester's settings file. */
export function tidy(text, { mask = t => t, hide = [] } = {}) {
  let t = String(text || "").replace(ANSI, "").replace(/\r(?!\n)/g, "\n");
  for (const v of hide) if (v && String(v).length >= 4) t = t.split(String(v)).join("****");
  return mask(t);
}
const tail = (text, lines = 60) => text.split(/\r?\n/).filter(l => l.trim()).slice(-lines).join("\n");

// ---------- the temporary copy ----------

/**
 * A temporary copy of the code to run: a git worktree of `ref` (plus the uncommitted work when `overlay` is on),
 * or a plain copy of a folder that is not a git repository. Call cleanup() when done.
 */
export async function prepareCopy({ root, isGit, ref = "HEAD", overlay = false, log }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qa-copy-"));
  let worktree = false;
  const cleanup = async () => {
    if (worktree) await gitIn(root, ["worktree", "remove", "--force", dir]);
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 }).catch(err => log?.(`Could not delete the temporary copy ${dir}: ${err.message}`));
    if (worktree) await gitIn(root, ["worktree", "prune"]);
  };
  try {
    if (isGit) {
      const r = await gitIn(root, ["worktree", "add", "--detach", "--force", dir, ref], { timeout: 600000 });
      if (!r.ok) throw new Error(`git could not make a temporary copy of ${ref}: ${(r.stderr.trim().split("\n").pop() || "").slice(0, 200)}`);
      worktree = true;
      if (overlay) {
        // The work that is not committed yet: changed, staged, new and deleted files, exactly as they are on disk.
        const z = s => s.split("\0").filter(Boolean);
        const deleted = new Set(z((await gitIn(root, ["-c", "core.quotepath=off", "diff", "--name-only", "-z", "--diff-filter=D", "HEAD"])).stdout));
        const changed = [
          ...z((await gitIn(root, ["-c", "core.quotepath=off", "diff", "--name-only", "-z", "--diff-filter=d", "HEAD"])).stdout),
          ...z((await gitIn(root, ["-c", "core.quotepath=off", "ls-files", "-z", "--others", "--exclude-standard"])).stdout)
        ];
        for (const rel of deleted) await fs.rm(path.join(dir, rel), { force: true });
        for (const rel of changed) {
          const to = path.join(dir, rel);
          await fs.mkdir(path.dirname(to), { recursive: true });
          await fs.copyFile(path.join(root, rel), to).catch(() => {});
        }
      }
    } else {
      await fs.cp(root, dir, { recursive: true, filter: src => { const rel = path.relative(root, src); return !rel || !/(^|[\\/])(node_modules|\.git)([\\/]|$)/.test(rel); } });
    }
  } catch (err) {
    await cleanup();
    throw err;
  }
  return { dir, cleanup };
}

// ---------- reading test output ----------

/** Passed / failed counts and the names of failing tests, from the output of jest, vitest, mocha or node:test. */
export function readTestOutput(out) {
  const res = { passed: null, failed: null, failures: [] };
  const num = (line, re) => { const m = line.match(re); return m ? Number(m[1]) : 0; };
  const summary = [...out.matchAll(/^\s*Tests?:?\s+[^\n]*\d+\s+(?:passed|failed)[^\n]*$/gm)].pop()?.[0]; // jest "Tests: 1 failed, 4 passed", vitest "Tests  1 failed | 4 passed (5)"
  if (summary) {
    res.passed = num(summary, /(\d+)\s+passed/);
    res.failed = num(summary, /(\d+)\s+failed/);
  } else if (/\d+\s+passing/.test(out)) { // mocha
    res.passed = Number([...out.matchAll(/(\d+)\s+passing/g)].pop()[1]);
    res.failed = Number([...out.matchAll(/(\d+)\s+failing/g)].pop()?.[1] || 0);
  } else if (/^[#ℹ]\s+pass\s+\d+/m.test(out)) { // node --test
    res.passed = Number([...out.matchAll(/^[#ℹ]\s+pass\s+(\d+)/gm)].pop()[1]);
    res.failed = Number([...out.matchAll(/^[#ℹ]\s+fail\s+(\d+)/gm)].pop()?.[1] || 0);
  }
  const names = new Set();
  for (const re of [/^\s*●\s+(?!Console)(.+?)\s*$/gm, /^\s*(?:×|✗|✕)\s+(.+?)\s*(?:\d+ms)?$/gm, /^\s*FAIL\s+(.+?)\s*$/gm, /^\s+\d+\)\s+(.+?)\s*:?\s*$/gm, /^not ok \d+ - (.+?)\s*$/gm, /^\s*✖\s+(.+?)\s*\(\d/gm]) {
    for (const m of out.matchAll(re)) { if (names.size < 15) names.add(m[1].slice(0, 200)); }
  }
  res.failures = [...names];
  return res;
}

/** The failure part of a test output: from the first failure marker on, or the end of the output. */
function failureExcerpt(out) {
  const at = out.search(/^\s*(●\s+(?!Console)|FAIL\s|×\s|✕\s|\s*1\)\s|not ok \d|✖\s)/m);
  const part = at >= 0 ? out.slice(at) : out;
  return part.split(/\r?\n/).filter(l => l.trim()).slice(0, 45).join("\n").slice(0, 5000);
}

// ---------- the checks ----------

/**
 * Install the packages, then run the project's lint, type check, build and unit tests in the copy.
 * @returns {{ steps, findings, tests, coverage, notes, installed }}
 */
export async function runProjectChecks(copyDir, { changedFiles = [], diffScope = true, envExtra = {}, hide = [], mask, onStatus, shouldStop, log = () => {}, installOnly = false }) {
  const steps = [], findings = [], notes = [];
  const out = text => tidy(text, { mask, hide });
  const pkg = JSON.parse(await fs.readFile(path.join(copyDir, "package.json"), "utf8").catch(() => "null") || "null");
  if (!pkg) {
    notes.push("Running the project's own checks is supported for Node.js projects (with a package.json) so far; this project has none in its root folder.");
    return { steps, findings, tests: null, coverage: null, notes, installed: false };
  }
  const npm = await npmPath();
  const node = process.execPath;
  const scripts = pkg.scripts || {};

  // 1. Install
  const lock = (await exists(path.join(copyDir, "package-lock.json"))) || (await exists(path.join(copyDir, "npm-shrinkwrap.json")));
  if (!lock && ((await exists(path.join(copyDir, "yarn.lock"))) || (await exists(path.join(copyDir, "pnpm-lock.yaml"))))) notes.push("The project uses yarn or pnpm; the packages were installed with npm, so versions can differ slightly from the developer's.");
  onStatus?.("Installing the project's packages in a temporary copy (this can take a few minutes)…");
  const installArgs = [npm, lock ? "ci" : "install", ...(lock ? [] : ["--no-package-lock"]), "--no-audit", "--no-fund", "--loglevel=error"];
  const inst = await runStep(node, installArgs, { cwd: copyDir, env: safeEnv({ NODE_ENV: "development", ...envExtra }), timeoutMs: installMs(), shouldStop });
  const instStep = { name: "Install packages", command: `npm ${installArgs.slice(1).join(" ")}`, ms: inst.ms, status: inst.stopped ? "stopped" : inst.timedOut ? "timeout" : inst.code === 0 ? "passed" : "failed", summary: "", output: tail(out(inst.out), 40) };
  instStep.summary = instStep.status === "passed" ? "Packages installed." : instStep.status === "timeout" ? `Did not finish within ${duration(installMs())}.` : instStep.status === "stopped" ? "Stopped." : "The packages could not be installed.";
  steps.push(instStep);
  if (instStep.status !== "passed") {
    if (instStep.status !== "stopped") findings.push({ source: "Test run", sev: "High", owasp: "Build / setup", title: lock ? "The packages cannot be installed (npm ci fails)" : "The packages cannot be installed", file: "package.json", line: 0, code: tail(out(inst.out), 25), why: "Nobody can run or deploy this branch until its packages install. Often package.json and package-lock.json do not match, or a package version does not exist.", fix: "Run npm install on the branch, commit the updated package-lock.json, and check the error above." });
    return { steps, findings, tests: null, coverage: null, notes, installed: false };
  }
  if (installOnly) return { steps, findings, tests: null, coverage: null, notes, installed: true };

  // 2. The project's own scripts
  const pick = (...names) => names.find(n => typeof scripts[n] === "string" && scripts[n].trim());
  const plan = [];
  const lint = pick("lint", "lint:check", "eslint");
  if (lint) plan.push({ kind: "lint", name: "Lint", script: lint });
  const types = pick("typecheck", "type-check", "check-types", "types", "tsc", "check:types");
  if (types) plan.push({ kind: "types", name: "Type check", script: types });
  else if ((await exists(path.join(copyDir, "tsconfig.json"))) && (await exists(path.join(copyDir, "node_modules", "typescript", "bin", "tsc")))) plan.push({ kind: "types", name: "Type check", direct: [path.join(copyDir, "node_modules", "typescript", "bin", "tsc"), "--noEmit", "-p", "."] });
  const build = pick("build");
  if (build) plan.push({ kind: "build", name: "Build", script: build });
  let test = pick("test", "test:unit", "unit", "test:ci");
  if (test && /no test specified/i.test(scripts[test])) test = null;
  if (test) plan.push({ kind: "test", name: "Unit tests", script: test, jest: /\bjest\b/.test(scripts[test]) });

  let tests = null, coverage = null;
  for (const p of plan) {
    if (shouldStop?.()) { notes.push("You stopped the run before every check had run."); break; }
    onStatus?.(`Running the project's ${p.name.toLowerCase()} (${p.script ? `npm run ${p.script}` : "tsc --noEmit"})…`);
    const args = p.direct ? p.direct : [npm, "run", p.script, ...(p.jest ? ["--", "--ci", "--coverage", "--coverageReporters=json-summary", "--coverageReporters=text-summary"] : [])];
    const env = safeEnv({ NODE_ENV: p.kind === "build" ? "production" : "test", ...envExtra });
    const r = await runStep(node, args, { cwd: copyDir, env, shouldStop });
    const text = out(r.out);
    const step = { name: p.name, command: p.script ? `npm run ${p.script}${p.jest ? " -- --coverage" : ""}` : "tsc --noEmit", ms: r.ms, status: r.stopped ? "stopped" : r.timedOut ? "timeout" : r.code === 0 ? "passed" : "failed", summary: "", output: tail(text, 40) };
    if (p.kind === "test") {
      tests = readTestOutput(text);
      step.summary = tests.passed !== null ? `${tests.passed} passed, ${tests.failed} failed.` : step.status === "passed" ? "Finished without errors." : "";
      if (p.jest) {
        const cov = JSON.parse(await fs.readFile(path.join(copyDir, "coverage", "coverage-summary.json"), "utf8").catch(() => "null") || "null");
        if (cov?.total?.lines) {
          coverage = { lines: cov.total.lines.pct, files: [] };
          for (const rel of changedFiles) {
            const key = Object.keys(cov).find(k => k.replace(/\\/g, "/").endsWith("/" + rel));
            if (key) coverage.files.push({ file: rel, lines: cov[key].lines.pct });
          }
          step.summary += ` Line coverage ${coverage.lines}%.`;
        }
      }
    }
    if (!step.summary) step.summary = step.status === "passed" ? "No errors." : step.status === "timeout" ? `Did not finish within ${duration(stepMs())}.` : step.status === "stopped" ? "Stopped." : "Reported errors.";
    steps.push(step);
    if (step.status === "passed" || step.status === "stopped") continue;
    const excerpt = p.kind === "test" ? failureExcerpt(text) : tail(text, 35);
    if (step.status === "timeout") {
      findings.push({ source: "Test run", sev: "Medium", owasp: p.kind === "test" ? "Functional (unit tests)" : "Build / setup", title: `${p.name} did not finish within ${duration(stepMs())}`, file: "package.json", line: 0, code: tail(text, 25), why: p.kind === "test" ? "The tests hang. Usually a test waits for a database, a server or a timer that never answers, or the test runner was started in watch mode." : "The step hangs, so this branch cannot be checked or deployed automatically.", fix: "Run the same command on the branch and see where it stops; give tests what they need (a test settings file) or mock the outside service." });
      continue;
    }
    if (p.kind === "test") {
      const n = tests?.failed || null;
      findings.push({ source: "Test run", sev: "High", owasp: "Functional (unit tests)", title: n ? `${n} unit test${n === 1 ? " fails" : "s fail"} on this branch` : "The unit tests fail on this branch", file: "package.json", line: 0, code: [tests?.failures?.length ? "Failing:\n" + tests.failures.map(f => "- " + f).join("\n") + "\n" : "", excerpt].join("\n").trim(), why: "The project's own tests fail, so either the change broke existing behaviour or the tests were not updated with it. If a test needs a database or another service, this may also be a missing test setting.", fix: "Run the tests on the branch, fix the code or update the tests, and check whether the same tests also fail on the branch it was made from." });
    } else if (p.kind === "build") {
      findings.push({ source: "Test run", sev: "High", owasp: "Build / setup", title: "The project does not build on this branch", file: "package.json", line: 0, code: excerpt, why: "A branch that does not build cannot be deployed or tested on a server.", fix: "Run npm run build on the branch and fix the errors shown." });
    } else if (p.kind === "types") {
      const count = (text.match(/error TS\d+/g) || []).length;
      findings.push({ source: "Test run", sev: "High", owasp: "Code quality (types)", title: count ? `${count} type error${count === 1 ? "" : "s"} on this branch` : "Type check fails on this branch", file: "tsconfig.json", line: 0, code: excerpt, why: "Type errors are usually real bugs: a value of the wrong kind is passed, or a field that may be missing is used.", fix: "Fix each error shown (file and line are in the output)." });
    } else {
      const count = Number((text.match(/(\d+)\s+problems?\s+\((\d+)\s+errors?/) || [])[2] || 0);
      findings.push({ source: "Test run", sev: "Medium", owasp: "Code quality (lint)", title: count ? `Lint reports ${count} error${count === 1 ? "" : "s"}` : "Lint reports errors", file: "package.json", line: 0, code: excerpt, why: "Lint errors often point at unused or undefined variables, missing awaits and similar mistakes, and usually block the CI pipeline.", fix: `Run npm run ${p.script} on the branch and fix the errors.` });
    }
  }

  // 3. What a tester would flag about the tests themselves
  const isTest = f => /(^|\/)(__tests__|tests?|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$/i.test(f);
  const isSource = f => /\.(m?js|cjs|jsx|ts|tsx|vue|svelte)$/i.test(f) && !isTest(f) && !/(^|\/)[^/]*\.config\.[cm]?[jt]s$|(^|\/)(scripts|migrations|seeders?)\//i.test(f);
  if (!test) {
    findings.push({ source: "Test run", sev: "Low", owasp: "Test coverage", title: "The project has no unit tests (no test script)", file: "package.json", line: 0, code: JSON.stringify(scripts, null, 2).slice(0, 1500), why: "Without automated tests nobody can tell whether a change breaks something that worked before.", fix: "Add a test runner (for example vitest or jest) and a \"test\" script, starting with the most important business rules." });
  } else if (diffScope) {
    const changedSource = changedFiles.filter(isSource);
    if (changedSource.length && !changedFiles.some(isTest)) {
      findings.push({ source: "Test run", sev: "Low", owasp: "Test coverage", title: "Code changed but no test was added or updated", file: changedSource[0], line: 0, code: changedSource.slice(0, 20).map(f => "- " + f).join("\n"), why: `${changedSource.length} source file(s) changed on this branch, but no test file did, so the new behaviour is not protected against later changes.`, fix: "Add tests for the new or changed behaviour (the AI unit tests from this run can be a starting point)." });
    }
  }
  for (const f of coverage?.files || []) {
    if (isSource(f.file) && f.lines < 50) findings.push({ source: "Test run", sev: "Low", owasp: "Test coverage", title: `Changed file is mostly untested (${f.lines}% of lines)`, file: f.file, line: 0, code: `Line coverage of ${f.file}: ${f.lines}%`, why: "Most of this changed file never runs during the tests, so bugs in it are not caught.", fix: "Add tests that go through the changed code paths." });
  }
  log(`Project checks: ${steps.map(s => `${s.name} ${s.status}`).join(", ")}`);
  return { steps, findings, tests, coverage, notes, installed: true };
}
