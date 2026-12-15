import "dotenv/config";
import express from "express";
import path from "node:path";
import fs from "node:fs/promises";
import crypto from "node:crypto";
import { watch } from "node:fs";
import { z } from "zod";
import { runScan } from "./runner.js";
import { validateTarget } from "./safety.js";
import { parseTotp } from "./auth.js";
import { aiConfig, withAi, withStop, withUsage, newUsage, askAi, PROVIDERS, NO_KEY, keyHint, keyShapeProblem, checkKeyWithService, listModels, limitsOf, NO_KEY_VALUE, splitScenarioText, planFromRequirements, listRequirements, assistTester } from "./ai-planner.js";
import * as db from "./db.js";
import nodemailer from "nodemailer";
import { userFolder } from "./storage.js";
import { readDocument } from "./requirements.js";
import { stamp, zoneLabel, zoneName, fileStamp } from "./time.js";
import { repoInfo, runReview } from "./codereview.js";
import { writeReviewSheet, writeReviewDoc } from "./review-report.js";
import { pickPath } from "./picker.js";
import { runTogether } from "./together.js";

const app = express();
for (const method of ["use", "get", "post", "put", "patch", "delete"]) {
  const plain = app[method].bind(app);
  app[method] = (...args) => plain(...args.map(handler => typeof handler !== "function" || handler.length > 3 ? handler : (req, res, next) => {
    try { const done = handler(req, res, next); if (done && typeof done.catch === "function") done.catch(next); }
    catch (err) { next(err); }
  }));
}
const port = Number(process.env.PORT || 3100);
const TWO_FACTOR_TIMEOUT_MS = Math.max(30000, Number(process.env.TWO_FACTOR_TIMEOUT_MS || 300000));
const running = new Map(); // run id -> id of the user who started it
const scans = new Map(); // in-memory live state; never holds credentials
// Every run opens its own browser: one run per user at a time, and at most this many together.
const MAX_PARALLEL_RUNS = Math.max(1, Number(process.env.MAX_PARALLEL_RUNS || 3));
// 127.0.0.1 = only this computer can open the tool. Set HOST=0.0.0.0 in .env to let other computers sign in.
const HOST = String(process.env.HOST || "127.0.0.1").trim();
const LOOPBACK = ["127.0.0.1", "localhost", "[::1]", "::1"];
const SHARED = !LOOPBACK.includes(HOST);
// Addresses the tool may be opened at when it is shared (for example "qa.mycompany.com,192.168.1.20"). Empty = any.
const ALLOWED_HOSTS = String(process.env.ALLOWED_HOSTS || "").split(",").map(h => h.trim().toLowerCase()).filter(Boolean);
if (process.env.TRUST_PROXY === "true") app.set("trust proxy", 1); // behind a reverse proxy (HTTPS in front)
const REPORTS = path.resolve("reports");
const MAX_DOCS = 10; // requirement documents read together
const MAX_DOCS_TEXT = 150000; // characters of all of them together (each one: at most 60,000)

app.disable("x-powered-by");
// Documents for "Make steps from a document" are larger, and so is a run made from one (every requirement and step is
// sent with it); every other request stays small.
const smallJson = express.json({ limit: "120kb" });
const runJson = express.json({ limit: "3mb" });
const documentJson = express.json({ limit: "30mb" });
app.use((req, res, next) => (req.path === "/api/requirements" ? documentJson : ["/api/scans", "/api/reviews", "/api/together", "/api/assist"].includes(req.path) ? runJson : smallJson)(req, res, next));
app.use(express.urlencoded({ extended: false, limit: "20kb" }));
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:; connect-src 'self'");
  next();
});
app.use("/api", (req, res, next) => {
  const host = String(req.headers.host || "").replace(/:\d+$/, "").toLowerCase();
  const known = LOOPBACK.includes(host) || ALLOWED_HOSTS.includes(host) || (SHARED && !ALLOWED_HOSTS.length);
  if (!known) return res.status(403).json({ error: SHARED ? "This address is not in ALLOWED_HOSTS of the tool's .env file." : "Open this tool as http://127.0.0.1 or http://localhost." });
  // Another website open in the same browser must not start runs or change accounts here.
  if (req.method !== "GET") {
    let from = "";
    try { from = req.headers.origin ? new URL(req.headers.origin).hostname.toLowerCase() : ""; } catch { from = "invalid"; }
    if (req.headers["sec-fetch-site"] === "cross-site" || (from && from !== host && !(LOOPBACK.includes(from) && LOOPBACK.includes(host)))) return res.status(403).json({ error: "Requests from other websites are not allowed." });
  }
  next();
});

// ---- accounts: who is signed in ----
const COOKIE = "qa_session";
const cookieOf = (req, name) => {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return "";
};
// The super admin's sign-in and a user's sign-in are kept apart (one cookie each), so both can be open in the same
// browser at the same time: the admin pages (/admin…) in one tab, a user's pages in another.
const ADMIN_COOKIE = "qa_admin_session";
const cookieNameFor = area => area === "admin" ? ADMIN_COOKIE : COOKIE;
const sessionToken = req => cookieOf(req, cookieNameFor(req.area));
const setSessionCookie = (req, res, token, maxAgeMs, area = req.area) => res.append("Set-Cookie",
  `${cookieNameFor(area)}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(maxAgeMs / 1000)}${req.secure || process.env.COOKIE_SECURE === "true" ? "; Secure" : ""}`);
const fromThisComputer = req => ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.ip);
const mayLocalAi = user => Boolean(user?.isAdmin || user?.localAi);
const adminOnly = (req, res, next) => req.user?.isAdmin ? next() : res.status(403).json({ error: "Only the super admin can do this." });
// Code review and "Frontend + backend" read folders and start programs on the computer the tool runs on. The owner
// opened them to every signed-in user (December 2026); before that only the super admin could use them.
const serverComputerOnly = (_req, _res, next) => next();
// The "Browse" button opens a folder window on the screen of the tool's own computer: useless, and a nuisance, for
// somebody at another computer. They type the folder's path instead.
const folderWindowOnly = (req, res, next) => req.user?.isAdmin || fromThisComputer(req) ? next() : res.status(403).json({ error: "The folder window opens on the computer the tool runs on, not on yours. Type or paste the folder's path instead." });
// A run, its live status and its report files are shown to the user who started it, and to the super admin, who sees
// everything. No other user can open them.
/** One user's own results folder (reports/user-<id>), made when it is not there yet. */
async function ownFolder(userId) {
  const dir = userFolder(userId);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}
/** Saves how a run ended: as a file in its owner's folder (what the page shows again later) and as a row in the database. */
async function saveStatus(scan, saved) {
  const r = saved.result || {};
  await fs.writeFile(path.join(await ownFolder(scan.userId), `${scan.id}-status.json`), JSON.stringify(saved, null, 2), "utf8");
  await db.finishRun(scan.id, { status: saved.status, target: r.target, issueCount: r.issueCount, error: saved.error || r.runnerError, folder: r.runId })
    .catch(err => console.error(`[accounts] The outcome of ${scan.id} could not be written to the database: ${err.message}`));
}
/** Moves a file or folder into a user's folder. Something already there, or gone, is left alone. */
async function moveInto(from, userId) {
  const to = path.join(await ownFolder(userId), path.basename(from));
  if (await fs.stat(to).then(() => true, () => false)) return false;
  return fs.rename(from, to).then(() => true, () => false);
}
/** Results that still lie directly in reports/ (from before every user had a folder) go into their owner's folder. */
async function sortResultsByUser() {
  let moved = 0;
  for (const d of await db.allRunDirs()) if (await fs.stat(path.join(REPORTS, d.dir)).then(s => s.isDirectory(), () => false)) moved += await moveInto(path.join(REPORTS, d.dir), d.userId) ? 1 : 0;
  for (const r of await db.allRuns()) for (const end of ["status", "result"]) {
    const file = path.join(REPORTS, `${r.id}-${end}.json`);
    if (await fs.stat(file).then(s => s.isFile(), () => false)) moved += await moveInto(file, r.userId) ? 1 : 0;
  }
  // The outcome of older runs is copied into the database from their saved files.
  for (const r of await db.runsWithoutOutcome()) {
    if (running.has(r.id)) continue;
    const saved = await fs.readFile(path.join(userFolder(r.userId), `${r.id}-status.json`), "utf8").then(JSON.parse).catch(() => null);
    const at = Number((r.id.match(/-(\d+)$/) || [])[1]) || Date.now();
    const res = saved?.result || {};
    await db.finishRun(r.id, saved ? { status: saved.status, target: res.target, issueCount: res.issueCount, error: saved.error || res.runnerError, folder: res.runId, finishedAt: at + (Number(res.durationMs) || 0) }
      : { status: "no result", finishedAt: at }).catch(() => {});
  }
  if (moved) console.log(`[accounts] ${moved} result file(s) and folder(s) were moved into their owner's folder under reports/user-<id>.`);
}

const maySee = (user, ownerId) => Boolean(user) && (user.isAdmin || (ownerId !== null && ownerId === user.id));
/** The reason this user cannot start a run now, or "". */
function cannotStart(user) {
  if ([...running.values()].includes(user.id)) return "You already have a run going. Try again when it finishes.";
  if (running.size >= MAX_PARALLEL_RUNS) return `${running.size} runs of other users are going, which is the most this tool runs at once. Try again in a few minutes.`;
  return "";
}

