// Test a frontend branch and a backend branch TOGETHER, the way a tester would:
//  1. review and test each side on its own (code review, install, lint, build, unit tests, AI tests);
//  2. check that the frontend's API calls match the backend's routes;
//  3. start the backend branch, start the frontend branch pointed at it, and run the browser test against the pair;
//  4. one combined result. Everything runs in temporary copies that are deleted afterwards; nothing is committed or pushed.
import net from "node:net";
import os from "node:os";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { runReview, hideSecrets } from "./codereview.js";
import { safeEnv, killTree, tidy, npmPath, gitIn, readEnvFile } from "./branchtest.js";
import { repoInfo } from "./codereview.js";
import { checkContract } from "./contract.js";
import { runScan } from "./runner.js";
import { aiConfig, NO_KEY } from "./ai-planner.js";

const BACKEND_START_MS = () => Number(process.env.BACKEND_START_TIMEOUT_MS || 3 * 60000);
const FRONTEND_START_MS = () => Number(process.env.FRONTEND_START_TIMEOUT_MS || 4 * 60000);
const RANK = { Critical: 0, High: 1, Medium: 2, Low: 3 };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- ports and processes ----------

function portFree(port) {
  return new Promise(resolve => {
    const s = net.createServer().once("error", () => resolve(false)).once("listening", () => s.close(() => resolve(true)));
    s.listen(port);
  });
}
async function choosePort(...preferred) {
  for (const p of preferred.map(Number).filter(p => p > 1023 && p < 65536)) if (await portFree(p)) return p;
  return new Promise(resolve => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => resolve(p)); }); });
}

async function answers(url) {
  try { await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(3000) }); return true; } catch { return false; }
}

/** Starts "npm run <script>" and waits until the app answers on its port (or on a port its output names). */
async function startApp({ label, dir, script, args = [], env, port, timeoutMs, shouldStop, onStatus }) {
  const npm = await npmPath();
  const started = Date.now();
  const child = spawn(process.execPath, [npm, "run", script, ...(args.length ? ["--", ...args] : [])], { cwd: dir, env, windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
  let out = "", exited = null;
  const keep = d => { out += d; if (out.length > 300000) out = out.slice(-200000); };
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);
  child.on("exit", code => { exited = code ?? -1; });
  child.on("error", err => { keep(`\n${err.message}\n`); exited = -1; });
  const app = { child, port, url: `http://localhost:${port}`, output: () => out, stop: () => killTree(child), ms: 0, ok: false, note: "" };
  while (Date.now() - started < timeoutMs) {
    if (shouldStop?.()) { app.note = "Stopped."; break; }
    if (exited !== null) { app.note = `The ${label} stopped by itself (exit code ${exited}) before it answered.`; break; }
    for (const host of ["localhost", "127.0.0.1"]) {
      if (await answers(`http://${host}:${port}/`)) { app.ok = true; app.url = `http://localhost:${port}`; break; }
    }
    if (app.ok) break;
    // The app may ignore PORT and use its own port: take the one its output names.
    for (const m of out.matchAll(/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::\]|\[::1\]):(\d{2,5})|\bport\s*:?\s*(\d{4,5})\b/gi)) {
      const p = Number(m[1] || m[2]);
      if (p && p !== port && p !== Number(process.env.PORT || 3100) && await answers(`http://localhost:${p}/`)) { app.ok = true; app.port = p; app.url = `http://localhost:${p}`; app.note = `It ignored the port it was given and started on port ${p}.`; break; }
    }
    if (app.ok) break;
    onStatus?.(`Waiting for the ${label} to start (${Math.round((Date.now() - started) / 1000)} s)…`);
    await sleep(1500);
  }
  if (!app.ok && !app.note) app.note = `The ${label} did not answer within ${Math.round(timeoutMs / 60000)} minutes.`;
  app.ms = Date.now() - started;
  return app;
}

// ---------- reading the projects ----------

async function readPkg(dir) {
  return JSON.parse(await fs.readFile(path.join(dir, "package.json"), "utf8").catch(() => "null") || "null");
}
function envLines(text) {
  const out = {};
  for (const line of String(text || "").split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][\w.]*)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  return out;
}
async function exampleEnv(dir) {
  const out = {};
  for (const name of [".env.example", ".env.sample", ".env.template", ".env.dist", ".env.local.example", ".env.development", ".env"]) {
    Object.assign(out, envLines(await fs.readFile(path.join(dir, name), "utf8").catch(() => "")));
  }
  return out;
}

