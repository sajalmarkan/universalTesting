// Do the frontend and the backend agree? Collects the API calls the frontend makes (fetch / axios / api.get…) and the
// routes the backend defines (Express-style router.get…, app.use mounts, NestJS decorators), then reports calls with no
// matching route, wrong methods, and routes the backend branch removed while the frontend still calls them.
// It only reads the code. It is a heuristic: findings say "check".
import fs from "node:fs/promises";
import path from "node:path";
import { gitIn } from "./branchtest.js";

const SKIP = /(^|[\\/])(node_modules|\.git|dist|build|out|coverage|\.next|\.nuxt|\.cache|public|static|vendor|e2e|cypress|__tests__|test|tests)([\\/]|$)/i;
const isTestFile = f => /\.(test|spec)\.[cm]?[jt]sx?$/i.test(f);
const lineOf = (text, index) => text.slice(0, index).split("\n").length;
const STR = String.raw`(?:'([^'\n]*)'|"([^"\n]*)"|\x60([^\x60]*)\x60)`; // '…' | "…" | `…`
const pickStr = m => m.slice(1).find(x => x !== undefined) ?? "";

async function listFiles(dir, exts) {
  const out = [];
  const walk = async (d, depth) => {
    if (out.length >= 4000 || depth > 12) return;
    for (const e of await fs.readdir(d, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(d, e.name);
      const rel = path.relative(dir, full).replace(/\\/g, "/");
      if (e.isDirectory()) { if (!SKIP.test(rel + "/") && !e.name.startsWith(".")) await walk(full, depth + 1); }
      else if (exts.test(e.name) && !isTestFile(e.name) && !/\.d\.ts$|\.min\.js$|\.config\.[cm]?[jt]s$/.test(e.name)) out.push(rel);
    }
  };
  await walk(dir, 0);
  return out;
}

/** "/api/leads/${id}?x=1" -> "/api/leads/:p"; null for addresses on other websites. */
export function normPath(raw) {
  let p = String(raw || "").trim();
  const abs = p.match(/^https?:\/\/([^/]+)/i);
  if (abs) { if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(abs[1])) return null; p = p.slice(abs[0].length); }
  p = p.replace(/^\$\{[^}]*\}/, ""); // the base address variable: `${API_URL}/leads`
  if (!p.startsWith("/")) return null;
  p = p.split(/[?#]/)[0].replace(/\$\{[^}]*\}/g, ":p");
  const segs = p.split("/").filter(Boolean).map(s => (/^:|^\*|^\d+$|^[0-9a-f]{24}$|^\{.*\}$/i.test(s) || s.includes(":p") ? ":p" : s.toLowerCase()));
  return "/" + segs.join("/");
}

// ---------- the frontend's API calls ----------

export async function frontendCalls(dir) {
  const calls = [];
  for (const rel of await listFiles(dir, /\.(m?js|cjs|jsx|ts|tsx|vue|svelte)$/i)) {
    const text = await fs.readFile(path.join(dir, rel), "utf8").catch(() => "");
    if (!text || text.length > 400000) continue;
    const add = (method, raw, index) => {
      const p = normPath(raw);
      if (p && p !== "/" && !/\.(png|jpe?g|svg|gif|css|js|json|ico|woff2?|html?)$/i.test(p)) calls.push({ method: method.toUpperCase(), path: p, raw: raw.slice(0, 200), file: rel, line: lineOf(text, index) });
    };
    // axios.get('/x'), api.post(`${BASE}/x`), http.delete(BASE + '/x')
    const verb = new RegExp(String.raw`\.(get|post|put|patch|delete)\s*(?:<[^>()]*>)?\(\s*(?:[\w.]+\s*\+\s*)?${STR}`, "gi");
    for (const m of text.matchAll(verb)) add(m[1], (/\+\s*['"`]/.test(m[0]) ? "${b}" : "") + pickStr(m.slice(1)), m.index);
    // fetch('/x', { method: 'POST' })
    const fetchRe = new RegExp(String.raw`\bfetch\s*\(\s*(?:[\w.]+\s*\+\s*)?${STR}`, "g");
    for (const m of text.matchAll(fetchRe)) {
      // Only this call's own options: stop at the next fetch, the end of the statement or a blank line.
      let after = text.slice(m.index, m.index + 400);
      const end = after.slice(6).search(/\bfetch\s*\(|;|\n\s*\n/);
      if (end >= 0) after = after.slice(0, end + 6);
      const method = (after.match(/method\s*:\s*['"`](\w+)/i) || [, "GET"])[1];
      add(method, (/\+\s*['"`]/.test(m[0]) ? "${b}" : "") + pickStr(m), m.index);
    }
    // axios({ url: '/x', method: 'post' })
    for (const m of text.matchAll(new RegExp(String.raw`\burl\s*:\s*(?:[\w.]+\s*\+\s*)?${STR}`, "g"))) {
      const around = text.slice(Math.max(0, m.index - 200), m.index + 300);
      const method = around.match(/method\s*:\s*['"`](\w+)/i)?.[1];
      if (method) add(method, (/\+\s*['"`]/.test(m[0]) ? "${b}" : "") + pickStr(m), m.index);
    }
  }
  return calls;
}

// ---------- the backend's routes ----------

function resolveImport(fromFile, spec, files) {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec)).replace(/^\.\//, "");
  return [base, ...["js", "ts", "mjs", "cjs"].map(e => `${base}.${e}`), ...["js", "ts"].map(e => `${base}/index.${e}`)].find(f => files.has(f)) || null;
}

const ROUTE = new RegExp(String.raw`\b([\w$]+)\.(get|post|put|patch|delete|all)\s*\(\s*${STR}`, "gi");

export async function backendRoutes(dir) {
  const list = await listFiles(dir, /\.(m?js|cjs|ts)$/i);
  const files = new Set(list);
  const texts = new Map();
  for (const rel of list) {
    const t = await fs.readFile(path.join(dir, rel), "utf8").catch(() => "");
    if (t && t.length < 400000) texts.set(rel, t);
  }
  const raw = [];          // { file, method, path, line }
  const mounts = [];       // { parent, prefix, child }
  let globalPrefix = "";
  for (const [rel, text] of texts) {
    // imports: const leads = require('./routes/leads') / import leads from './routes/leads'
    const imports = new Map();
    for (const m of text.matchAll(/(?:const|let|var)\s+([\w$]+)\s*=\s*require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) imports.set(m[1], resolveImport(rel, m[2], files));
    for (const m of text.matchAll(/import\s+([\w$]+)\s+from\s+['"](\.{1,2}\/[^'"]+)['"]/g)) imports.set(m[1], resolveImport(rel, m[2], files));
    // mounts: app.use('/api/leads', leads) or app.use('/api', require('./routes'))
    for (const m of text.matchAll(/\.use\s*\(\s*['"`](\/[^'"`]*)['"`]\s*,\s*(?:[\w$.]+\s*,\s*)*(?:require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)|([\w$]+))/g)) {
      const child = m[2] ? resolveImport(rel, m[2], files) : imports.get(m[3]);
      if (child) mounts.push({ parent: rel, prefix: m[1], child });
    }
    const gp = text.match(/setGlobalPrefix\(\s*['"`]([^'"`]+)['"`]/);
    if (gp) globalPrefix = "/" + gp[1].replace(/^\/|\/$/g, "");
    for (const m of text.matchAll(ROUTE)) {
      const p = pickStr(m.slice(2));
      if (!p.startsWith("/") || /^(res|req|response|request|map|cache|params|searchParams|headers|localStorage|sessionStorage|config|process|window|document|this)$/i.test(m[1])) continue;
      raw.push({ file: rel, method: m[2].toUpperCase(), path: p, line: lineOf(text, m.index) });
    }
    // NestJS: @Controller('leads') + @Get(':id')
    const ctrl = text.match(/@Controller\(\s*(?:['"`]([^'"`]*)['"`])?/);
    if (ctrl) {
      for (const m of text.matchAll(/@(Get|Post|Put|Patch|Delete|All)\(\s*(?:['"`]([^'"`]*)['"`])?\s*\)/g)) {
        raw.push({ file: rel, method: m[1].toUpperCase(), path: `${globalPrefix}/${ctrl[1] || ""}/${m[2] || ""}`, line: lineOf(text, m.index), nest: true });
      }
    }
  }
  // Every prefix a file is reached under, following nested mounts (app -> /api -> /leads).
  const prefixes = new Map();
  const roots = new Set(list.filter(f => !mounts.some(m => m.child === f)));
  const visit = (file, prefix, depth) => {
    if (depth > 6) return;
    const set = prefixes.get(file) || new Set();
    if (set.has(prefix)) return;
    set.add(prefix);
    prefixes.set(file, set);
    for (const m of mounts.filter(x => x.parent === file)) visit(m.child, (prefix + m.prefix).replace(/\/+/g, "/").replace(/\/$/, ""), depth + 1);
  };
  for (const r of roots) visit(r, "", 0);
  const routes = [];
  // A route's full address is known when its file is mounted somewhere we found, or the file is the app itself.
  const isApp = rel => /\bexpress\s*\(\s*\)|\.listen\s*\(|createServer\s*\(|fastify\s*\(|new\s+Koa\s*\(/.test(texts.get(rel) || "");
  for (const r of raw) {
    const mounted = mounts.some(m => m.child === r.file);
    const known = r.nest || mounted || isApp(r.file);
    for (const pre of r.nest ? [""] : prefixes.get(r.file) || [""]) {
      routes.push({ ...r, full: normPath((pre + r.path).replace(/\/+/g, "/")), prefixKnown: known });
    }
  }
  return routes.filter(r => r.full);
}

// ---------- matching ----------

const segs = p => p.split("/").filter(Boolean);
const segEq = (a, b) => a === b || a === ":p" || b === ":p";
function endsWithSegs(long, short) {
  if (short.length > long.length) return false;
  const off = long.length - short.length;
  return short.every((s, i) => segEq(long[off + i], s));
}
/** Does the frontend call reach this route? Allows a base path in the frontend's API address (for example /api). */
function pathMatches(call, route) {
  const c = segs(call), r = segs(route.full);
  if (c.length === r.length && c.every((s, i) => segEq(s, r[i]))) return true;
  // route = "/api" + call: the frontend's base address holds the prefix
  if (r.length > c.length && r.length - c.length <= 2 && endsWithSegs(r, c) && c.some(s => s !== ":p")) return true;
  // call = something + route: the route's mount prefix was not found
  if (!route.prefixKnown && c.length > r.length && c.length - r.length <= 3 && endsWithSegs(c, r) && r.some(s => s !== ":p")) return true;
  return false;
}

/**
 * @param fe / be  { dir, changed: [{path, lines:Set|null}], root, mergeBase, ref }  (ref empty = the working folder)
 * @returns {{ findings, stats, notes }}
 */
export async function checkContract(fe, be) {
  const notes = [];
  const [calls, routes] = await Promise.all([frontendCalls(fe.dir), backendRoutes(be.dir)]);
  const stats = { calls: calls.length, routes: routes.length, matched: 0, unmatched: 0, removed: 0 };
  if (!routes.length) { notes.push("No backend routes were recognised (supported: Express-style router.get/post…, app.use mounts and NestJS decorators), so the API match check was skipped."); return { findings: [], stats, notes }; }
  if (!calls.length) { notes.push("No API calls were recognised in the frontend (supported: fetch, axios and api.get/post… with a path), so the API match check was skipped."); return { findings: [], stats, notes }; }
  const inChange = (side, file, line) => { const f = side.changed?.find(x => x.path === file); return Boolean(f && (!f.lines || f.lines.has(line))); };
  const findings = [];
  const seen = new Set();
  for (const c of calls) {
    const key = `${c.method} ${c.path}`;
    const samePath = routes.filter(r => pathMatches(c.path, r));
    const ok = samePath.some(r => r.method === c.method || r.method === "ALL");
    if (ok) { stats.matched++; continue; }
    stats.unmatched++;
    if (seen.has(key)) continue;
    seen.add(key);
    const fresh = inChange(fe, c.file, c.line);
    if (samePath.length) {
      const methods = [...new Set(samePath.map(r => r.method))].join(" / ");
      findings.push({ source: "API match check", sev: fresh ? "High" : "Medium", owasp: "Integration (frontend ↔ backend)", title: `Frontend sends ${c.method} ${c.path}, the backend accepts only ${methods} there`, file: `frontend: ${c.file}`, line: c.line, code: `Frontend call: ${c.method} ${c.raw}\nBackend route(s): ${samePath.slice(0, 3).map(r => `${r.method} ${r.full}  (${r.file}:${r.line})`).join("\n")}`, why: `The request will fail with 404 or 405${fresh ? " (the call was added or changed on this branch)" : ""}.`, fix: "Use the same method on both sides." });
    } else {
      findings.push({ source: "API match check", sev: fresh ? "High" : "Low", owasp: "Integration (frontend ↔ backend)", title: `Frontend calls ${c.method} ${c.path}, but the backend has no such route`, file: `frontend: ${c.file}`, line: c.line, code: `Frontend call: ${c.method} ${c.raw}\nClosest backend routes: ${closest(c, routes).map(r => `${r.method} ${r.full}`).join(", ") || "-"}`, why: fresh ? "This call was added or changed on the frontend branch, and the backend branch has no route for it: the screen will get a 404." : "No route was found for it (this call existed before these branches; it may go to another service).", fix: "Check the address and method against the backend, or add the route." });
    }
  }
  // Routes the backend branch removed or renamed, that the frontend still calls.
  if (be.mergeBase && be.root) {
    const d = await gitIn(be.root, ["diff", "-U0", "--no-color", be.mergeBase, ...(be.ref ? [be.ref] : []), "--"]);
    const removed = [];
    let file = "";
    for (const line of d.stdout.split(/\r?\n/)) {
      if (line.startsWith("--- ")) { file = line.slice(4).replace(/^a\//, ""); continue; }
      if (!line.startsWith("-") || line.startsWith("---")) continue;
      for (const m of line.matchAll(ROUTE)) {
        const p = pickStr(m.slice(2));
        if (p.startsWith("/")) removed.push({ method: m[2].toUpperCase(), path: normPath(p), file });
      }
    }
    for (const r of removed) {
      const still = routes.some(x => x.method === r.method && endsWithSegs(segs(x.full), segs(r.path)));
      if (still || !r.path) continue;
      const users = calls.filter(c => (c.method === r.method) && endsWithSegs(segs(c.path), segs(r.path)) && !seen.has(`removed ${c.method} ${c.path}`));
      if (!users.length) continue;
      stats.removed++;
      for (const c of users.slice(0, 1)) {
        seen.add(`removed ${c.method} ${c.path}`);
        // the plainer "no such route" row for the same call is replaced by this one
        for (let i = findings.length - 1; i >= 0; i--) if (findings[i].title.startsWith(`Frontend calls ${c.method} ${c.path},`)) findings.splice(i, 1);
        findings.push({ source: "API match check", sev: "High", owasp: "Integration (frontend ↔ backend)", title: `Backend branch removed ${r.method} ${c.path}, the frontend still calls it`, file: `frontend: ${c.file}`, line: c.line, code: `Removed in backend: ${r.file}\nFrontend call: ${c.method} ${c.raw}`, why: "After both branches are merged this screen will get a 404 from the backend.", fix: "Update the frontend to the new route, or keep the old route until the frontend is changed." });
      }
    }
  }
  return { findings, stats, notes };
}

function closest(call, routes) {
  const last = segs(call.path).filter(s => s !== ":p").pop() || "";
  return routes.filter(r => last && r.full.includes(last)).slice(0, 3);
}