// Which of the two sign-ins a request belongs to: the admin side for the /admin pages and everything those pages ask
// for (they say so with the X-QA-Area header), the users' side for the rest.
app.use(async (req, _res, next) => {
  const [adminUser, plainUser] = await Promise.all([db.userOfSession(cookieOf(req, ADMIN_COOKIE)), db.userOfSession(cookieOf(req, COOKIE))]);
  req.sessions = { admin: adminUser?.isAdmin ? adminUser : null, user: plainUser && !plainUser.isAdmin ? plainUser : null };
  const p = req.path;
  req.area = p === "/admin" || p.startsWith("/admin/") || p === "/admin.html" || p === "/admin.js" || p.startsWith("/api/admin/") || req.headers["x-qa-area"] === "admin" ? "admin" : "user";
  // Report files and the page-refresh signal are asked for by the browser itself, which cannot say which side it is:
  // whoever is signed in may ask, and the usual rule (your own runs; the super admin sees all) still decides.
  const eitherSide = p.startsWith("/reports/") || p === "/api/dev/reload";
  req.user = eitherSide ? (req.sessions.admin || req.sessions.user) : req.sessions[req.area];
  next();
});

// Everything under /api needs a signed-in user, except signing in itself and the "is the tool running" check.
// The rest of the request, and the whole run it starts, uses the AI keys of that user only.
app.use("/api", async (req, res, next) => {
  const open = req.path === "/health" || req.path.startsWith("/auth/");
  if (!req.user && !open) return res.status(401).json({ error: "Sign in first.", signIn: true });
  if (!req.user) return next();
  const ai = await db.aiSettingsOf(req.user.id);
  // A service kept for the super admin (the AI on this computer) is never used for anybody else's requests or tests.
  if (!mayLocalAi(req.user)) for (const id of Object.keys(ai.services)) if (PROVIDERS[id]?.adminOnly) delete ai.services[id];
  withAi({ ...ai, localFiles: req.user.isAdmin }, next);
});

// Wrong passwords: after 5 for one email (or 30 from one address) nothing is accepted for 15 minutes.
const failed = new Map(); // "email|…" or "ip|…" -> { count, until }
const LOCK_MS = 15 * 60 * 1000;
const lockedOut = key => { const f = failed.get(key); return Boolean(f && f.until > Date.now() && f.count >= (key.startsWith("ip|") ? 30 : 5)); };
const noteFailure = key => {
  const f = failed.get(key);
  failed.set(key, f && f.until > Date.now() ? { count: f.count + 1, until: f.until } : { count: 1, until: Date.now() + LOCK_MS });
  if (failed.size > 5000) for (const [k, v] of failed) if (v.until < Date.now()) failed.delete(k);
};
const passwordRule = z.string().min(10, "The password needs at least 10 characters.").max(200);
const emailRule = z.string().trim().email("This is not a valid email address.").max(190);

// People can create their own account on the /register page. ALLOW_REGISTRATION=false in .env turns that off (then
// only the super admin adds users). REGISTRATION_NEEDS_APPROVAL=true makes a new account wait, switched off, until the
// super admin switches it on.
const REGISTRATION = !/^(false|0|no|off)$/i.test(String(process.env.ALLOW_REGISTRATION || "").trim());
const NEEDS_APPROVAL = /^(true|1|yes|on)$/i.test(String(process.env.REGISTRATION_NEEDS_APPROVAL || "").trim());
app.get("/api/auth/state", async (req, res) => res.json({ setupNeeded: await db.userCount() === 0, setupHere: fromThisComputer(req), registration: REGISTRATION, mail: Boolean(MAIL), user: req.user || null }));

// ---- "Forgot password" ----
// With SMTP_HOST set in .env the person gets an email with a link that works for one hour. Without it the tool cannot
// send email: the request is then shown to the super admin on /admin, who sets a new password for the person.
const mailSetting = name => String(process.env[name] || "").trim().replace(/^['"]|['"]$/g, "");
const MAIL = mailSetting("SMTP_HOST") ? nodemailer.createTransport({
  host: mailSetting("SMTP_HOST"),
  port: Number(mailSetting("SMTP_PORT") || 587),
  secure: /^(true|1|yes|on)$/i.test(mailSetting("SMTP_SECURE")) || Number(mailSetting("SMTP_PORT")) === 465,
  ...(mailSetting("SMTP_USER") ? { auth: { user: mailSetting("SMTP_USER"), pass: mailSetting("SMTP_PASS") } } : {})
}) : null;
const MAIL_FROM = mailSetting("SMTP_FROM") || mailSetting("SMTP_USER");
// The address people open the tool at, for the link in the email (PUBLIC_URL in .env; otherwise the address asked from).
const siteAddress = req => mailSetting("PUBLIC_URL").replace(/\/+$/, "") || `${req.protocol}://${req.headers.host}`;
const asked = new Map(); // "ip|…" or "email|…" -> times of the requests in the last hour
const tooMany = (key, most) => {
  const recent = (asked.get(key) || []).filter(t => t > Date.now() - 60 * 60 * 1000);
  if (recent.length >= most) return true;
  asked.set(key, [...recent, Date.now()]);
  if (asked.size > 5000) asked.clear();
  return false;
};

app.post("/api/auth/forgot", async (req, res) => {
  const parsed = z.object({ email: emailRule, area: z.enum(["user", "admin"]).optional().default("user") }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message || "Fill in your email." });
  if (tooMany(`ip|${req.ip}`, 10) || tooMany(`email|${parsed.data.email.toLowerCase()}`, 3)) return res.status(429).json({ error: "A new password was asked for too often. Try again in an hour." });
  // The answer is the same whether or not the email belongs to an account, so nobody can find out who has one.
  const user = await db.userByEmail(parsed.data.email);
  let via = MAIL ? "email" : "admin";
  if (user && user.active && user.isAdmin === (parsed.data.area === "admin")) {
    const token = await db.createReset(user.id);
    if (MAIL) {
      const link = `${siteAddress(req)}/reset?token=${token}`;
      try {
        await MAIL.sendMail({
          from: MAIL_FROM, to: user.email, subject: "Set a new password · Universal Website QA Agent",
          text: `Hello${user.name ? " " + user.name : ""},\n\nA new password was asked for your account on the Universal Website QA Agent.\n\nOpen this link to set it (it works for one hour, once):\n${link}\n\nIf you did not ask for this, do nothing: your password stays as it is.\n`
        });
      } catch (err) {
        console.error(`[accounts] The password email to ${user.email} could not be sent: ${err.message}`);
        via = "admin"; // the request still shows on /admin
      }
    }
    console.log(`[accounts] ${user.email} asked for a new password (${via === "email" ? "link sent by email" : "shown to the super admin on /admin"}).`);
  }
  res.json({ via });
});

app.post("/api/auth/reset", async (req, res) => {
  const parsed = z.object({ token: z.string().regex(/^[a-f0-9]{64}$/), password: passwordRule }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues.find(i => i.path[0] === "password")?.message || "This link is not complete. Open it again from the email, or ask for a new one." });
  if (tooMany(`reset|${req.ip}`, 20)) return res.status(429).json({ error: "Too many tries. Try again in an hour." });
  const user = await db.useReset(parsed.data.token, parsed.data.password);
  if (!user) return res.status(400).json({ error: "This link no longer works (it is good for one hour and for one use). Ask for a new one." });
  console.log(`[accounts] ${user.email} set a new password with a reset link.`);
  res.json({ ok: true, isAdmin: user.isAdmin });
});

const registered = new Map(); // address -> times of the accounts made from it in the last hour
app.post("/api/auth/register", async (req, res) => {
  if (!REGISTRATION) return res.status(403).json({ error: "Creating your own account is switched off here. Ask the super admin for an account." });
  if (await db.userCount() === 0) return res.status(409).json({ error: "The tool is not set up yet: the super admin account comes first." });
  const parsed = z.object({ email: emailRule, name: z.string().trim().min(1, "Fill in your name.").max(120), password: passwordRule }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message || "Fill in your name, email and a password." });
  // At most 5 new accounts an hour from one address, so nobody fills the tool with accounts.
  const recent = (registered.get(req.ip) || []).filter(t => t > Date.now() - 60 * 60 * 1000);
  if (recent.length >= 5) return res.status(429).json({ error: "Too many accounts were created from this address. Try again in an hour." });
  let user;
  try { user = await db.createUser({ ...parsed.data, role: "user", active: !NEEDS_APPROVAL }); }
  catch (err) { return res.status(400).json({ error: err.message }); }
  registered.set(req.ip, [...recent, Date.now()]);
  if (registered.size > 5000) registered.clear();
  console.log(`[accounts] ${user.email} registered${NEEDS_APPROVAL ? " and waits for the super admin to switch the account on" : ""}.`);
  if (NEEDS_APPROVAL) return res.json({ waiting: true });
  const session = await db.openSession(user.id);
  setSessionCookie(req, res, session.token, session.maxAgeMs, "user");
  res.json({ user });
});