/** How the frontend finds the backend: settings named like API / BACKEND / SERVER URL, and hard-coded localhost ports. */
async function frontendApiSettings(dir) {
  const example = await exampleEnv(dir);
  const names = new Set(Object.keys(example));
  const ports = new Set();
  const walk = async (d, depth) => {
    if (depth > 8) return;
    for (const e of await fs.readdir(d, { withFileTypes: true }).catch(() => [])) {
      if (/^(node_modules|\.git|dist|build|\.next|coverage)$/.test(e.name)) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) await walk(full, depth + 1);
      else if (/\.(m?[jt]sx?|vue|svelte)$/.test(e.name)) {
        const t = await fs.readFile(full, "utf8").catch(() => "");
        for (const m of t.matchAll(/(?:import\.meta\.env|process\.env)\.([A-Z_][A-Z0-9_]*)/g)) names.add(m[1]);
        for (const m of t.matchAll(/https?:\/\/(?:localhost|127\.0\.0\.1):(\d{2,5})/g)) ports.add(Number(m[1]));
      }
    }
  };
  await walk(dir, 0);
  for (const v of Object.values(example)) { const m = String(v).match(/^https?:\/\/(?:localhost|127\.0\.0\.1):(\d{2,5})/); if (m) ports.add(Number(m[1])); }
  const apiNames = [...names].filter(n => /(API|BACKEND|SERVER|BASE_?URL|ENDPOINT|HOST_?URL)/i.test(n) && !/KEY|SECRET|TOKEN|PASSWORD|GOOGLE|FIREBASE|STRIPE|SENTRY|MAPS/i.test(n));
  return { example, apiNames, ports: [...ports] };
}
const toolOf = script => /\bvite\b/.test(script) ? "vite" : /\bnext\b/.test(script) ? "next" : /\bng\s+serve|\bng\b/.test(script) ? "angular" : /vue-cli-service/.test(script) ? "vue" : /react-scripts|craco/.test(script) ? "cra" : "other";
const DEFAULT_PORT = { vite: 5173, next: 3001, angular: 4200, vue: 8080, cra: 3001, other: 3001 };

// ---------- dummy test settings ----------

const randomSecret = () => crypto.randomBytes(24).toString("hex");
const IGNORE_KEY = /^(NODE_ENV|PORT|HOST|CI|TZ|HOME|PATH|PWD|SHELL|USER|LANG|DEBUG|npm_\w+|FORCE_COLOR|NO_COLOR|BROWSER)$/i;

/**
 * Settings a project reads, filled with dummy test values: random secrets, outside services pointed at an address
 * that does not exist (so nothing real is called), example values kept where harmless. Read from the branch
 * itself (.env.example and the setting names in its code), so nothing has to be checked out.
 */