// The very first start: the person at the tool's own computer creates the one super admin account.
const ENV_MODEL = { gemini: "GEMINI_MODEL", openrouter: "OPENROUTER_MODEL", groq: "GROQ_MODEL", claude: "CLAUDE_MODEL", openai: "OPENAI_MODEL" };
const envText = name => String(process.env[name] || "").trim().replace(/^['"]|['"]$/g, "");
app.post("/api/auth/setup", async (req, res) => {
  if (await db.userCount() > 0) return res.status(409).json({ error: "The super admin account already exists. Sign in instead." });
  if (!fromThisComputer(req)) return res.status(403).json({ error: "The super admin account is created on the computer the tool runs on: open http://127.0.0.1 there." });
  const parsed = z.object({ email: emailRule, name: z.string().trim().max(120).optional().default(""), password: passwordRule }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message || "Fill in the email and the password." });
  const admin = await db.createUser({ ...parsed.data, role: "superadmin" });
  // Keys that were in the .env file until now become the super admin's own keys; from here on .env keys are not used.
  const moved = [];
  for (const [id, p] of Object.entries(PROVIDERS)) {
    const key = envText(p.keyName);
    if (key) { await db.saveKey(admin.id, id, { key, model: envText(ENV_MODEL[id]) }); moved.push(p.label); }
  }
  const chosen = envText("AI_PROVIDER").toLowerCase();
  await db.setProvider(admin.id, { ...(PROVIDERS[chosen] && moved.includes(PROVIDERS[chosen].label) ? { provider: chosen } : {}), otherKeys: !/^(false|0|no|off)$/i.test(envText("AI_OTHER_KEYS")) });
  await db.adoptOrphans(REPORTS, admin.id); // the runs made before accounts existed
  await sortResultsByUser(); // into the super admin's own folder
  const session = await db.openSession(admin.id);
  setSessionCookie(req, res, session.token, session.maxAgeMs, "admin");
  console.log(`[accounts] Super admin ${admin.email} created.${moved.length ? ` Keys moved from .env to this account: ${moved.join(", ")}.` : ""}`);
  res.json({ user: admin, movedKeys: moved });
});

app.post("/api/auth/login", async (req, res) => {
  // "area" says which sign-in page is asking: /admin/login takes only the super admin, /login only the other users.
  const parsed = z.object({ email: z.string().trim().min(1).max(300), password: z.string().min(1).max(200), area: z.enum(["user", "admin"]).optional().default("user") }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Fill in your email and password." });
  const keys = [`email|${parsed.data.email.toLowerCase()}`, `ip|${req.ip}`];
  if (keys.some(lockedOut)) return res.status(429).json({ error: "Too many wrong passwords. Wait 15 minutes, or ask the super admin to set a new password." });
  const found = await db.signIn(parsed.data.email, parsed.data.password);
  // The right password on the wrong page is refused with the same words as a wrong password.
  const user = found && found.isAdmin === (parsed.data.area === "admin") ? found : null;
  if (!user) {
    keys.forEach(noteFailure);
    return res.status(401).json({ error: "The email or the password is not right, or the account is switched off." });
  }
  failed.delete(keys[0]);
  const session = await db.openSession(user.id);
  setSessionCookie(req, res, session.token, session.maxAgeMs, parsed.data.area);
  res.json({ user });
});

app.post("/api/auth/logout", async (req, res) => {
  await db.closeSession(sessionToken(req)); // only this side is signed out; the other sign-in in this browser stays
  setSessionCookie(req, res, "", 0);
  res.json({ ok: true });
});

// ---- "My account": the user's own password and AI keys ----
// The services a person may choose from. The AI on this computer is offered to the super admin, and to the users the
// super admin allowed it for on the Admin page.
const providerList = user => Object.entries(PROVIDERS).filter(([, p]) => !p.adminOnly || mayLocalAi(user))
  .map(([id, p]) => ({ id, label: p.label, defaultModel: p.defaultModel, keyPage: p.keyPage, keyHint: keyHint(id), noKey: Boolean(p.noKey) }));
const notForYou = (req, id) => PROVIDERS[id]?.adminOnly && !mayLocalAi(req.user);
const ADMIN_SERVICE = "The AI on this computer is not switched on for your account. Ask the super admin.";
const accountOf = async user => ({ user, ai: await db.keySummary(user.id), providers: providerList(user), stats: { runCount: await db.runCountOf(user.id) } });
app.get("/api/me", async (req, res) => res.json(await accountOf(req.user)));

// One's own name and email. A new email is the new sign-in name, so the current password is asked for.
app.put("/api/me/profile", async (req, res) => {
  const parsed = z.object({ name: z.string().trim().max(120), email: emailRule, current: z.string().max(200).optional().default("") }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message || "Fill in the name and the email." });
  const emailChanged = parsed.data.email.toLowerCase() !== req.user.email.toLowerCase();
  if (emailChanged && !(await db.checkPassword(req.user.id, parsed.data.current))) return res.status(400).json({ error: "To change the email, fill in your current password. The one given is not right." });
  try { res.json({ user: await db.updateProfile(req.user.id, { name: parsed.data.name, email: parsed.data.email }) }); }
  catch (err) { res.status(400).json({ error: err.message }); }
});

app.post("/api/me/password", async (req, res) => {
  const parsed = z.object({ current: z.string().min(1).max(200), next: passwordRule }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message || "Fill in both passwords." });
  if (!await db.checkPassword(req.user.id, parsed.data.current)) return res.status(400).json({ error: "The current password is not right." });
  await db.setPassword(req.user.id, parsed.data.next, { keepSession: sessionToken(req) });
  res.json({ ok: true });
});

const providerId = z.enum(Object.keys(PROVIDERS));
app.put("/api/me/keys/:provider", async (req, res) => {
  const id = providerId.safeParse(req.params.provider);
  const parsed = z.object({ key: z.string().trim().max(400).regex(/^[\x21-\x7e]*$/, "A key has no spaces or special letters. Paste it again.").optional().default(""), model: z.string().trim().max(120).regex(/^[\w./:@-]*$/, "A model name has only letters, digits and . / : - _").optional().default("") }).strict().safeParse(req.body);
  if (!id.success) return res.status(400).json({ error: "Unknown AI service." });
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message || "The key could not be read." });
  // A new key is checked twice before it is saved: its shape (is it a key of this service at all?), then with the
  // service itself. A key the service refuses is not saved.
  if (notForYou(req, id.data)) return res.status(403).json({ error: ADMIN_SERVICE });
  if (PROVIDERS[id.data].noKey) parsed.data.key = NO_KEY_VALUE; // nothing to paste: the program runs on this computer
  const fresh = parsed.data.key;
  if (fresh) {
    const problem = keyShapeProblem(id.data, fresh);
    if (problem) return res.status(400).json({ error: problem });
  }
  const effective = fresh || (await db.aiSettingsOf(req.user.id)).services[id.data]?.key || "";
  if (!effective) return res.status(400).json({ error: "Paste the key first." });
  let check;
  try { check = await checkKeyWithService(id.data, effective, parsed.data.model); }
  catch (err) {
    if (fresh || !err.refused) return res.status(400).json({ error: err.message });
    check = { checked: true, warning: `The model was saved, but ${err.message}` }; // only the model changed and the saved key is no longer accepted
  }
  try { await db.saveKey(req.user.id, id.data, parsed.data); } catch (err) { return res.status(400).json({ error: err.message }); }
  res.json({ ...(await accountOf(req.user)), check });
});

app.delete("/api/me/keys/:provider", async (req, res) => {
  const id = providerId.safeParse(req.params.provider);
  if (!id.success) return res.status(400).json({ error: "Unknown AI service." });
  await db.deleteKey(req.user.id, id.data);
  res.json(await accountOf(req.user));
});

// The models to choose from in the "Model" drop-down: asked from the service with the key being typed, or with the
// saved key when none is typed. The typed key is only used for this question; it is not saved here.
app.post("/api/me/keys/:provider/models", async (req, res) => {
  const id = providerId.safeParse(req.params.provider);
  const parsed = z.object({ key: z.string().trim().max(400).regex(/^[\x21-\x7e]*$/).optional().default("") }).strict().safeParse(req.body || {});
  if (!id.success) return res.status(400).json({ error: "Unknown AI service." });
  if (!parsed.success) return res.status(400).json({ error: "A key has no spaces or special letters. Paste it again." });
  if (parsed.data.key) {
    const problem = keyShapeProblem(id.data, parsed.data.key);
    if (problem) return res.status(400).json({ error: problem });
  }
  if (notForYou(req, id.data)) return res.status(403).json({ error: ADMIN_SERVICE });
  const key = PROVIDERS[id.data].noKey ? NO_KEY_VALUE : parsed.data.key || (await db.aiSettingsOf(req.user.id)).services[id.data]?.key || "";
  if (!key) return res.status(400).json({ error: "Paste the key first: the list of models is asked from the service with it." });
  try { res.json({ models: await listModels(id.data, key), defaultModel: PROVIDERS[id.data].defaultModel }); }
  catch (err) { res.status(400).json({ error: err.message }); }
});

// "Test": one small question with this key only, so a wrong key is found here and not in the middle of a run.
app.post("/api/me/keys/:provider/test", async (req, res) => {
  const id = providerId.safeParse(req.params.provider);
  if (!id.success) return res.status(400).json({ error: "Unknown AI service." });
  if (notForYou(req, id.data)) return res.status(403).json({ error: ADMIN_SERVICE });
  const saved = (await db.aiSettingsOf(req.user.id)).services[id.data];
  if (!saved) return res.status(400).json({ error: "Save the key first." });
  try {
    await withAi({ userId: `test-${req.user.id}-${Date.now()}`, provider: id.data, otherKeys: false, services: { [id.data]: saved } },
      () => askAi({ system: "You answer only with JSON.", user: 'Answer with exactly this JSON: {"ok": true}', maxTokens: 200 }));
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: `${PROVIDERS[id.data].noKey ? "It did not answer" : "The key did not work"}: ${String(err.message).slice(0, 400)}` });
  }
});

// How much of each saved key's limit is left: { limits: { gemini: { kind, items, at, credits, note }, … } }.
app.get("/api/me/limits", async (req, res) => {
  const { services } = await db.aiSettingsOf(req.user.id);
  const ids = Object.keys(services).filter(id => PROVIDERS[id] && services[id]?.key && !notForYou(req, id));
  const found = await Promise.all(ids.map(id => limitsOf(id, services[id].key).catch(() => ({ kind: "none", note: "Could not be checked just now." }))));
  res.json({ limits: Object.fromEntries(ids.map((id, i) => [id, found[i]])) });
});

app.put("/api/me/provider", async (req, res) => {
  const parsed = z.object({ provider: providerId.optional(), otherKeys: z.boolean().optional() }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Unknown AI service." });
  if (parsed.data.provider && notForYou(req, parsed.data.provider)) return res.status(403).json({ error: ADMIN_SERVICE });
  if (parsed.data.provider && !(await db.keySummary(req.user.id)).keys.some(k => k.provider === parsed.data.provider)) return res.status(400).json({ error: "Save a key for this service first." });
  await db.setProvider(req.user.id, parsed.data);
  res.json(await accountOf(req.user));
});

// ---- the super admin: other people's accounts (never their keys) ----
// The password the super admin's forms start with ("Add a user", "New password"). It is given to the admin page only,
// never written into a file a user's browser can load. DEFAULT_USER_PASSWORD in .env changes it.
const DEFAULT_USER_PASSWORD = (v => v.length >= 10 && v.length <= 200 ? v : "Nojudging@12")(String(process.env.DEFAULT_USER_PASSWORD || ""));
app.get("/api/admin/users", adminOnly, async (_req, res) => res.json({ defaultPassword: DEFAULT_USER_PASSWORD, users: (await db.listUsers()).map(u => ({ ...u, running: [...running.values()].includes(u.id) })) }));

app.post("/api/admin/users", adminOnly, async (req, res) => {
  const parsed = z.object({ email: emailRule, name: z.string().trim().max(120).optional().default(""), password: passwordRule }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message || "Fill in the email and a password." });
  try { res.json({ user: await db.createUser({ ...parsed.data, role: "user" }) }); }
  catch (err) { res.status(400).json({ error: err.message }); }
});

app.patch("/api/admin/users/:id", adminOnly, async (req, res) => {
  const target = await db.getUser(Number(req.params.id));
  const parsed = z.object({ active: z.boolean().optional(), localAi: z.boolean().optional(), password: passwordRule.optional(), email: emailRule.optional(), name: z.string().trim().max(120).optional() }).strict().safeParse(req.body);
  if (!target) return res.status(404).json({ error: "Unknown account." });
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message || "Nothing to change." });
  if (parsed.data.active === false && target.isAdmin) return res.status(400).json({ error: "The super admin account cannot be switched off." });
  if (parsed.data.email !== undefined || parsed.data.name !== undefined) {
    try { await db.updateProfile(target.id, { email: parsed.data.email, name: parsed.data.name }); }
    catch (err) { return res.status(400).json({ error: err.message }); }
  }
  if (parsed.data.active !== undefined) await db.setActive(target.id, parsed.data.active);
  if (parsed.data.localAi !== undefined && !target.isAdmin) await db.setLocalAi(target.id, parsed.data.localAi);
  if (parsed.data.password) await db.setPassword(target.id, parsed.data.password, { keepSession: target.id === req.user.id ? sessionToken(req) : "" });
  res.json({ user: await db.getUser(target.id) });
});

// The super admin can read every user's saved AI keys, in full. Each look is written to the tool's log.
app.get("/api/admin/users/:id/keys", adminOnly, async (req, res) => {
  const target = await db.getUser(Number(req.params.id));
  if (!target) return res.status(404).json({ error: "Unknown account." });
  const ai = await db.aiSettingsOf(target.id);
  console.log(`[accounts] ${req.user.email} looked at the AI keys of ${target.email}.`);
  res.setHeader("Cache-Control", "no-store");
  res.json({
    user: target, provider: ai.provider,
    keys: Object.entries(ai.services).map(([id, k]) => ({ provider: id, label: PROVIDERS[id]?.label || id, key: PROVIDERS[id]?.noKey ? "No key: it runs on this computer" : k.key, model: k.model || PROVIDERS[id]?.defaultModel || "", chosen: ai.provider === id }))
  });
});

app.delete("/api/admin/users/:id", adminOnly, async (req, res) => {
  const target = await db.getUser(Number(req.params.id));
  if (!target) return res.status(404).json({ error: "Unknown account." });
  if (target.isAdmin) return res.status(400).json({ error: "The super admin account cannot be deleted." });
  if ([...running.values()].includes(target.id)) return res.status(409).json({ error: "This user has a run going. Delete the account when it has finished." });
  // Their runs and reports stay and now belong to the super admin: the rows change owner and the files move from
  // the deleted user's folder into the super admin's.
  await db.handOverRuns(target.id, req.user.id);
  const left = await fs.readdir(userFolder(target.id)).catch(() => []);
  for (const name of left) await moveInto(path.join(userFolder(target.id), name), req.user.id);
  await fs.rmdir(userFolder(target.id)).catch(() => {}); // only when it is empty
  await db.deleteUser(target.id);
  res.json({ ok: true });
});

// ---- pages: only the sign-in page is shown to somebody who is not signed in ----
// Two addresses: users sign in at /login, the super admin at /admin/login (the admin pages are under /admin).
const OPEN_FILES = new Set(["/login", "/register", "/forgot", "/reset", "/admin/login", "/admin/forgot", "/login.js", "/validate.js", "/auth.css", "/theme.css", "/bg-dark.svg", "/bg-light.svg", "/bg-aurora.svg", "/bg-aurora-light.svg"]);
const page = name => path.resolve("public", name);
const noStore = res => res.setHeader("Cache-Control", "no-store");
app.use((req, res, next) => {
  const p = req.path;
  if (p.startsWith("/api/")) return next();
  const { admin, user } = req.sessions;
  const away = to => req.method === "GET" ? res.redirect(to) : res.sendStatus(401);
  const show = name => { noStore(res); res.sendFile(page(name)); };
  // The sign-in pages themselves. Somebody already signed in on that side goes on to its start page.
  if (p === "/login.html") return res.redirect("/login");
  if (["/login", "/register", "/forgot", "/reset", "/admin/login", "/admin/forgot"].includes(p)) {
    if (req.method !== "GET") return res.sendStatus(405);
    if (p === "/admin/login" && admin) return res.redirect("/admin");
    if ((p === "/login" || p === "/register") && user) return res.redirect("/");
    return show("login.html");
  }
  // The admin side: only with the super admin's own sign-in. A user's sign-in does not open it.
  if (p === "/admin" || p.startsWith("/admin/") || p === "/admin.html" || p === "/admin.js") {
    if (!admin) return away("/admin/login");
    if (p === "/admin.html" || p === "/admin/") return res.redirect("/admin");
    if (p === "/admin") return show("admin.html");
    if (p === "/admin/testing") return show("index.html");   // the super admin's own testing page
    if (p === "/admin/account") return show("account.html"); // the super admin's own keys and password
    return p === "/admin.js" ? next() : res.sendStatus(404);
  }
  // The users' side: the testing page and "My account" need a user's sign-in. With only the super admin signed in,
  // these addresses lead to the admin's own copies.
  if (p === "/" || p === "/index.html" || p === "/account.html") {
    if (user) return next();
    if (admin) return res.redirect(p === "/account.html" ? "/admin/account" : "/admin/testing");
    return away("/login");
  }
  // Scripts, styles and pictures: for whoever is signed in on either side.
  if (OPEN_FILES.has(p) || user || admin) return next();
  away("/login");
});
// The page and its script are small and change with updates: the browser must never show an old copy.
app.use(express.static(path.resolve("public"), { dotfiles: "deny", index: "index.html", etag: false, lastModified: false, setHeaders: res => res.setHeader("Cache-Control", "no-store") }));

const scanSchema = z.object({
  url: z.string().url().max(2048),
  username: z.string().max(300).optional().default(""),
  password: z.string().max(500).optional().default(""),
  twoFactorCode: z.string().max(32).regex(/^[A-Za-z0-9 -]*$/, "The 2FA code may only contain letters, digits, spaces and dashes.").optional().default(""),
  totpSecret: z.string().max(600).optional().default(""),
  instructions: z.string().max(4000).optional().default(""),
  environment: z.enum(["staging", "local", "production"]).default("staging"),
  allowMutations: z.boolean().default(false),
  headless: z.boolean().optional(), // true: the test browser stays hidden. Left out: HEADLESS in .env decides
  fullSweep: z.boolean().default(true),
  testTypes: z.array(z.enum(["functional", "ui", "accessibility", "security", "performance"])).min(1, "Choose at least one type of testing.").max(5).optional(),
  autoRegister: z.boolean().default(false),
  // A sign-in code: read from the account's yopmail inbox by the tool, or typed by the tester.
  codeFrom: z.enum(["inbox", "manual"]).default("inbox"),
  // The verification code of a NEW account (Register): read from its yopmail inbox by the tool, or typed by the tester.
  registerCodeFrom: z.enum(["inbox", "manual"]).default("inbox"),
  registerEmail: z.union([z.literal(""), z.string().email("The registration email is not a valid email address.").max(300)]).optional().default(""),
  // Explore one page only: the tester gives the page by its menu name or by its address.
  onlyPage: z.object({ by: z.enum(["name", "url"]), value: z.string().trim().min(1, "Fill in the page to explore.").max(2048) }).strict().optional(),
  // A written test scenario: steps carried out in order, each with its expected result.
  scenario: z.object({
    name: z.string().max(120).optional().default(""),
    stopOnFail: z.boolean().default(true),
    steps: z.array(z.object({
      action: z.string().trim().min(1, "A scenario step has no text in \"What to do\".").max(4000),
      expected: z.string().trim().max(800).optional().default(""),
      user: z.enum(["A", "B"]).default("A"),
      waitSeconds: z.number().int().min(0).max(900).default(0)
    }).strict()).max(200, "A scenario can have at most 200 steps."),
    // From a requirement document: each requirement gets a result from the steps tagged "[its id]".
    requirements: z.array(z.object({
      id: z.string().trim().min(1).max(24),
      text: z.string().trim().max(1000),
      untestable: z.string().max(400).optional().default("")
    }).strict()).max(200).optional(),
    source: z.string().max(200).optional().default("")
  }).strict().optional(),
  secondUser: z.object({
    username: z.string().max(300).optional().default(""),
    password: z.string().max(500).optional().default(""),
    totpSecret: z.string().max(600).optional().default(""),
    codeFrom: z.enum(["inbox", "manual"]).default("inbox")
  }).strict().optional()
}).strict();

const codeSchema = z.object({
  code: z.string().min(4).max(32).regex(/^[A-Za-z0-9 -]+$/)
}).strict();