export async function dummySettings({ root, ref, given = {} }) {
  if (ref) { // a pushed branch: the server's copy (origin/…) is what was pushed
    const tries = /^origin\//.test(ref) ? [ref] : [`origin/${ref}`, ref];
    for (const t of tries) if ((await gitIn(root, ["rev-parse", "--verify", "--quiet", `${t}^{commit}`])).ok) { ref = t; break; }
  }
  const read = async file => ref ? ((await gitIn(root, ["show", `${ref}:${file}`])).stdout || "") : await fs.readFile(path.join(root, file), "utf8").catch(() => "");
  const example = {};
  for (const f of [".env.example", ".env.sample", ".env.template", ".env.dist", ".env.local.example", ".env.development", ".env.test"]) Object.assign(example, envLines(await read(f)));
  const grep = await gitIn(root, ["grep", "-h", "-o", "-E", "(process\\.env|import\\.meta\\.env)\\.[A-Z][A-Z0-9_]*", ...(ref ? [ref] : []), "--", "*.js", "*.ts", "*.mjs", "*.cjs", "*.jsx", "*.tsx", "*.vue"]);
  const keys = new Set(Object.keys(example));
  for (const m of grep.stdout.matchAll(/env\.([A-Z][A-Z0-9_]*)/g)) keys.add(m[1]);
  let pkg = {};
  try { pkg = JSON.parse(await read("package.json")) || {}; } catch {}
  const deps = Object.keys({ ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) }).join(" ");
  const usesMongo = /\b(mongoose|mongodb)\b/.test(deps), usesSql = /\b(pg|mysql2?|sequelize|typeorm|knex|@prisma\/client|mariadb|mssql)\b/.test(deps);
  const values = {}, filled = [], mongoKeys = [], sqlKeys = [];
  for (const key of keys) {
    if (IGNORE_KEY.test(key) || key in given) continue;
    const ex = String(example[key] ?? "").trim();
    const local = /^(https?|mongodb|redis|postgres(ql)?|mysql):\/\/(localhost|127\.0\.0\.1)/i.test(ex);
    let v;
    if (/MONGO/i.test(key) || /^mongodb(\+srv)?:\/\//i.test(ex) || (usesMongo && /^(DB|DATABASE)_?(URL|URI|CONN(ECTION)?(_STRING)?)$/i.test(key))) { mongoKeys.push(key); v = "mongodb://127.0.0.1:9/qa_test"; }
    else if (/^(postgres(ql)?|mysql|mariadb|mssql|sqlserver):\/\//i.test(ex) || /(POSTGRES|^PG_?|MYSQL)/i.test(key) || (usesSql && /^(DB|DATABASE)_?(URL|URI)$/i.test(key))) { sqlKeys.push(key); v = local ? ex : "postgres://qa:qa@127.0.0.1:9/qa_test"; }
    else if (/^DB_?(HOST|SERVER)$/i.test(key)) v = "127.0.0.1";
    else if (/^DB_?(NAME|DATABASE)$/i.test(key)) v = "qa_test";
    else if (/^DB_?(USER|USERNAME)$/i.test(key)) v = "qa";
    else if (/REDIS/i.test(key)) v = "redis://127.0.0.1:6379";
    else if (/EXPIRE|ROUNDS|TTL|LENGTH|COUNT|LIMIT|TIMEOUT|SIZE|MAX|MIN|RETRIES|INTERVAL/i.test(key)) v = ex || "10";
    else if (/^(\d+[smhdw]?|true|false)$/i.test(ex)) v = ex;
    else if (/SECRET|(^|_)KEY$|^KEY_|API_?KEY|TOKEN|PASSWORD|PASSWD|(^|_)PASS$|SALT|PRIVATE|SIGNING|ENCRYPT|CREDENTIAL/i.test(key)) v = randomSecret();
    else if (/(HOST|SERVER|DOMAIN)$/i.test(key) && !ex.includes("://")) v = /localhost|127\.0\.0\.1/.test(ex) ? ex : "127.0.0.1"; // a plain host name, nothing listens there
    else if (/URL|URI|ENDPOINT|HOST|DOMAIN|ORIGIN|WEBHOOK|SERVER/i.test(key)) v = local ? ex : "http://127.0.0.1:9"; // nothing real is ever called
    else if (/EMAIL|MAIL_FROM|SENDER/i.test(key)) v = "qa-test@example.com";
    else if (/(^|_)(USER|USERNAME|ACCOUNT)$/i.test(key)) v = "qa_test";
    else if (/REGION/i.test(key)) v = ex || "us-east-1";
    else if (ex && !/your|xxx|change|example|<|>|\*\*\*/i.test(ex)) v = ex;
    else v = "dummy";
    values[key] = v;
    filled.push(key);
  }
  return { values, filled, mongoKeys, sqlKeys, usesMongo, usesSql };
}

/** A temporary, empty MongoDB for this run (needs the mongodb-memory-server-core package). */
async function startTempMongo(onStatus) {
  let MongoMemoryServer;
  try { ({ MongoMemoryServer } = await import("mongodb-memory-server-core")); }
  catch { return { error: "not-installed" }; }
  try {
    onStatus?.("Starting a temporary, empty MongoDB for the backend (the first time, MongoDB is downloaded: about 70 MB)…");
    const server = await MongoMemoryServer.create({ instance: { ip: "127.0.0.1" } });
    return { uri: server.getUri("qa_test"), stop: () => server.stop().catch(() => {}) };
  } catch (err) {
    return { error: err.message.split("\n")[0].slice(0, 200) };
  }
}

// ---------- combining ----------

function sideFindings(review, side, tag) {
  return (review?.findings || []).map(f => ({ ...f, id: `${tag}-${f.id}`, file: `${side}: ${f.file}`, source: `${side[0].toUpperCase() + side.slice(1)} · ${f.source}` }));
}

/**
 * @param input {{ backend: SideInput, frontend: SideInput, website: { username, password, totpSecret, instructions, allowMutations, testTypes }, checks: { runChecks, aiTests, useAi, checkPackages } }}
 *   SideInput: { folder, branch ("" = the folder as it is), base, fetch, script, port, envFile, apiVar (frontend only) }
 */
export async function runTogether(input, hooks = {}) {
  const { onStatus = () => {}, stopRequested = () => false, log = console.log } = hooks;
  const stop = () => stopRequested();
  const notes = [], steps = [], extra = [];
  const checks = input.checks || {};
  const reviews = {};
  const apps = [];
  let website = null, contract = null;
  const sideInput = (s, label) => ({
    folder: s.folder, scope: s.branch ? "published" : "branch", branch: s.branch || "", base: s.base, fetch: s.fetch !== false,
    useAi: Boolean(checks.useAi), checkPackages: checks.checkPackages !== false, runChecks: true, installOnly: !checks.runChecks,
    aiTests: Boolean(checks.aiTests && checks.runChecks), testEnvFile: s.envFile || "", _label: label,
    ...(input.doc?.requirements?.length ? { requirements: input.doc.requirements.map(r => ({ id: r.id, text: r.text })), requirementsSource: input.doc.source || "" } : {})
  });
  const tempFiles = [];
  let mongo = null;
  try {
    // 0. Settings for each side: the tester's file, with every missing setting filled with dummy test values.
    const prepared = {};
    for (const [key, label] of [["backend", "Backend"], ["frontend", "Frontend"]]) {
      const s = input[key];
      const root = (await repoInfo(s.folder)).folder;
      if (s.fetch !== false) {
        onStatus(`${label}: getting the latest pushed code (git fetch)…`);
        const f = await gitIn(root, ["fetch", "--prune", "--quiet"], { timeout: 180000 });
        if (!f.ok) notes.push(`${label}: git fetch did not work, so the copy of the remote branches already on this computer was used.`);
      }
      const given = await readEnvFile(s.envFile);
      const plan = await dummySettings({ root, ref: s.branch, given });
      if (key === "backend" && plan.mongoKeys.length) {
        mongo = await startTempMongo(onStatus);
        if (mongo.uri) {
          for (const k of plan.mongoKeys) plan.values[k] = mongo.uri;
          notes.push(`Backend: a temporary, empty MongoDB was started for ${plan.mongoKeys.join(", ")} and deleted afterwards. It holds no users or data, so a login in the browser test only works if the app lets the test register first.`);
        } else if (mongo.error === "not-installed") {
          notes.push(`Backend: it uses MongoDB (${plan.mongoKeys.join(", ")}) but no test database was given, and the temporary MongoDB is not installed, so the backend probably cannot start. Run "npm install mongodb-memory-server-core" once in the tool's folder, or give a settings file with a TEST database address.`);
        } else {
          notes.push(`Backend: the temporary MongoDB could not start (${mongo.error}). Give a settings file with a TEST database address.`);
        }
      }
      if (key === "backend" && plan.sqlKeys.length) notes.push(`Backend: it needs a SQL database (${plan.sqlKeys.join(", ")}) that cannot be created automatically, so dummy addresses were used and it will probably not start. Give a settings file with a TEST database address.`);
      if (plan.filled.length) notes.push(`${label}: ${s.envFile ? "settings missing from your file" : "no settings file was given, so these settings"} got dummy test values: ${plan.filled.slice(0, 40).join(", ")}${plan.filled.length > 40 ? "…" : ""}. Secrets are random; outside services (email, storage, payments…) point to an address that does not exist, so those features will not work and nothing real is called.`);
      const merged = { ...plan.values, ...given };
      let envFile = s.envFile;
      if (plan.filled.length) {
        envFile = path.join(os.tmpdir(), `qa-settings-${key}-${crypto.randomBytes(6).toString("hex")}.env`);
        await fs.writeFile(envFile, Object.entries(merged).map(([k, v]) => `${k}=${v}`).join("\n"), { encoding: "utf8", mode: 0o600 });
        tempFiles.push(envFile);
      }
      prepared[key] = { ...s, envFile, fetch: false };
    }

    // 1. Each side on its own (the installed copy is kept for step 3)
    for (const [key, label] of [["backend", "backend"], ["frontend", "frontend"]]) {
      if (stop()) break;
      onStatus(`${label[0].toUpperCase() + label.slice(1)}: reviewing and testing the branch…`);
      reviews[key] = await runReview(sideInput(prepared[key], label), { onStatus: m => onStatus(`${label[0].toUpperCase() + label.slice(1)}: ${m}`), shouldStop: stop, log, keepCopy: true });
      for (const s of reviews[key].run?.steps || []) steps.push({ ...s, name: `${label[0].toUpperCase() + label.slice(1)}: ${s.name}` });
      notes.push(...reviews[key].notes.map(n => `${label[0].toUpperCase() + label.slice(1)}: ${n}`));
    }
    const be = reviews.backend, fe = reviews.frontend;

    // 2. Do the two sides agree?
    if (be?.copy && fe?.copy && !stop()) {
      onStatus("Checking that the frontend's API calls match the backend's routes…");
      const t0 = Date.now();
      contract = await checkContract(
        { dir: fe.copy.dir, changed: fe.changed },
        { dir: be.copy.dir, changed: be.changed, root: be.folder, mergeBase: be.mergeBase, ref: input.backend.branch ? be.branch : "" }
      );
      notes.push(...contract.notes);
      extra.push(...contract.findings.map((f, i) => ({ ...f, id: `API-${String(i + 1).padStart(3, "0")}` })));
      steps.push({ name: "API match check", command: "frontend calls ↔ backend routes", ms: Date.now() - t0, status: contract.findings.some(f => f.sev === "High") ? "failed" : "passed", summary: `${contract.stats.calls} API call(s) in the frontend, ${contract.stats.routes} backend route(s); ${contract.stats.unmatched} call(s) without a matching route.`, output: "" });
    }

    // 3. Start both and test them in the browser
    const startable = be?.installed && fe?.installed;
    if (!startable && !stop()) notes.push("The two apps were not started: the packages of one side could not be installed (see the checks).");
    if (startable && !stop()) {
      const bePkg = await readPkg(be.copy.dir), fePkg = await readPkg(fe.copy.dir);
      const pick = (pkg, wanted, order) => (wanted && pkg?.scripts?.[wanted]) ? wanted : order.find(n => pkg?.scripts?.[n]);
      const beScript = pick(bePkg, input.backend.script, ["dev", "start:dev", "start", "serve"]);
      const feScript = pick(fePkg, input.frontend.script, ["dev", "start", "serve"]);
      if (input.backend.script && beScript !== input.backend.script) notes.push(`The backend has no "${input.backend.script}" script; "${beScript}" was used.`);
      if (input.frontend.script && feScript !== input.frontend.script) notes.push(`The frontend has no "${input.frontend.script}" script; "${feScript}" was used.`);
      const api = await frontendApiSettings(fe.copy.dir);
      const beExample = await exampleEnv(be.copy.dir);
      const beSettings = be.envExtra || {}, feSettings = fe.envExtra || {};
      const tool = toolOf(fePkg?.scripts?.[feScript] || "");
      const myPort = Number(process.env.PORT || 3100);
      const bePort = await choosePort(input.backend.port, beSettings.PORT, ...api.ports.filter(p => p !== myPort && p !== DEFAULT_PORT[tool]), beExample.PORT, 5000, 8000, 4000);
      const fePort = await choosePort(input.frontend.port, ...(tool === "cra" || tool === "next" ? [3001] : [DEFAULT_PORT[tool]]), 5173, 3001);
      const beUrl = `http://localhost:${bePort}`, feUrl = `http://localhost:${fePort}`;
      if (api.ports.length && !api.ports.includes(bePort)) notes.push(`The frontend code has backend addresses written in it (port ${api.ports.join(", ")}); the backend runs on port ${bePort}, so those calls may not reach it.`);

      if (!beScript) {
        extra.push({ id: "RUN-001", source: "Together", sev: "High", owasp: "Build / setup", title: "The backend has no start script", file: "backend: package.json", line: 0, code: JSON.stringify(bePkg?.scripts || {}, null, 2).slice(0, 1200), why: "Without a dev or start script the backend cannot be started for testing.", fix: "Add a \"dev\" or \"start\" script, or type the script name in the form." });
      } else if (!feScript) {
        extra.push({ id: "RUN-002", source: "Together", sev: "High", owasp: "Build / setup", title: "The frontend has no start script", file: "frontend: package.json", line: 0, code: JSON.stringify(fePkg?.scripts || {}, null, 2).slice(0, 1200), why: "Without a dev or start script the frontend cannot be started for testing.", fix: "Add a \"dev\" or \"start\" script, or type the script name in the form." });
      } else {
        // Backend: its test settings (as .env in the copy, for apps that read .env) + the port + the frontend's address for CORS.
        const corsKeys = Object.keys({ ...beExample, ...beSettings }).filter(k => /(CORS|FRONTEND|CLIENT|ORIGIN|WEB_?APP|APP_URL|UI_URL|BASE_URL_FRONT)/i.test(k) && !/SECRET|KEY|ID$/i.test(k));
        const beEnv = { ...beSettings, PORT: String(bePort), HOST: "localhost", ...Object.fromEntries(corsKeys.map(k => [k, feUrl])) };
        if (Object.keys(beSettings).length) await fs.writeFile(path.join(be.copy.dir, ".env"), Object.entries({ ...beSettings, ...beEnv }).map(([k, v]) => `${k}=${v}`).join("\n"), "utf8");
        if (corsKeys.length) notes.push(`Backend settings ${corsKeys.join(", ")} were set to the frontend's address (${feUrl}) so the browser is allowed to call the backend.`);
        onStatus(`Starting the backend (npm run ${beScript}) on port ${bePort}…`);
        const beApp = await startApp({ label: "backend", dir: be.copy.dir, script: beScript, env: safeEnv({ NODE_ENV: "development", ...beEnv }), port: bePort, timeoutMs: BACKEND_START_MS(), shouldStop: stop, onStatus });
        apps.push(beApp);
        const hide = [...Object.values(beSettings), ...Object.values(feSettings)];
        const clean = text => tidy(text, { mask: hideSecrets, hide });
        steps.push({ name: "Start backend", command: `npm run ${beScript} (port ${beApp.port})`, ms: beApp.ms, status: beApp.ok ? "passed" : "failed", summary: beApp.ok ? `Answering at ${beApp.url}. ${beApp.note}`.trim() : beApp.note, output: clean(beApp.output()).split(/\r?\n/).filter(l => l.trim()).slice(-30).join("\n") });
        if (!beApp.ok) {
          if (!stop()) extra.push({ id: "RUN-001", source: "Together", sev: "High", owasp: "Build / setup", title: "The backend branch does not start", file: "backend: package.json", line: 0, code: clean(beApp.output()).split(/\r?\n/).filter(l => l.trim()).slice(-25).join("\n"), why: `${beApp.note} Often a missing setting (database address, secret) or a crash at start.`, fix: "Check the output above. If it needs a database or other settings, give a backend settings file for the tests (never production)." });
        } else {
          // Frontend: told where the backend is, through every setting it uses for that.
          const apiVars = {};
          const names = input.frontend.apiVar ? [input.frontend.apiVar] : api.apiNames;
          for (const n of names) {
            const was = String(api.example[n] || "");
            const keepPath = was.match(/^https?:\/\/[^/]+(\/.*)?$/)?.[1] || "";
            apiVars[n] = beApp.url + keepPath.replace(/\/$/, "");
          }
          if (!names.length) notes.push("No setting for the backend address was found in the frontend (such as VITE_API_URL or REACT_APP_API_URL). Type its name in the form if the frontend cannot reach the backend.");
          else notes.push(`The frontend was pointed at the backend with: ${Object.entries(apiVars).map(([k, v]) => `${k}=${v}`).join(", ")}.`);
          const feEnv = { ...feSettings, ...apiVars, PORT: String(fePort), BROWSER: "none", HOST: "localhost" };
          await fs.writeFile(path.join(fe.copy.dir, ".env.local"), Object.entries({ ...feSettings, ...apiVars }).map(([k, v]) => `${k}=${v}`).join("\n"), "utf8");
          const args = tool === "vite" ? ["--port", String(fePort), "--strictPort", "--host", "localhost"] : tool === "next" ? ["-p", String(fePort)] : tool === "angular" || tool === "vue" ? ["--port", String(fePort)] : [];
          onStatus(`Starting the frontend (npm run ${feScript}) on port ${fePort}…`);
          const feApp = await startApp({ label: "frontend", dir: fe.copy.dir, script: feScript, args, env: safeEnv({ NODE_ENV: "development", ...feEnv }), port: fePort, timeoutMs: FRONTEND_START_MS(), shouldStop: stop, onStatus });
          apps.push(feApp);
          steps.push({ name: "Start frontend", command: `npm run ${feScript}${args.length ? " -- " + args.join(" ") : ""}`, ms: feApp.ms, status: feApp.ok ? "passed" : "failed", summary: feApp.ok ? `Answering at ${feApp.url}. ${feApp.note}`.trim() : feApp.note, output: clean(feApp.output()).split(/\r?\n/).filter(l => l.trim()).slice(-30).join("\n") });
          if (!feApp.ok) {
            if (!stop()) extra.push({ id: "RUN-002", source: "Together", sev: "High", owasp: "Build / setup", title: "The frontend branch does not start", file: "frontend: package.json", line: 0, code: clean(feApp.output()).split(/\r?\n/).filter(l => l.trim()).slice(-25).join("\n"), why: feApp.note, fix: "Check the output above; a frontend settings file may be needed." });
          } else if (!aiConfig().configured) {
            notes.push(`Browser test skipped: ${NO_KEY}. Both apps did start.`);
          } else if (!stop()) {
            // The browser test, against the pair. Changed screens first.
            const changed = (fe.changed || []).map(f => f.path).filter(p => /\.(jsx|tsx|vue|svelte|js|ts)$/.test(p)).slice(0, 15);
            const focus = changed.length ? `\nThe frontend branch changed these files; test the screens they belong to first: ${changed.join(", ")}.` : "";
            onStatus(`Testing the app in the browser at ${feApp.url}…`);
            const t0 = Date.now();
            const w = input.website || {};
            website = await runScan({
              url: feApp.url, username: w.username || "", password: w.password || "", totpSecret: w.totpSecret || "", twoFactorCode: "", codeFrom: w.codeFrom === "manual" ? "manual" : "inbox",
              instructions: `${w.instructions || ""}${focus}`.trim(), environment: "local", allowMutations: Boolean(w.allowMutations), headless: w.headless, fullSweep: true,
              testTypes: w.testTypes?.length ? w.testTypes : undefined, autoRegister: Boolean(w.autoRegister), registerEmail: w.registerEmail || "", registerCodeFrom: w.registerCodeFrom === "manual" ? "manual" : "inbox",
              ...(input.doc?.steps?.length ? { scenario: { name: input.doc.title || "Requirements", stopOnFail: false, source: input.doc.source || "", requirements: input.doc.requirements, steps: input.doc.steps.map(x => ({ ...x, user: "A" })) } } : {})
            }, { ...hooks, localApp: feApp.url });
            const beErrors = clean(beApp.output()).split(/\r?\n/).filter(l => /error|exception|unhandled|reject|ECONN|failed/i.test(l)).slice(-15).join("\n");
            const bugs = website.bugs || [];
            bugs.forEach((b, i) => {
              const toBackend = (b.title + " " + (b.actual || "") + " " + (b.page || "")).includes(`:${beApp.port}`);
              extra.push({
                // A failing call to the backend's API breaks a screen: at least Medium (the website test rates any 404 Low).
                id: `WEB-${String(i + 1).padStart(3, "0")}`, source: toBackend ? "Browser test · backend API" : "Browser test",
                sev: ((s => toBackend && s === "Low" ? "Medium" : s)(["Critical", "High", "Medium", "Low"].includes(b.severity) ? b.severity : "Medium")),
                owasp: b.type || b.module || "Functional", title: b.title, file: b.page || feApp.url, line: 0,
                code: [b.steps, toBackend && beErrors ? `\nBackend output at that time (errors):\n${beErrors}` : ""].filter(Boolean).join("\n").slice(0, 4000),
                why: [b.expected ? `Expected: ${b.expected}` : "", b.actual ? `Actual: ${b.actual}` : ""].filter(Boolean).join("\n"), fix: b.recommendation || "", screenshot: b.screenshot || null
              });
            });
            steps.push({ name: "Browser test", command: feApp.url, ms: Date.now() - t0, status: website.runnerError ? "failed" : "passed", summary: `${website.pagesVisited || 0} page(s), ${website.actions || 0} action(s), ${bugs.length} bug(s).${website.runnerError ? " " + website.runnerError : ""}`, output: "" });
            apps.logs = { backend: clean(beApp.output()), frontend: clean(feApp.output()) };
          }
          if (!apps.logs) apps.logs = { backend: clean(beApp.output()), frontend: clean(feApp.output()) };
        }
        if (!apps.logs) apps.logs = { backend: clean(beApp.output()), frontend: "" };
      }
    }
  } finally {
    for (const a of apps) a.stop();
    if (apps.length) { onStatus("Stopping both apps and removing the temporary copies…"); await sleep(1500); }
    for (const r of Object.values(reviews)) await r?.copy?.cleanup?.();
    await mongo?.stop?.();
    for (const f of tempFiles) await fs.rm(f, { force: true });
  }

  // 4. One combined result, in the same shape as a code review (so the same page and reports show it)
  const be = reviews.backend, fe = reviews.frontend;
  const all = [...sideFindings(be, "backend", "BE"), ...sideFindings(fe, "frontend", "FE"),
    ...extra.map(f => ({ id: f.id, severity: f.sev, type: f.owasp, title: f.title, file: f.file, line: f.line, lines: [f.line], code: f.code, why: f.why, fix: f.fix, source: f.source, screenshot: f.screenshot || null }))];
  all.sort((a, b) => RANK[a.severity] - RANK[b.severity]);
  const counts = Object.fromEntries(["Critical", "High", "Medium", "Low"].map(s => [s, all.filter(r => r.severity === s).length]));
  const side = (r, s) => r ? { folder: r.folder, branch: r.branch, base: r.base, commit: r.commit, uncommitted: !s.branch } : { folder: s.folder, branch: s.branch || "(not reviewed)", base: s.base };
  const tests = [be, fe].map(r => r?.run?.tests).filter(t => t && t.passed !== null);
  const result = {
    kind: "together",
    folder: `${be?.folder || input.backend.folder}  +  ${fe?.folder || input.frontend.folder}`,
    what: `backend "${be?.branch || input.backend.branch}" with frontend "${fe?.branch || input.frontend.branch}"`,
    branch: `${be?.branch || "-"} + ${fe?.branch || "-"}`, base: `${be?.base || "-"} / ${fe?.base || "-"}`, mergeBase: "", commit: null,
    sides: { backend: side(be, input.backend), frontend: side(fe, input.frontend) },
    filesReviewed: (be?.filesReviewed || 0) + (fe?.filesReviewed || 0), linesReviewed: (be?.linesReviewed || 0) + (fe?.linesReviewed || 0),
    files: [...(be?.files || []).map(f => ({ ...f, path: `backend: ${f.path}` })), ...(fe?.files || []).map(f => ({ ...f, path: `frontend: ${f.path}` }))],
    ai: checks.useAi ? { used: Boolean(be?.ai?.used || fe?.ai?.used), reviewed: (be?.ai?.reviewed || 0) + (fe?.ai?.reviewed || 0), total: (be?.ai?.total || 0) + (fe?.ai?.total || 0), provider: aiConfig().label } : null,
    run: { steps, tests: tests.length ? { passed: tests.reduce((s, t) => s + t.passed, 0), failed: tests.reduce((s, t) => s + t.failed, 0), failures: [] } : null, coverage: null },
    aiTests: checks.aiTests ? { framework: [be?.aiTests?.framework, fe?.aiTests?.framework].filter(Boolean).join(" / "), provider: aiConfig().label, results: [...(be?.aiTests?.results || []).map(r => ({ ...r, source: `backend: ${r.source}`, test: `backend/${r.test}`, side: "backend" })), ...(fe?.aiTests?.results || []).map(r => ({ ...r, source: `frontend: ${r.source}`, test: `frontend/${r.test}`, side: "frontend" }))] } : null,
    contract: contract?.stats || null,
    website: website ? { runId: website.runId, pagesVisited: website.pagesVisited, actions: website.actions, issueCount: website.issueCount, runnerError: website.runnerError, artifacts: website.artifacts, auth: website.auth } : null,
    counts, findings: all, notes, stopped: Boolean(stop())
  };
  if (input.doc?.requirements?.length) {
    const browser = website?.scenario?.requirements || [];
    const code = (r, id) => r?.requirements?.items?.find(x => x.id === id)?.results?.code || null;
    result.requirements = {
      source: input.doc.source || "",
      items: input.doc.requirements.map(q => {
        const b = browser.find(x => x.id === q.id);
        return { id: q.id, text: q.text, results: {
          ...(website?.scenario ? { browser: b ? { status: b.status, note: b.why, steps: b.steps } : { status: q.untestable ? "not-testable" : "not-tested", note: q.untestable || "No step was run for it." } } : {}),
          ...(be?.requirements ? { backend: code(be, q.id) } : {}),
          ...(fe?.requirements ? { frontend: code(fe, q.id) } : {})
        } };
      })
    };
  }
  Object.defineProperty(result, "logs", { value: apps.logs || null, enumerable: false });
  return result;
}