const publicScan = s => ({
  id: s.id, status: s.status, message: s.message, prompt: s.prompt,
  startedAt: s.startedAt, startedMs: s.startedMs, stopping: s.stop, log: s.log.slice(-40), result: s.result, error: s.error
});

// Live reload: the page keeps this stream open. A new bootId (server restarted) or a
// change under public/ tells it to refresh itself.
const bootId = String(Date.now());
const reloadClients = new Set();
app.get("/api/dev/reload", (req, res) => {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  res.write(`retry: 1000\nevent: boot\ndata: ${bootId}\n\n`);
  reloadClients.add(res);
  req.on("close", () => reloadClients.delete(res));
});
let reloadTimer = null;
try {
  watch(path.resolve("public"), { recursive: true }, () => {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => {
      for (const client of reloadClients) client.write("event: reload\ndata: public\n\n");
    }, 200);
  });
} catch (err) {
  console.error(`Live reload of page files is off: ${err.message}`);
}

// "busy" tells the starter (scripts/start.mjs) that a test is running, so it does not restart the server under it.
// Somebody who is not signed in (and the starter itself) learns only that the tool is running.
app.get("/api/health", (req, res) => res.json(req.user
  ? { ok: true, busy: running.size > 0, aiProvider: aiConfig().label, aiModel: aiConfig().model, aiConfigured: aiConfig().configured, localSites: process.env.ALLOW_PRIVATE_TARGETS === "true", headless: process.env.HEADLESS === "true", user: req.user }
  : { ok: true, busy: running.size > 0, aiProvider: null }));

// How far the reading of a user's document is (which part of how many), for the card that waits for it.
const reading = new Map(); // user id -> { began, part, parts, title, steps, slow }
app.get("/api/requirements/progress", (req, res) => res.json(reading.get(req.user.id) || {}));

// "Make steps from a document": a requirement or test-case document becomes requirements and test steps.
// Its text is read on this computer and sent to the AI to plan the steps; the file itself is not kept.
app.post("/api/requirements", async (req, res) => {
  const big = z.string().min(1, "The file is empty.").max(28 * 1024 * 1024, "The file is larger than 20 MB.");
  const parsed = z.object({
    // One document ("name" + "data"), or several read together ("files").
    name: z.string().trim().min(1).max(200).optional(),
    data: big.optional(),
    files: z.array(z.object({ name: z.string().trim().min(1).max(200), data: big })).min(1).max(MAX_DOCS, `At most ${MAX_DOCS} documents can be read together.`).optional(),
    allowMutations: z.boolean().optional().default(true),
    purpose: z.enum(["browser", "code", "both"]).optional().default("browser"),
    fresh: z.boolean().optional().default(false) // "Plan again": ignore the plan kept from last time
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message || "Choose a document first." });
  const files = parsed.data.files || (parsed.data.name && parsed.data.data ? [{ name: parsed.data.name, data: parsed.data.data }] : []);
  if (!files.length) return res.status(400).json({ error: "Choose a document first." });
  // Every document is read first; the steps are planned only when all of them could be read.
  const docs = [], cut = [], pictured = [];
  let left = MAX_DOCS_TEXT;
  for (const file of files) {
    let doc;
    try { doc = await readDocument(file); } catch (err) { return res.status(400).json({ error: files.length > 1 ? `${file.name}: ${err.message}` : err.message }); }
    const text = doc.text.slice(0, Math.max(0, left));
    left -= text.length;
    if (doc.truncated || text.length < doc.text.length) cut.push(file.name);
    if (doc.pictures) pictured.push(file.name); // a PDF without text: the AI read pictures of its pages
    if (text.trim().length >= 20) docs.push({ name: file.name, text, chars: doc.chars });
  }
  const read = { chars: docs.reduce((n, d) => n + d.chars, 0), truncated: cut.length > 0, cut, pictured, documents: docs.map(d => d.name) };
  // The same documents give the same steps: the finished plan is kept on this computer (under reports/.plan-cache,
  // named by a fingerprint of the text) and used again until the tester asks to plan it again.
  const fingerprint = docs.length === 1 ? docs[0].text : docs.map(d => `${d.name}\n${d.text}`).join("\n\u0000\n");
  const cacheFile = path.join(path.resolve("reports"), ".plan-cache",
    crypto.createHash("sha256").update(`v3|u${req.user.id}|${parsed.data.purpose}|${parsed.data.allowMutations}|${fingerprint}`).digest("hex").slice(0, 32) + ".json");
  if (!parsed.data.fresh && process.env.PLAN_CACHE !== "false") {
    const kept = await fs.readFile(cacheFile, "utf8").then(JSON.parse).catch(() => null);
    if (kept?.requirements?.length) return res.json({ ...kept, ...read, cached: true });
  }
  if (!aiConfig().configured) return res.status(503).json({ error: `The AI cannot read the document: ${NO_KEY}.` });
  // Pressing Stop (or leaving the page) ends the request: the AI is not asked any further.
  const stop = new AbortController();
  res.on("close", () => { if (!res.writableEnded) stop.abort(); });
  const mine = { began: Date.now(), part: 0, parts: 0, title: "", steps: 0, slow: aiConfig().id === "ollama", ai: aiConfig().label };
  reading.set(req.user.id, mine);
  try {
    const plan = await withStop(stop.signal, () => parsed.data.purpose === "code"
      ? listRequirements({ text: docs.length === 1 ? docs[0].text : docs.map(d => `===== Document: ${d.name} =====\n${d.text}`).join("\n\n"), fileName: docs.map(d => d.name).join(", ").slice(0, 200) })
      : planFromRequirements({ documents: docs, allowMutations: parsed.data.allowMutations, onStatus: (_text, at) => { if (at) Object.assign(mine, at, { partBegan: Date.now() }); } }));
    // Only a complete plan is kept (a part that could not be planned must not be repeated for ever).
    if (process.env.PLAN_CACHE !== "false" && !/could not be planned/.test(plan.note || "")) {
      await fs.mkdir(path.dirname(cacheFile), { recursive: true }).then(() => fs.writeFile(cacheFile, JSON.stringify({ ...plan, plannedAt: stamp() }))).catch(() => {});
    }
    res.json({ ...plan, ...read });
  } catch (err) {
    if (stop.signal.aborted) return; // nobody is waiting for the answer
    res.status(502).json({ error: `The AI could not plan the tests: ${err.message}` });
  } finally {
    if (reading.get(req.user.id) === mine) reading.delete(req.user.id);
  }
});

// "Ask the AI": a conversation that helps the tester decide what to test and what to fill in. It gets what is filled
// in so far (never a password, code or key) and can answer with test steps the tester may put into the form.
app.post("/api/assist", async (req, res) => {
  const short = z.string().max(300).optional().default("");
  const parsed = z.object({
    messages: z.array(z.object({ role: z.enum(["user", "ai"]), text: z.string().trim().min(1).max(4000) }).strict()).min(1).max(30),
    // Screenshots sent with the last message (JPEG, base64), for the AI to look at.
    images: z.array(z.string().regex(/^[A-Za-z0-9+/=]+$/).max(900000)).max(3).optional().default([]),
    form: z.object({
      tab: short, url: z.string().max(2048).optional().default(""), environment: short, way: short, account: short,
      dataEntry: z.boolean().optional(), aiConfigured: z.boolean().optional(),
      steps: z.array(z.string().max(300)).max(40).optional().default([]), stepCount: z.number().int().min(0).max(1000).optional().default(0),
      document: short, requirementCount: z.number().int().min(0).max(1000).optional().default(0),
      stillMissing: z.array(z.string().max(200)).max(12).optional().default([]),
      // How the last run went, so a problem can be explained where the tester is.
      lastRun: z.object({
        status: z.string().max(400).optional().default(""), stoppedBecause: z.string().max(400).optional().default(""),
        stepsNotPassed: z.array(z.object({ step: z.number(), action: z.string().max(300), result: z.string().max(20), seen: z.string().max(500) })).max(8).optional().default([]),
        onScreen: z.array(z.string().max(220)).max(6).optional().default([])
      }).optional()
    }).strict().optional().default({})
  }).strict().safeParse(req.body);
  if (!parsed.success || parsed.data.messages.at(-1).role !== "user") return res.status(400).json({ error: "Write a question first." });
  if (!aiConfig().configured) return res.status(503).json({ error: `The AI cannot answer: ${NO_KEY}.` });
  try {
    res.json(await assistTester(parsed.data));
  } catch (err) {
    res.status(502).json({ error: `The AI could not answer: ${err.message}` });
  }
});

// "Split into steps": the tester's own words become numbered steps with expected results, shown in the form to check before starting.
app.post("/api/scenario/split", async (req, res) => {
  const parsed = z.object({ text: z.string().trim().min(3, "Write what to test first.").max(4000), expected: z.string().max(800).optional().default("") }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message || "Write what to test first." });
  if (!aiConfig().configured) return res.status(503).json({ error: `The AI cannot split the steps: ${NO_KEY}.` });
  try {
    res.json(await splitScenarioText(parsed.data));
  } catch (err) {
    res.status(502).json({ error: `The AI could not split the steps: ${err.message}` });
  }
});

app.post("/api/scans", async (req, res) => {
  if (cannotStart(req.user)) return res.status(429).json({ error: cannotStart(req.user) });
  const parsed = scanSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid scan request.", details: parsed.error.issues.map(i => i.message) });
  if (!aiConfig().configured) return res.status(503).json({ error: `The test cannot start: ${NO_KEY}.` });
  if (parsed.data.environment === "production" && parsed.data.allowMutations) {
    return res.status(400).json({ error: "Mutations are never permitted for a production scan." });
  }
  if (parsed.data.scenario?.steps.some(s => s.user === "B") && !(parsed.data.secondUser?.username && parsed.data.secondUser?.password)) {
    return res.status(400).json({ error: "A scenario step is set to the second user, but the second user's login and password are not filled in." });
  }
  if (parsed.data.onlyPage?.by === "url") {
    let wanted = null;
    try { wanted = new URL(parsed.data.onlyPage.value, parsed.data.url); } catch {}
    if (!wanted || wanted.hostname !== new URL(parsed.data.url).hostname) {
      return res.status(400).json({ error: "The page URL must be an address on the same website as the website address." });
    }
  }
  try {
    parseTotp(parsed.data.secondUser?.totpSecret);
    parseTotp(parsed.data.totpSecret);
    await validateTarget(parsed.data.url);
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  const id = `scan-${Date.now()}`;
  running.set(id, req.user.id);
  try { await db.recordRun(id, req.user.id); } catch (err) { running.delete(id); throw err; }
  const scan = {
    id, userId: req.user.id, status: "running", message: "Opening the website…", prompt: null,
    startedAt: stamp(), startedMs: Date.now(), result: null, error: null, deliverCode: null,
    stop: false, log: [{ time: stamp(), text: "Opening the website…" }]
  };
  scans.set(id, scan);
  for (const key of [...scans.keys()].slice(0, -100)) if (!running.has(key)) scans.delete(key);

  const hooks = {
    // The page shows these lines as the activity list. Counters that only tick up replace the line before them.
    onStatus: message => {
      scan.message = message;
      const shape = text => String(text).replace(/\d+/g, "#");
      const last = scan.log[scan.log.length - 1];
      if (last && shape(last.text) === shape(message)) Object.assign(last, { time: stamp(), text: message });
      else scan.log.push({ time: stamp(), text: message });
      if (scan.log.length > 200) scan.log.splice(0, scan.log.length - 200);
    },
    // True once the tester pressed Stop: the runner finishes the action in hand, then writes the report.
    stopRequested: () => scan.stop,
    // The folder with this run's files belongs to the user who started the run.
    onRunDir: dir => { db.recordRunDir(dir, scan.userId).catch(err => console.error(`[accounts] The owner of the report folder ${dir} could not be saved: ${err.message}`)); },
    // Pauses the scan until the user submits a code in the UI (or the wait times out).
    // The code was read from the yopmail inbox: close the box on the page.
    cancelTwoFactorPrompt: () => scan.deliverCode?.(null),
    requestTwoFactorCode: ({ attempt, reason, kind }) => new Promise(resolve => {
      const finish = code => {
        clearTimeout(timer);
        scan.deliverCode = null;
        scan.prompt = null;
        scan.status = "running";
        resolve(code);
      };
      const timer = setTimeout(() => finish(null), TWO_FACTOR_TIMEOUT_MS);
      scan.prompt = { attempt, reason, kind: kind === "robot-check" ? "robot-check" : "code", expiresAt: new Date(Date.now() + TWO_FACTOR_TIMEOUT_MS).toISOString() };
      scan.status = "awaiting_2fa";
      scan.deliverCode = finish;
    })
  };

  // Credentials are only passed to the local runner and are never written to reports.
  const input = { ...parsed.data };
  res.status(202).json({ id, status: "started", message: `Scan started. Poll /api/scans/${id} for status.` });
  try {
    const usage = newUsage();
    const result = await withUsage(usage, () => runScan(input, hooks));
    if (usage.questions) result.aiUsage = usage;
    if (usage.questions) console.log(`[ai] ${scan.id || ""} ${usage.questions} questions, ${usage.input} tokens read, ${usage.output} written`);
    result.durationMs = Date.now() - scan.startedMs;
    // How the run was set up, so it can be loaded into the form again. No password, code or authenticator key.
    result.settings = {
      url: input.url, environment: input.environment, instructions: input.instructions || "", fullSweep: input.fullSweep !== false,
      allowMutations: Boolean(input.allowMutations), onlyPage: input.onlyPage || null, testTypes: input.testTypes || null,
      scenario: input.scenario ? { name: input.scenario.name || "", stopOnFail: input.scenario.stopOnFail !== false, steps: (input.scenario.steps || []).map(s => ({ action: s.action, expected: s.expected, user: s.user })), requirements: input.scenario.requirements || undefined, source: input.scenario.source || undefined } : null,
      account: input.autoRegister ? "register" : input.username ? "signin" : "none"
    };
    scan.result = result;
    scan.status = "completed";
    scan.message = "Scan completed.";
    // Files on disk never contain the password of a newly registered account; only the open page gets it.
    const stored = { ...result, registration: result.registration ? { ...result.registration, password: undefined } : null };
    await fs.writeFile(path.join(await ownFolder(scan.userId), `${id}-result.json`), JSON.stringify(stored, null, 2), "utf8");
    await saveStatus(scan, { status: "completed", result: stored });
  } catch (err) {
    scan.status = "failed";
    scan.error = err.message;
    console.error(`[scan] ERROR ${id} failed: ${err.stack || err.message}`);
    await saveStatus(scan, { status: "failed", error: err.message }).catch(() => {});
  } finally {
    running.delete(id);
  }
});

// ---- code review: a project folder on this computer, the whole project or only what a branch changed ----
const reviewSchema = z.object({
  folder: z.string().trim().min(3, "Fill in the project folder.").max(500),
  scope: z.enum(["branch", "published", "uncommitted", "all"]).default("branch"),
  base: z.string().trim().max(200).regex(/^(?!-)[\w./@+-]*$/, "The branch name has characters git does not allow.").optional().default(""),
  branch: z.string().trim().max(200).regex(/^(?!-)[\w./@+-]*$/, "The branch name has characters git does not allow.").optional().default(""),
  fetch: z.boolean().default(true),
  useAi: z.boolean().default(false),
  checkPackages: z.boolean().default(true),
  runChecks: z.boolean().default(false),
  aiTests: z.boolean().default(false),
  testEnvFile: z.string().trim().max(500).optional().default(""),
  // From a requirement document: the code is checked against each requirement.
  requirements: z.array(z.object({ id: z.string().trim().min(1).max(24), text: z.string().trim().max(1000), untestable: z.string().max(400).optional().default("") }).strict()).max(200).optional(),
  requirementsSource: z.string().max(200).optional().default("")
}).strict();

// Opens this computer's own folder / file selection window (the server runs on the tester's computer).
app.post("/api/pick", folderWindowOnly, async (req, res) => {
  const kind = req.body?.kind === "file" ? "file" : "folder";
  const start = typeof req.body?.start === "string" && path.isAbsolute(req.body.start) ? req.body.start.slice(0, 500) : "";
  res.json(await pickPath(kind, start));
});

app.get("/api/repo-info", serverComputerOnly, async (req, res) => {
  try { res.json(await repoInfo(String(req.query.folder || "").slice(0, 500))); }
  catch (err) { res.status(400).json({ error: err.message }); }
});

app.post("/api/reviews", serverComputerOnly, async (req, res) => {
  if (cannotStart(req.user)) return res.status(429).json({ error: cannotStart(req.user) });
  const parsed = reviewSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid review request.", details: parsed.error.issues.map(i => i.message) });
  if (!path.isAbsolute(parsed.data.folder)) return res.status(400).json({ error: "Give the full folder path, for example D:\\Projects\\my-app." });
  try { await repoInfo(parsed.data.folder); } catch (err) { return res.status(400).json({ error: err.message }); }
  const envFile = parsed.data.testEnvFile;
  if (envFile && (!path.isAbsolute(envFile) || !(await fs.stat(envFile).then(s => s.isFile(), () => false)))) return res.status(400).json({ error: "The settings file for the tests was not found. Give its full path, for example D:\\Projects\\my-app\\.env.test." });
  const id = `review-${Date.now()}`;
  running.set(id, req.user.id);
  try { await db.recordRun(id, req.user.id); } catch (err) { running.delete(id); throw err; }
  const scan = { id, userId: req.user.id, status: "running", message: "Reading the project…", prompt: null, startedAt: stamp(), startedMs: Date.now(), result: null, error: null, deliverCode: null, stop: false, log: [{ time: stamp(), text: "Reading the project…" }] };
  scans.set(id, scan);
  res.status(202).json({ id, status: "started" });
  const onStatus = message => {
    scan.message = message;
    const shape = text => String(text).replace(/\d+/g, "#");
    const last = scan.log[scan.log.length - 1];
    if (last && shape(last.text) === shape(message)) Object.assign(last, { time: stamp(), text: message });
    else scan.log.push({ time: stamp(), text: message });
    if (scan.log.length > 200) scan.log.splice(0, scan.log.length - 200);
  };
  try {
    const usage = newUsage();
    const review = await withUsage(usage, () => runReview(parsed.data, { onStatus, shouldStop: () => scan.stop, log: text => console.log(`[review] ${text}`) }));
    if (usage.questions) review.aiUsage = usage;
    if (usage.questions) console.log(`[ai] ${scan.id || ""} ${usage.questions} questions, ${usage.input} tokens read, ${usage.output} written`);
    review.startedAt = scan.startedAt;
    review.finishedAt = stamp();
    review.durationMs = Date.now() - scan.startedMs;
    const runId = `review_${fileStamp()}-${crypto.randomBytes(3).toString("hex")}`;
    await db.recordRunDir(runId, scan.userId);
    const dir = path.join(await ownFolder(scan.userId), runId); // in the folder of the user who started it
    await fs.mkdir(dir, { recursive: true });
    const name = `${path.basename(review.folder)}${review.branch ? "_" + review.branch : ""}`.replace(/[^\w.-]+/g, "-").slice(0, 60);
    // The unit tests the AI wrote are saved next to the report, so the tester can hand them to the developer.
    for (const t of review.aiTests?.results || []) {
      if (t.content) {
        const saved = path.join(dir, "generated-tests", t.test.replace(/[\\/]+/g, "__"));
        await fs.mkdir(path.dirname(saved), { recursive: true });
        await fs.writeFile(saved, t.content, "utf8");
        t.saved = `/reports/${runId}/generated-tests/${encodeURIComponent(path.basename(saved))}`;
      }
      delete t.content;
    }
    onStatus("Writing the Excel and Word reports…");
    const excel = await writeReviewSheet(review, dir, `Code-Review_${name}.xlsx`);
    const word = await writeReviewDoc(review, dir, `Code-Review_${name}.docx`);
    const result = {
      ...review, runId, target: `${review.folder}${review.branch ? ` (${review.branch})` : ""}`, issueCount: review.findings.length,
      runnerError: review.stopped ? "You stopped the review before it finished. The report holds what was found up to that point." : null,
      artifacts: { excel: `/reports/${runId}/${path.basename(excel)}`, word: `/reports/${runId}/${path.basename(word)}`, directory: dir }
    };
    await fs.writeFile(path.join(dir, "review.json"), JSON.stringify(result, null, 2), "utf8");
    await saveStatus(scan, { status: "completed", result });
    scan.result = result;
    scan.status = "completed";
    scan.message = "Review completed.";
    console.log(`[review] ${id} finished: ${result.issueCount} finding(s). Reports in ${dir}`);
  } catch (err) {
    scan.status = "failed";
    scan.error = err.message;
    console.error(`[review] ERROR ${id} failed: ${err.stack || err.message}`);
    await saveStatus(scan, { status: "failed", error: err.message }).catch(() => {});
  } finally {
    running.delete(id);
  }
});

// ---- frontend + backend tested together: both branches reviewed, started from temporary copies and tested in the browser ----
const refName = z.string().trim().max(200).regex(/^(?!-)[\w./@+-]*$/, "A branch name has characters git does not allow.");
const sideSchema = z.object({
  folder: z.string().trim().min(3, "Fill in both project folders.").max(500),
  branch: refName.optional().default(""),
  base: refName.min(1, "Choose the branch to compare with for both projects."),
  fetch: z.boolean().default(true),
  script: z.string().trim().max(60).regex(/^[\w:.-]*$/, "The start script name may only contain letters, digits, : . - and _.").optional().default(""),
  port: z.number().int().min(1024).max(65535).optional(),
  envFile: z.string().trim().max(500).optional().default(""),
  apiVar: z.string().trim().max(80).regex(/^([A-Za-z_][A-Za-z0-9_]*)?$/, "The API setting name may only contain letters, digits and _.").optional().default("")
}).strict();
const togetherSchema = z.object({
  backend: sideSchema,
  frontend: sideSchema,
  website: z.object({
    username: z.string().max(300).optional().default(""),
    password: z.string().max(500).optional().default(""),
    totpSecret: z.string().max(600).optional().default(""),
    codeFrom: z.enum(["inbox", "manual"]).default("inbox"),
    // The same account choices as the website test: register a new account for the browser test too.
    autoRegister: z.boolean().default(false),
    registerEmail: z.union([z.literal(""), z.string().email("The registration email is not a valid email address.").max(300)]).optional().default(""),
    registerCodeFrom: z.enum(["inbox", "manual"]).default("inbox"),
    instructions: z.string().max(4000).optional().default(""),
    allowMutations: z.boolean().default(false),
    headless: z.boolean().optional(),
    testTypes: z.array(z.enum(["functional", "ui", "accessibility", "security", "performance"])).max(5).optional()
  }).strict().default({}),
  checks: z.object({
    runChecks: z.boolean().default(true),
    aiTests: z.boolean().default(false),
    useAi: z.boolean().default(false),
    checkPackages: z.boolean().default(true)
  }).strict().default({}),
  doc: z.object({
    source: z.string().max(200).optional().default(""),
    title: z.string().max(120).optional().default(""),
    requirements: z.array(z.object({ id: z.string().trim().min(1).max(24), text: z.string().trim().max(1000), untestable: z.string().max(400).optional().default("") }).strict()).max(200),
    steps: z.array(z.object({ action: z.string().trim().min(1).max(4000), expected: z.string().trim().max(800).optional().default(""), waitSeconds: z.number().int().min(0).max(900).default(0) }).strict()).max(60).optional().default([])
  }).strict().optional()
}).strict();

/** The AI's unit tests next to the report (as text files), and their contents out of the saved result. */
async function saveGeneratedTests(result, dir, runId) {
  for (const t of result.aiTests?.results || []) {
    if (t.content) {
      const saved = path.join(dir, "generated-tests", t.test.replace(/[\\/]+/g, "__"));
      await fs.mkdir(path.dirname(saved), { recursive: true });
      await fs.writeFile(saved, t.content, "utf8");
      t.saved = `/reports/${runId}/generated-tests/${encodeURIComponent(path.basename(saved))}`;
    }
    delete t.content;
  }
}

app.post("/api/together", serverComputerOnly, async (req, res) => {
  if (cannotStart(req.user)) return res.status(429).json({ error: cannotStart(req.user) });
  const parsed = togetherSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid request.", details: [...new Set(parsed.error.issues.map(i => i.message))] });
  const input = parsed.data;
  for (const [name, s] of [["backend", input.backend], ["frontend", input.frontend]]) {
    if (!path.isAbsolute(s.folder)) return res.status(400).json({ error: `Give the full ${name} folder path, for example D:\\Projects\\my-${name}.` });
    try { const info = await repoInfo(s.folder); if (!info.isGit) return res.status(400).json({ error: `The ${name} folder is not a git repository.` }); }
    catch (err) { return res.status(400).json({ error: `${name[0].toUpperCase() + name.slice(1)} folder: ${err.message}` }); }
    if (s.envFile && (!path.isAbsolute(s.envFile) || !(await fs.stat(s.envFile).then(x => x.isFile(), () => false)))) return res.status(400).json({ error: `The ${name} settings file was not found: ${s.envFile}` });
  }
  try { parseTotp(input.website.totpSecret); } catch (e) { return res.status(400).json({ error: e.message }); }
  const id = `together-${Date.now()}`;
  running.set(id, req.user.id);
  try { await db.recordRun(id, req.user.id); } catch (err) { running.delete(id); throw err; }
  const scan = { id, userId: req.user.id, status: "running", message: "Starting…", prompt: null, startedAt: stamp(), startedMs: Date.now(), result: null, error: null, deliverCode: null, stop: false, log: [{ time: stamp(), text: "Starting…" }] };
  scans.set(id, scan);
  res.status(202).json({ id, status: "started" });
  const hooks = {
    onStatus: message => {
      scan.message = message;
      const shape = text => String(text).replace(/\d+/g, "#");
      const last = scan.log[scan.log.length - 1];
      if (last && shape(last.text) === shape(message)) Object.assign(last, { time: stamp(), text: message });
      else scan.log.push({ time: stamp(), text: message });
      if (scan.log.length > 200) scan.log.splice(0, scan.log.length - 200);
    },
    stopRequested: () => scan.stop,
    onRunDir: dir => { db.recordRunDir(dir, scan.userId).catch(err => console.error(`[accounts] The owner of the report folder ${dir} could not be saved: ${err.message}`)); },
    log: text => console.log(`[together] ${text}`),
    // The code was read from the yopmail inbox: close the box on the page.
    cancelTwoFactorPrompt: () => scan.deliverCode?.(null),
    requestTwoFactorCode: ({ attempt, reason, kind }) => new Promise(resolve => {
      const finish = code => { clearTimeout(timer); scan.deliverCode = null; scan.prompt = null; scan.status = "running"; resolve(code); };
      const timer = setTimeout(() => finish(null), TWO_FACTOR_TIMEOUT_MS);
      scan.prompt = { attempt, reason, kind: kind === "robot-check" ? "robot-check" : "code", expiresAt: new Date(Date.now() + TWO_FACTOR_TIMEOUT_MS).toISOString() };
      scan.status = "awaiting_2fa";
      scan.deliverCode = finish;
    })
  };
  try {
    const usage = newUsage();
    const result = await withUsage(usage, () => runTogether(input, hooks));
    if (usage.questions) result.aiUsage = usage;
    if (usage.questions) console.log(`[ai] ${scan.id || ""} ${usage.questions} questions, ${usage.input} tokens read, ${usage.output} written`);
    result.startedAt = scan.startedAt;
    result.finishedAt = stamp();
    result.durationMs = Date.now() - scan.startedMs;
    const runId = `together_${fileStamp()}-${crypto.randomBytes(3).toString("hex")}`;
    await db.recordRunDir(runId, scan.userId);
    const dir = path.join(await ownFolder(scan.userId), runId); // in the folder of the user who started it
    await fs.mkdir(dir, { recursive: true });
    await saveGeneratedTests(result, dir, runId);
    const more = [];
    for (const [side, text] of Object.entries(result.logs || {})) {
      if (!text) continue;
      await fs.writeFile(path.join(dir, `${side}-output.log`), text, "utf8");
      more.push({ label: `${side[0].toUpperCase() + side.slice(1)} output`, href: `/reports/${runId}/${side}-output.log` });
    }
    if (result.website?.artifacts?.excel) more.push({ label: "Browser test bugs (Excel, with screenshots)", href: result.website.artifacts.excel });
    if (result.website?.artifacts?.word) more.push({ label: "Browser test report (Word)", href: result.website.artifacts.word });
    const name = [result.sides.backend.branch, result.sides.frontend.branch].join("_").replace(/[^\w.-]+/g, "-").slice(0, 70);
    hooks.onStatus("Writing the Excel and Word reports…");
    const excel = await writeReviewSheet(result, dir, `Together_${name}.xlsx`);
    const word = await writeReviewDoc(result, dir, `Together_${name}.docx`);
    const final = {
      ...result, runId, target: `${result.sides.backend.branch} + ${result.sides.frontend.branch}`, issueCount: result.findings.length,
      runnerError: result.stopped ? "You stopped the run before it finished. The report holds what was found up to that point." : null,
      artifacts: { excel: `/reports/${runId}/${path.basename(excel)}`, word: `/reports/${runId}/${path.basename(word)}`, directory: dir, more }
    };
    await fs.writeFile(path.join(dir, "together.json"), JSON.stringify(final, null, 2), "utf8");
    await saveStatus(scan, { status: "completed", result: final });
    scan.result = final;
    scan.status = "completed";
    scan.message = "Run completed.";
    console.log(`[together] ${id} finished: ${final.issueCount} finding(s). Reports in ${dir}`);
  } catch (err) {
    scan.status = "failed";
    scan.error = err.message;
    console.error(`[together] ERROR ${id} failed: ${err.stack || err.message}`);
    await saveStatus(scan, { status: "failed", error: err.message }).catch(() => {});
  } finally {
    running.delete(id);
  }
});

app.get("/api/scans/status", async (req, res) => {
  const statuses = [];
  for (const run of await db.listRuns({ userId: req.user.isAdmin ? null : req.user.id, limit: 20 })) {
    try { statuses.push(JSON.parse(await fs.readFile(path.join(userFolder(run.userId), `${run.id}-status.json`), "utf8"))); } catch {}
  }
  res.json({ running: [...running.values()].includes(req.user.id), scans: statuses });
});

// Earlier runs for the "Previous runs" list, newest first, and the run in progress (so a refreshed page can follow it again).
app.get("/api/history", async (req, res) => {
  const runs = [];
  // A run that is still going has no saved result yet, so a few more are asked for than are shown.
  for (const run of await db.listRuns({ userId: req.user.isAdmin ? null : req.user.id, limit: req.user.isAdmin ? 100 : 40 })) {
    if (runs.length >= (req.user.isAdmin ? 40 : 15)) break; // the super admin's list holds everybody's runs
    const name = `${run.id}-status.json`;
    try {
      const saved = JSON.parse(await fs.readFile(path.join(userFolder(run.userId), name), "utf8"));
      const r = saved.result || {};
      runs.push({
        id: name.replace(/-status\.json$/, ""), status: saved.status, error: saved.error || r.runnerError || null,
        target: r.target || "", startedAt: r.startedAt || "", finishedAt: r.finishedAt || "", issueCount: r.issueCount ?? null,
        scenario: r.scenario?.name || null, excel: r.artifacts?.excel || null, word: r.artifacts?.word || null,
        kind: name.startsWith("review-") ? "code-review" : name.startsWith("together-") ? "together" : "website", what: r.what || null,
        owner: run.userId === req.user.id ? null : run.owner // the super admin sees whose run it is
      });
    } catch {}
  }
  res.json({ currentId: [...running].find(([, userId]) => userId === req.user.id)?.[0] || null, runs });
});

// One earlier run, as it was shown when it finished (for "View" in the previous-runs list).
app.get("/api/history/:id", async (req, res) => {
  if (!/^(scan|review|together)-\d+$/.test(req.params.id) || !maySee(req.user, await db.runOwner(req.params.id))) return res.status(404).json({ error: "Unknown run." });
  try {
    const saved = JSON.parse(await fs.readFile(path.join(userFolder(await db.runOwner(req.params.id)), `${req.params.id}-status.json`), "utf8"));
    if (!saved.result) return res.status(404).json({ error: saved.error || "This run left no result." });
    res.json(saved.result);
  } catch {
    res.status(404).json({ error: "The files of this run are no longer on this computer." });
  }
});

app.post("/api/scans/:id/stop", (req, res) => {
  const scan = scans.get(req.params.id);
  if (!scan || !maySee(req.user, scan.userId)) return res.status(404).json({ error: "Unknown scan." });
  if (!running.has(scan.id)) return res.status(409).json({ error: "This run has already finished." });
  scan.stop = true;
  scan.message = "Stopping after the action in hand…";
  scan.log.push({ time: stamp(), text: "Stop requested." });
  scan.deliverCode?.(null); // do not keep waiting for a code
  res.json({ ok: true });
});

app.get("/api/scans/:id", (req, res) => {
  const scan = scans.get(req.params.id);
  if (!scan || !maySee(req.user, scan.userId)) return res.status(404).json({ error: "Unknown scan." });
  res.json(publicScan(scan));
});

app.post("/api/scans/:id/2fa", (req, res) => {
  const scan = scans.get(req.params.id);
  if (!scan || !maySee(req.user, scan.userId)) return res.status(404).json({ error: "Unknown scan." });
  const parsed = codeSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Enter the code shown by your authenticator, SMS or email." });
  if (!scan.deliverCode) return res.status(409).json({ error: "This scan is not waiting for a 2FA code." });
  scan.message = "2FA code received.";
  scan.deliverCode(parsed.data.code);
  res.json({ ok: true });
});

app.get("/reports/:runId/:file", async (req, res) => {
  if (!/^[a-zA-Z0-9._-]+$/.test(req.params.runId) || !/^[a-zA-Z0-9._-]+$/.test(req.params.file)) return res.sendStatus(400);
  const owner = await db.runDirOwner(req.params.runId);
  if (!maySee(req.user, owner)) return res.sendStatus(404);
  const base = path.join(userFolder(owner), req.params.runId, req.params.file); // the file lies in its owner's folder
  if (!base.startsWith(REPORTS + path.sep)) return res.sendStatus(400);
  try {
    await fs.access(base);
    res.sendFile(base);
  } catch { res.sendStatus(404); }
});

// Unit tests the AI wrote during a code review: always downloaded as plain text, never run by the browser.
app.get("/reports/:runId/generated-tests/:file", async (req, res) => {
  if (!/^(review|together)_[a-zA-Z0-9._-]+$/.test(req.params.runId) || !/^[a-zA-Z0-9._-]+$/.test(req.params.file)) return res.sendStatus(400);
  const owner = await db.runDirOwner(req.params.runId);
  if (!maySee(req.user, owner)) return res.sendStatus(404);
  const file = path.join(userFolder(owner), req.params.runId, "generated-tests", req.params.file);
  if (!file.startsWith(REPORTS + path.sep)) return res.sendStatus(400);
  try {
    const text = await fs.readFile(file, "utf8");
    res.set({ "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff", "Content-Disposition": `attachment; filename="${req.params.file}"` }).send(text);
  } catch { res.sendStatus(404); }
});

// Everything under /api answers in JSON, also when something goes wrong: the page shows the message instead of failing
// with "Unexpected token '<'" on an HTML error page.
app.use("/api", (req, res) => res.status(404).json({ error: `The tool has no function at ${req.method} ${req.originalUrl.slice(0, 80)}. If the tool was just updated, refresh this page (Ctrl+F5).` }));
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const wantsApi = String(req.originalUrl || "").startsWith("/api");
  const tooBig = err.type === "entity.too.large" || err.status === 413;
  const badJson = err.type === "entity.parse.failed" || (err instanceof SyntaxError && err.status === 400);
  const message = tooBig ? `The request is too large for the tool (limit ${err.limit ? Math.round(err.limit / 1024 / 1024 * 10) / 10 + " MB" : "reached"}). Use a smaller document, or fewer steps.`
    : badJson ? "The request could not be read (it was cut off or damaged). Try again."
    : "The tool hit an error it did not expect. The reason is in the terminal where it runs.";
  if (!tooBig && !badJson) console.error("[server]", err);
  if (wantsApi) return res.status(tooBig ? 413 : badJson ? 400 : 500).json({ error: message });
  res.status(tooBig ? 413 : badJson ? 400 : 500).type("text/plain").send(message);
});

let listenTries = 0;
await sortResultsByUser();
const accounts = await db.userCount();
const listener = app.listen(port, HOST, () => {
  console.log(`Universal Website QA Agent running at http://127.0.0.1:${port}`);
  console.log(`Accounts are kept in the ${db.databaseLabel}.`);
  console.log(accounts
    ? `Accounts: ${accounts}. Everybody signs in and uses their own AI keys (My account). Up to ${MAX_PARALLEL_RUNS} runs at once.`
    : `No account yet: open http://127.0.0.1:${port} on this computer and create the super admin account.`);
  console.log(`Times are shown in ${zoneLabel} (${zoneName}). It is now ${stamp()}.`);
  console.log(SHARED
    ? `Other computers can open the tool (HOST=${HOST}). Passwords travel unprotected unless HTTPS is put in front of it; set HEADLESS=true, because nobody sees this computer's browser window.`
    : "Only this computer can open the tool. To let other computers sign in, set HOST=0.0.0.0 in the .env file.");
});
// A busy port is the usual mistake: the tool is already running (in this or another terminal). Ask the port who is there,
// and say so plainly, instead of a stack trace.
listener.on("error", async err => {
  if (err.code !== "EADDRINUSE") throw err;
  // After a restart (a file under src was saved) the copy that just stopped can hold the port for a moment longer:
  // try again for a few seconds before saying the port is taken.
  if (listenTries++ < 10) { setTimeout(() => listener.listen(port, HOST), 500); return; }
  let ours = false;
  try {
    const answer = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2000) });
    const health = await answer.json();
    ours = health?.ok === true && "aiProvider" in health;
  } catch {}
  if (ours) {
    console.error(`
The QA Agent is ALREADY RUNNING on port ${port} (started earlier, in this or another terminal).
`
      + `  Open it here: http://127.0.0.1:${port}
`
      + `  You do not need to start it again. To stop it, press Ctrl+C in the terminal where it runs.
`);
  } else {
    console.error(`
Port ${port} is already used by another program, so the QA Agent did not start.
`
      + `  - Start it on a free port (PowerShell):  $env:PORT=3200; npm start
`
      + `  - Or find the program that holds the port:  Get-NetTCPConnection -LocalPort ${port} -State Listen | Select LocalAddress,OwningProcess
`);
  }
  process.exit(1);
});
