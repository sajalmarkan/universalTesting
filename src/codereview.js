// Code review and testing of a project on this computer: the whole project, what the current branch (or the
// uncommitted work) changed, or a branch someone already pushed. The review itself only READS the code.
// When the tester also asks to run the checks, the code is installed and run in a temporary copy (branchtest.js),
// never in the tester's own folder; nothing is ever committed or pushed.
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { askAi, aiConfig, NO_KEY, pickFilesForRequirements, checkRequirementsInCode } from "./ai-planner.js";
import { gitIn, prepareCopy, readEnvFile, runProjectChecks } from "./branchtest.js";
import { runAiTests } from "./aitests.js";

const run = (cmd, args, opts = {}) => new Promise(resolve => {
  execFile(cmd, args, { maxBuffer: 64 * 1024 * 1024, windowsHide: true, timeout: 120000, ...opts }, (err, stdout, stderr) => resolve({ ok: !err, code: err?.code ?? 0, stdout: String(stdout || ""), stderr: String(stderr || "") }));
});
const git = (dir, args) => run("git", ["-C", dir, ...args]);
const SAFE_REF = /^(?!-)[\w./@+-]{1,200}$/;

const SKIP_DIRS = /(^|[\\/])(node_modules|\.git|dist|build|out|coverage|vendor|\.next|\.nuxt|\.cache|\.turbo|target|bin|obj|__pycache__|\.venv|venv|bower_components|reports|test-results|playwright-report)([\\/]|$)/i;
const CODE_EXT = /\.(m?js|cjs|jsx|ts|tsx|vue|svelte|py|java|kt|php|rb|go|cs|sql|sh|ps1|ya?ml|json|xml|properties|html?|ejs|hbs|env|ini|conf|config|tf)$/i;
const MAX_FILE_BYTES = 400 * 1024;
const MAX_FILES = Number(process.env.REVIEW_MAX_FILES || 3000);

// ---------- git ----------

/** What the folder is: a git repository (with its branches) or a plain folder. */
export async function repoInfo(folder) {
  const dir = path.resolve(String(folder || "").trim());
  const stat = await fs.stat(dir).catch(() => null);
  if (!stat?.isDirectory()) throw new Error("This folder does not exist on this computer, or it is not a folder.");
  const top = await git(dir, ["rev-parse", "--show-toplevel"]);
  if (!top.ok) return { folder: dir, isGit: false, branches: [], current: "", suggestedBase: "" };
  const root = path.resolve(top.stdout.trim());
  const current = (await git(root, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
  const refs = (await git(root, ["for-each-ref", "--format=%(refname:short)", "refs/heads", "refs/remotes"])).stdout.split(/\r?\n/).map(s => s.trim()).filter(s => s && !/\/HEAD$/.test(s) && s !== "origin");
  const branches = [...new Set(refs)].slice(0, 300);
  const suggestedBase = ["dev", "develop", "development", "origin/dev", "origin/develop", "origin/development", "main", "master", "origin/main", "origin/master"].find(b => branches.includes(b) && b !== current) || "";
  const status = (await git(root, ["status", "--porcelain"])).stdout.split(/\r?\n/).filter(Boolean).length;
  // Who worked on each branch and when: the author and date of its latest commit (git does not record who created a branch).
  const branchInfo = {};
  for (const line of (await git(root, ["for-each-ref", "--format=%(refname:short)%09%(authorname)%09%(committerdate:unix)%09%(subject)", "refs/heads", "refs/remotes"])).stdout.split(/\r?\n/)) {
    const [name, author, when, subject] = line.split("\t");
    if (name && branches.includes(name)) branchInfo[name] = { author: (author || "").slice(0, 80), date: Number(when) * 1000 || 0, subject: (subject || "").slice(0, 120) };
  }
  const me = (await git(root, ["config", "user.name"])).stdout.trim().slice(0, 80);
  return { folder: root, isGit: true, current, branches, suggestedBase, uncommitted: status, branchInfo, me };
}

/** Line numbers added or changed in each file, from a "git diff -U0" text. */
function addedLines(diffText) {
  const out = new Map();
  let file = null;
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("+++ ")) { file = line === "+++ /dev/null" ? null : line.slice(4).replace(/^b\//, ""); if (file && !out.has(file)) out.set(file, new Set()); continue; }
    const m = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
    if (m && file) { const start = Number(m[1]); const count = m[2] === undefined ? 1 : Number(m[2]); for (let i = 0; i < count; i++) out.get(file).add(start + i); }
  }
  return out;
}

/**
 * The files to review and, for a branch or uncommitted review, the lines that changed in each.
 * @returns {{ root, files: {path, lines: Set<number>|null, status}[], base?, mergeBase?, branch?, note }}
 */
/** A branch name as git knows it. For a pushed branch the remote copy (origin/…) is preferred: it is what was pushed. */
async function resolveRef(root, name, preferRemote) {
  const tries = preferRemote && !/^origin\//.test(name) ? [`origin/${name}`, name] : [name, `origin/${name}`];
  for (const ref of tries) if ((await git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).ok) return ref;
  return null;
}

async function collectFiles({ folder, scope, base, branch }) {
  const info = await repoInfo(folder);
  const root = info.folder;
  if (scope !== "all" && !info.isGit) throw new Error("This folder is not a git repository, so there is no branch to compare. Choose \"Whole project\" instead.");
  const files = [];
  const add = (rel, lines, status) => {
    const norm = rel.replace(/\\/g, "/");
    if (SKIP_DIRS.test(norm) || !(CODE_EXT.test(norm) || /(^|\/)(\.env(\..+)?|Dockerfile|\.npmrc)$/i.test(norm))) return;
    if (/\.min\.(js|css)$/i.test(norm) || /(package-lock|yarn\.lock|pnpm-lock)/i.test(norm)) return;
    files.push({ path: norm, lines, status });
  };
  if (scope === "all") {
    if (info.isGit) {
      const listed = (await git(root, ["ls-files", "--cached", "--others", "--exclude-standard"])).stdout.split(/\r?\n/).filter(Boolean);
      for (const f of listed) add(f, null, "file");
    } else {
      const walk = async dir => {
        if (files.length >= MAX_FILES) return;
        for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
          const full = path.join(dir, entry.name);
          const rel = path.relative(root, full);
          if (entry.isDirectory()) { if (!SKIP_DIRS.test(rel + "/")) await walk(full); } else add(rel, null, "file");
        }
      };
      await walk(root);
    }
    return { root, info, files: files.slice(0, MAX_FILES), note: files.length > MAX_FILES ? `Only the first ${MAX_FILES} files were reviewed.` : "" };
  }

  if (scope === "published") {
    // A branch already pushed: everything it changed since it split from the base, read from git, not from disk.
    if (!SAFE_REF.test(branch || "")) throw new Error("Choose the pushed branch to review.");
    if (!SAFE_REF.test(base || "")) throw new Error("Choose the branch to compare with (the branch it was made from, for example dev).");
    const ref = await resolveRef(root, branch, true);
    if (!ref) throw new Error(`The branch "${branch}" was not found. Press "Refresh branches" under the folder after a git fetch, or pick it from the list.`);
    const baseRef = await resolveRef(root, base, true);
    if (!baseRef) throw new Error(`The branch "${base}" was not found in this repository. Pick one from the list.`);
    const mb = await git(root, ["merge-base", baseRef, ref]);
    if (!mb.ok) throw new Error(`"${ref}" and "${baseRef}" have no common history, so they cannot be compared.`);
    const mergeBase = mb.stdout.trim();
    const diff = await git(root, ["-c", "core.quotepath=off", "diff", "-U0", "--no-color", "--no-ext-diff", "-M", mergeBase, ref, "--"]);
    if (!diff.ok) throw new Error(`git could not compare the branches: ${diff.stderr.trim().slice(0, 200)}`);
    const changed = addedLines(diff.stdout);
    for (const row of (await git(root, ["-c", "core.quotepath=off", "diff", "--name-status", "-M", mergeBase, ref, "--"])).stdout.split(/\r?\n/).filter(Boolean)) {
      const parts = row.split("\t");
      if (parts[0][0] === "D") continue;
      add(parts[parts.length - 1], changed.get(parts[parts.length - 1]) || new Set(), parts[0][0] === "A" ? "added" : parts[0][0] === "R" ? "renamed" : "changed");
    }
    const [hash, author, date, subject] = (await git(root, ["log", "-1", "--format=%h%x09%an%x09%ad%x09%s", "--date=short", ref])).stdout.trim().split("\t");
    return { root, info, files, base: baseRef, mergeBase, branch: ref, ref, commit: { hash, author, date, subject: (subject || "").slice(0, 160) }, note: "" };
  }

  let from = "HEAD", mergeBase = "";
  if (scope === "branch") {
    if (!SAFE_REF.test(base || "")) throw new Error("Choose the branch to compare with (the branch your branch was made from, for example dev).");
    let ref = base;
    if (!(await git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).ok) {
      if ((await git(root, ["rev-parse", "--verify", "--quiet", `origin/${ref}^{commit}`])).ok) ref = `origin/${ref}`;
      else throw new Error(`The branch "${base}" was not found in this repository. Pick one from the list.`);
    }
    const mb = await git(root, ["merge-base", ref, "HEAD"]);
    if (!mb.ok) throw new Error(`"${info.current}" and "${base}" have no common history, so they cannot be compared.`);
    mergeBase = mb.stdout.trim();
    from = mergeBase;
  }
  // Tracked files: everything between the starting point and the files on disk now (committed and uncommitted work).
  const diff = await git(root, ["-c", "core.quotepath=off", "diff", "-U0", "--no-color", "--no-ext-diff", "-M", from, "--"]);
  if (!diff.ok) throw new Error(`git could not compare the changes: ${diff.stderr.trim().slice(0, 200)}`);
  const changed = addedLines(diff.stdout);
  const names = (await git(root, ["-c", "core.quotepath=off", "diff", "--name-status", "-M", from, "--"])).stdout.split(/\r?\n/).filter(Boolean);
  for (const row of names) {
    const parts = row.split("\t");
    const status = parts[0][0];
    if (status === "D") continue; // a deleted file has nothing left to review
    const rel = parts[parts.length - 1];
    add(rel, changed.get(rel) || new Set(), status === "A" ? "added" : status === "R" ? "renamed" : "changed");
  }
  // New files git does not know yet: every line is new.
  const untracked = (await git(root, ["-c", "core.quotepath=off", "ls-files", "--others", "--exclude-standard"])).stdout.split(/\r?\n/).filter(Boolean);
  for (const rel of untracked) add(rel, null, "new, not committed");
  return { root, info, files, base, mergeBase, branch: info.current, note: "" };
}

// ---------- checks that need no AI ----------

const mask = value => { const v = String(value); return v.length <= 6 ? "****" : `${v.slice(0, 4)}****${v.length > 12 ? v.slice(-2) : ""}`; };
const PLACEHOLDER = /process\.env|import\.meta\.env|os\.environ|getenv|config\.|\$\{|\{\{|<[^>]*>|example|sample|dummy|changeme|change_me|your[_-]|xxx|\*\*\*|placeholder|redacted|test(ing)?123|password123|^\s*$/i;

const SECRETS = [
  { id: "aws-key", title: "AWS access key in the code", re: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { id: "private-key", title: "Private key in the code", re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY-----/g },
  { id: "google-key", title: "Google API key in the code", re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { id: "github-token", title: "GitHub token in the code", re: /\b(gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})\b/g },
  { id: "slack-token", title: "Slack token in the code", re: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g },
  { id: "stripe-key", title: "Stripe secret key in the code", re: /\b(sk|rk)_live_[0-9a-zA-Z]{20,}\b/g },
  { id: "openai-key", title: "AI service key in the code", re: /\b(sk-(?:proj-|ant-)?[A-Za-z0-9_-]{24,})\b/g },
  { id: "jwt", title: "Login token (JWT) in the code", re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { id: "db-url", title: "Database address with a password in the code", re: /\b(?:mongodb(?:\+srv)?|postgres(?:ql)?|mysql|mariadb|redis|amqps?|mssql):\/\/[^:\s/'"]+:([^@\s'"]+)@/gi, group: 1 },
  { id: "password", title: "Password or secret written in the code", re: /(?<![#\w.-])\w*(password|passwd|passphrase|pwd|secret|api[_-]?key|apikey|access[_-]?token|auth[_-]?token|private[_-]?key|smtp[_-]?pass)\w*["']?\s*[:=]\s*["'`]([^"'`\s]{6,})["'`]/gi, group: 2 }
];

// Each rule: what to look for on one line, how bad it is, and what to do instead.
const RULES = [
  { id: "eval", sev: "High", owasp: "A03 Injection", title: "Code run from a string (eval / new Function)", re: /\beval\s*\(|\bnew\s+Function\s*\(|setTimeout\s*\(\s*["'`]/, why: "If any part of the string comes from a user, they can run their own code on the server or in the browser.", fix: "Remove eval / new Function; use JSON.parse for data or a lookup table for dynamic choices." },
  { id: "cmd-injection", sev: "High", owasp: "A03 Injection", title: "Shell command built from variables", re: /\b(exec|execSync|spawn|spawnSync|execFile|execFileSync)\s*\(\s*(`[^`]*\$\{|["'][^"']*["']\s*\+|\w+\s*\+)/, why: "Text joined into a shell command lets a user add their own commands (for example \"; rm -rf /\").", fix: "Use execFile/spawn with the program and each argument as separate array items, never one joined string, and validate the values." },
  { id: "cmd-shell-true", sev: "High", owasp: "A03 Injection", title: "Command run through the shell", re: /shell\s*[:=]\s*true|subprocess\.\w+\([^)]*shell\s*=\s*True|Runtime\.getRuntime\(\)\.exec\(/, why: "Running through the shell makes every variable in the command a possible injection point.", fix: "Pass the program and its arguments as a list and turn the shell off." },
  { id: "sql-injection", sev: "High", owasp: "A03 Injection", title: "SQL query built from variables", re: /\b(query|execute|raw|exec|prepare)\s*\(\s*(`[^`]*\b(SELECT|INSERT|UPDATE|DELETE|WHERE)\b[^`]*\$\{|["'][^"']*\b(SELECT|INSERT|UPDATE|DELETE|WHERE)\b[^"']*["']\s*\+)|["'`]\s*(SELECT|INSERT INTO|UPDATE|DELETE FROM)\b[^"'`]*["'`]\s*\+\s*\w|`\s*(SELECT|INSERT INTO|UPDATE|DELETE FROM)\b[^`]*\$\{/i, why: "Values joined into SQL let a user change the query: read other users' data, log in without a password, or delete tables.", fix: "Use parameterised queries (placeholders such as ? or $1, or the ORM's replacements) for every value." },
  { id: "nosql-injection", sev: "High", owasp: "A03 Injection", title: "Database query taken straight from the request", re: /\.(find|findOne|findOneAndUpdate|updateOne|updateMany|deleteOne|deleteMany|countDocuments|aggregate)\s*\(\s*req\.(body|query|params)\s*[,)]/, why: "A user can send operators such as {\"$ne\": null} or {\"$gt\": \"\"} and match records they should not see.", fix: "Build the filter yourself from named, type-checked fields (String(req.body.email)), or use a sanitiser such as express-mongo-sanitize." },
  { id: "mongo-where", sev: "Medium", owasp: "A03 Injection", title: "MongoDB $where used", re: /["']?\$where["']?\s*:/, why: "$where runs JavaScript inside the database; with user input it is code injection.", fix: "Replace $where with normal query operators." },
  { id: "xss-html", sev: "Medium", owasp: "A03 Injection (XSS)", title: "HTML inserted without escaping", re: /dangerouslySetInnerHTML|\.innerHTML\s*=(?!\s*["'`]\s*["'`]\s*;?)|\.outerHTML\s*=|document\.write\s*\(|\bv-html\s*=|\.insertAdjacentHTML\s*\(|\$\(\s*[^)]+\)\.html\s*\((?!\s*\))/, why: "If the HTML contains user data, a user can store a script that runs in other users' browsers and steals their session.", fix: "Insert text (textContent, normal JSX), or clean the HTML first with a sanitiser such as DOMPurify." },
  { id: "path-traversal", sev: "High", owasp: "A01 Broken access control", title: "File path taken from the request", re: /\b(readFile|readFileSync|createReadStream|sendFile|download|unlink|unlinkSync|writeFile|writeFileSync|rm|rmSync|readdir|open)\w*\s*\([^)]*req\.(params|query|body|files?)\b/, why: "A user can send \"../../\" in the name and read or overwrite any file the server can reach (.env, keys, other customers' files).", fix: "Never build paths from request values. Look the file up by id, or use path.basename and check the resolved path is inside the allowed folder." },
  { id: "open-redirect", sev: "Medium", owasp: "A01 Broken access control", title: "Redirect to an address from the request", re: /\b(res\.redirect|redirect|window\.location(\.href)?\s*=|location\.assign)\s*\(?\s*req\.(query|body|params)\b/, why: "Attackers send links to your real site that bounce users to a fake login page.", fix: "Redirect only to paths on your own site, or to addresses from an allow-list." },
  { id: "tls-off", sev: "High", owasp: "A02 Cryptographic failures", title: "Certificate checking turned off", re: /rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED\s*["']?\s*[,=:]\s*["']?0|verify\s*=\s*False|InsecureSkipVerify\s*:\s*true|strictSSL\s*:\s*false/, why: "Anyone on the network path can read and change the traffic, including passwords and tokens.", fix: "Keep certificate checks on; for self-signed test servers add their certificate as trusted instead." },
  { id: "weak-hash", sev: "Medium", owasp: "A02 Cryptographic failures", title: "Weak hashing (MD5 / SHA-1)", re: /createHash\(\s*["'](md5|sha1)["']|\bmd5\s*\(|hashlib\.(md5|sha1)\(|MessageDigest\.getInstance\(\s*"(MD5|SHA-1)"/i, why: "MD5 and SHA-1 are broken: passwords hashed with them are cracked quickly, and signatures can be forged.", fix: "Use bcrypt, scrypt or argon2 for passwords, and SHA-256 or better for other hashes." },
  { id: "weak-random", sev: "Medium", owasp: "A02 Cryptographic failures", title: "Predictable random value used for a secret", re: /Math\.random\(\)[^\n;]*\b(token|otp|password|secret|code|salt|key|nonce|reset)\b|\b(token|otp|password|secret|salt|nonce|resetCode|otpCode)\b[^\n;]*Math\.random\(\)/i, why: "Math.random can be predicted, so OTPs, reset codes or tokens made with it can be guessed.", fix: "Use crypto.randomInt / crypto.randomBytes (Node) or crypto.getRandomValues (browser)." },
  { id: "jwt-hardcoded", sev: "High", owasp: "A07 Identification and authentication failures", title: "Login tokens signed with a secret written in the code", re: /jwt\.sign\s*\([^)]*,\s*["'`][^"'`]{3,}["'`]/, why: "Anyone who sees the code can create valid login tokens for any user, including administrators.", fix: "Read the signing secret from an environment variable or a secrets manager, and rotate the current one." },
  { id: "jwt-decode", sev: "Medium", owasp: "A07 Identification and authentication failures", title: "Login token read without checking its signature", re: /jwt\.decode\s*\(|algorithms\s*:\s*\[[^\]]*["']none["']/, why: "jwt.decode does not check the signature: a user can edit the token (role: admin) and it is still accepted.", fix: "Use jwt.verify with the secret and an explicit algorithms list." },
  { id: "cors-open", sev: "Medium", owasp: "A05 Security misconfiguration", title: "Any website may call this API (open CORS)", re: /\bcors\s*\(\s*\)|origin\s*:\s*(["']\*["']|true)\b|Access-Control-Allow-Origin["']\s*,\s*["']\*/, why: "Other websites can call the API from a logged-in user's browser and read the answers.", fix: "List the exact origins that may call the API." },
  { id: "cookie-flags", sev: "Low", owasp: "A05 Security misconfiguration", title: "Cookie set without HttpOnly / Secure", re: /res\.cookie\s*\((?![^)]*httpOnly)[^)]*\)/i, why: "Without HttpOnly a script injected into the page can read the cookie; without Secure it travels over plain HTTP.", fix: "Set { httpOnly: true, secure: true, sameSite: 'lax' } on session and token cookies." },
  { id: "log-secret", sev: "Medium", owasp: "A09 Logging and monitoring failures", title: "Sensitive value written to the log", re: /\b(console\.(log|info|debug|warn|error)|logger\.\w+|print)\s*\([^)]*\b(password|passwd|token|secret|otp|authorization|cookie|cvv|card)\b/i, why: "Logs are read by many people and kept for long; passwords and tokens in them are a leak.", fix: "Remove the value from the log line or mask it." },
  { id: "regex-user", sev: "Medium", owasp: "A03 Injection", title: "Regular expression built from the request", re: /new\s+RegExp\s*\(\s*req\.(query|body|params)/, why: "A crafted pattern can make the server hang (ReDoS) or match more than intended.", fix: "Escape the value before building the expression, or use a plain text search." },
  { id: "mass-assignment", sev: "Medium", owasp: "A01 Broken access control", title: "Whole request body saved to the database", re: /\.(create|insertOne|insertMany|update|updateOne|findByIdAndUpdate|findOneAndUpdate|bulkCreate|save)\s*\(\s*(\{[^}]*\.\.\.)?req\.body\s*[,)}]/, why: "A user can add fields the form does not show (role, isAdmin, organisationId, balance) and the server saves them.", fix: "Copy only the allowed fields from req.body, or validate it with a strict schema." },
  { id: "idor", sev: "Medium", owasp: "A01 Broken access control", title: "Record fetched by an id from the request (check ownership)", re: /\.(findById|findByPk|findOne|findUnique|get)\s*\(\s*(\{\s*(where\s*:\s*\{\s*)?(_?id|\w*Id)\s*:\s*)?req\.(params|query|body)\.(_?id|\w*Id)\b/, why: "If the code does not also check that the record belongs to the logged-in user or organisation, one customer can read or change another's data by changing the id.", fix: "Add the owner to the query, for example { _id: req.params.id, organisationId: req.user.organisationId }." },
  { id: "route-no-auth", sev: "Low", owasp: "A01 Broken access control", title: "Route with no middleware before its handler (check it needs no login)", re: /\b(router|app)\.(post|put|patch|delete)\s*\(\s*["'`][^"'`]+["'`]\s*,\s*(async\s*)?(\(\s*req|function\s*\(\s*req|req\s*=>)/, why: "A route that changes data with no middleware may be reachable without logging in, unless the whole router is protected elsewhere.", fix: "Make sure an authentication (and permission) check runs before this handler." },
  { id: "deserialize", sev: "High", owasp: "A08 Software and data integrity failures", title: "Unsafe deserialisation", re: /\bpickle\.loads?\(|yaml\.load\((?![^)]*SafeLoader)|\bunserialize\s*\(|ObjectInputStream|node-serialize|serialize\.unserialize/, why: "Loading serialised data from a user can run code on the server.", fix: "Use JSON, or the safe loader (yaml.safe_load), and never deserialise untrusted data." },
  { id: "http-url", sev: "Low", owasp: "A02 Cryptographic failures", title: "Plain HTTP address used", re: /["'`]http:\/\/(?!localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|www\.w3\.org|schemas\.|xmlns)[a-z0-9.-]+\.[a-z]{2,}/i, why: "Data sent over plain HTTP can be read and changed on the way.", fix: "Use https:// for every external address." },
  { id: "debugger", sev: "Low", owasp: "A05 Security misconfiguration", title: "debugger statement left in the code", re: /^\s*debugger\s*;?\s*$/, why: "Debug statements left in shipped code can stop the app and reveal internals.", fix: "Remove it." }
];

const isComment = line => /^\s*(\/\/|#|\*|\/\*|<!--)/.test(line);

/** Every secret on a line replaced by a masked form, so reports and the AI never get the real value. */
export function hideSecrets(text) {
  for (const rule of SECRETS) {
    rule.re.lastIndex = 0;
    text = text.replace(rule.re, (m, ...g) => {
      const v = rule.group ? g[rule.group - 1] : m;
      if (!v || (rule.id === "password" && PLACEHOLDER.test(v))) return m;
      return m.split(v).join(mask(v));
    });
  }
  return text;
}

function snippet(lines, n, hide = []) {
  const from = Math.max(1, n - 2), to = Math.min(lines.length, n + 2);
  const out = [];
  for (let i = from; i <= to; i++) {
    let text = lines[i - 1].slice(0, 220);
    for (const h of hide) if (h) text = text.split(h).join(mask(h));
    text = hideSecrets(text);
    out.push(`${String(i).padStart(4)}${i === n ? " >" : "  "} ${text}`);
  }
  return out.join("\n");
}

function scanFile(rel, text, wanted) {
  const found = [];
  const lines = text.split(/\r?\n/);
  const inScope = n => !wanted || wanted.has(n);
  if (/(^|\/)\.env(\.(?!example|sample|template|dist)[\w-]+)?$/i.test(rel)) {
    found.push({ source: "Secret check", sev: "High", owasp: "A05 Security misconfiguration", title: "Environment file (.env) is part of the code", file: rel, line: 1, code: "(file contents not shown)", why: "A .env file normally holds passwords and keys; once committed, everyone with access to the repository (and its history) has them.", fix: "Remove the file from git (git rm --cached), add .env to .gitignore, and change every secret it contained." });
  }
  for (let i = 0; i < lines.length; i++) {
    const n = i + 1;
    if (!inScope(n)) continue;
    const line = lines[i];
    if (line.length > 3000) continue; // minified or generated
    for (const rule of SECRETS) {
      rule.re.lastIndex = 0;
      let m;
      while ((m = rule.re.exec(line))) {
        const value = rule.group ? m[rule.group] : m[0];
        if (rule.id === "password" && (PLACEHOLDER.test(value) || PLACEHOLDER.test(line) || /^(true|false|null|undefined|string|number|required|optional|password|text|hidden)$/i.test(value) || /^[#.\/]|[\[\]]|^[A-F0-9]{6,8}$/i.test(value))) continue; // selectors, paths, colours
        if (rule.id === "db-url" && PLACEHOLDER.test(value)) continue;
        found.push({ source: "Secret check", sev: rule.id === "jwt" ? "Medium" : "Critical", owasp: "A07 Identification and authentication failures", title: rule.title, file: rel, line: n, code: snippet(lines, n, [value]), why: `A secret (${mask(value)}) is written in the code. Everyone who can read the repository, now or in its history, can use it.`, fix: "Move it to an environment variable or a secrets manager, and change (rotate) this secret: it must be treated as leaked." });
        break;
      }
    }
    if (isComment(line)) continue;
    for (const rule of RULES) {
      if (rule.id === "http-url" && /\.(json|xml|html?|md|ya?ml)$/i.test(rel)) continue;
      if (!rule.re.test(line)) continue;
      found.push({ source: "Pattern check", sev: rule.sev, owasp: rule.owasp, title: rule.title, file: rel, line: n, code: snippet(lines, n), why: rule.why, fix: rule.fix, rule: rule.id });
    }
  }
  return found;
}

/** Known vulnerabilities in the project's npm packages (needs package-lock.json; asks the npm registry). */
async function auditPackages(root, onStatus) {
  const hasPkg = await fs.access(path.join(root, "package.json")).then(() => true, () => false);
  if (!hasPkg) return { findings: [], note: "No package.json in the project root: package check skipped." };
  const hasLock = await fs.access(path.join(root, "package-lock.json")).then(() => true, () => false);
  if (!hasLock) return { findings: [], note: "No package-lock.json: the package check needs it (yarn and pnpm projects are not checked yet)." };
  onStatus?.("Checking the npm packages for known vulnerabilities…");
  const npmCli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  const res = await run(process.execPath, [npmCli, "audit", "--json", "--package-lock-only"], { cwd: root, timeout: 120000 });
  let data = null;
  try { data = JSON.parse(res.stdout); } catch {}
  if (!data?.vulnerabilities) return { findings: [], note: `The package check could not run: ${(data?.error?.summary || res.stderr || "no answer from npm").split("\n")[0].slice(0, 200)}` };
  const SEV = { critical: "Critical", high: "High", moderate: "Medium", low: "Low", info: "Low" };
  const findings = [];
  for (const [name, v] of Object.entries(data.vulnerabilities)) {
    const advisories = (v.via || []).filter(x => typeof x === "object");
    if (!advisories.length) continue; // only pulled in by another vulnerable package: listed under that one
    const fix = v.fixAvailable === true ? "Run npm audit fix, or update the package." : v.fixAvailable?.name ? `Update ${v.fixAvailable.name} to ${v.fixAvailable.version}${v.fixAvailable.isSemVerMajor ? " (a major version: test the app after updating)" : ""}.` : "No fixed version is published yet: consider replacing the package or limiting how it is used.";
    findings.push({
      source: "Package check", sev: SEV[v.severity] || "Medium", owasp: "A06 Vulnerable and outdated components",
      title: `Vulnerable package: ${name} ${v.range || ""}`.trim(), file: "package.json", line: 0,
      code: advisories.slice(0, 4).map(a => `- ${a.title}${a.url ? ` (${a.url})` : ""}`).join("\n"),
      why: `${name} has ${advisories.length} known vulnerabilit${advisories.length === 1 ? "y" : "ies"}${v.isDirect ? "" : " (it is installed through another package)"}: ${advisories[0].title}.`,
      fix
    });
  }
  return { findings, note: "" };
}

// ---------- AI review (only when switched on) ----------

const AI_SYSTEM = `You are a senior application security reviewer. You receive code from a project on the developer's own computer, with line numbers. Lines marked ">" are the lines the developer added or changed: review THOSE, using the other lines as context.
Report only real security problems a developer should fix before merging: injection (SQL, NoSQL, command, template), broken access control (a record fetched or changed without checking it belongs to the logged-in user or organisation, missing authentication or permission checks, IDOR), authentication and session flaws, secrets in code, unsafe file handling and path traversal, XSS, SSRF, unsafe deserialisation, sensitive data in logs or responses, missing input validation that leads to one of these, race conditions in money or quota logic.
Do NOT report style, naming, performance or test coverage. Do not report a problem you cannot point to in the given lines. Prefer a few certain findings over many guesses.
Return ONLY JSON: {"findings":[{"line":123,"severity":"Critical|High|Medium|Low","type":"OWASP category, e.g. A01 Broken access control","title":"short title","why":"what an attacker can do, concretely","fix":"how to fix it, concretely"}]}. Return {"findings":[]} when there is nothing to report.`;

function forAi(rel, lines, wanted) {
  const marked = n => !wanted || wanted.has(n);
  const keep = new Set();
  lines.forEach((_, i) => { if (marked(i + 1)) for (let k = Math.max(0, i - 25); k <= Math.min(lines.length - 1, i + 25); k++) keep.add(k); });
  const out = [];
  let last = -2;
  for (const i of [...keep].sort((a, b) => a - b)) {
    if (i !== last + 1) out.push("     …");
    let text = lines[i].slice(0, 300);
    text = hideSecrets(text); // secrets never leave the computer
    out.push(`${String(i + 1).padStart(5)}${marked(i + 1) ? ">" : " "} ${text}`);
    last = i;
  }
  return `FILE: ${rel}\n${out.join("\n")}`.slice(0, 14000);
}

async function aiReview(root, files, { onStatus, shouldStop, log }) {
  // root: where the code is read from (the project folder, or the temporary copy of a pushed branch)
  const findings = [];
  const list = files.filter(f => /\.(m?js|cjs|jsx|ts|tsx|vue|svelte|py|java|kt|php|rb|go|cs)$/i.test(f.path)).slice(0, Number(process.env.REVIEW_AI_MAX_FILES || 30));
  let done = 0;
  for (const f of list) {
    if (shouldStop?.()) break;
    onStatus?.(`AI review: ${f.path} (${++done} of ${list.length})…`);
    const text = await fs.readFile(path.join(root, f.path), "utf8").catch(() => "");
    if (!text || text.includes("\u0000")) continue;
    const lines = text.split(/\r?\n/);
    try {
      const answer = await askAi({ system: AI_SYSTEM, user: forAi(f.path, lines, f.lines), maxTokens: 2500, onStatus });
      for (const x of (answer?.findings || []).slice(0, 15)) {
        const n = Number(x.line) || 0;
        if (!n || n > lines.length) continue;
        findings.push({ source: "AI review", sev: ["Critical", "High", "Medium", "Low"].includes(x.severity) ? x.severity : "Medium", owasp: String(x.type || "Security").slice(0, 80), title: String(x.title || "Security problem").slice(0, 160), file: f.path, line: n, code: snippet(lines, n), why: String(x.why || "").slice(0, 1200), fix: String(x.fix || "").slice(0, 1200) });
      }
    } catch (err) {
      log?.(`AI review of ${f.path} failed: ${err.message}`);
      if (/quota|429|rate limit|API key|credit/i.test(err.message)) { log?.("AI review stopped: the AI service refused."); break; }
    }
  }
  return { findings, reviewed: done, total: list.length };
}

// ---------- the code against a requirement document (only when one is given) ----------

export const CODE_REQ_STATUS = ["implemented", "partly", "contradicted", "not-found", "not-checked"];
const CODE_FILE = /\.(m?js|cjs|jsx|ts|tsx|vue|svelte|html?|py|java|kt|php|rb|go|cs|sql|prisma|graphql|json)$/i;

/** For each requirement: implemented / partly / contradicted / not found in the code shown, with the place and the evidence. */
async function requirementsReview(root, files, requirements, { scope, what, onStatus, log }) {
  const candidates = files.filter(f => CODE_FILE.test(f.path) && !/(^|\/)(package-lock|yarn\.lock|pnpm-lock)/.test(f.path));
  if (!candidates.length) return requirements.map(r => ({ ...r, status: "not-checked", file: "", line: 0, note: "No code files to check." }));
  onStatus?.(`Checking the code against ${requirements.length} requirement(s): choosing the files…`);
  let picked = candidates.map(f => f.path);
  if (picked.length > 12) {
    try { picked = await pickFilesForRequirements({ requirements, paths: picked, onStatus }); } catch (err) { log?.(`Choosing files for the requirements failed: ${err.message}`); picked = []; }
    if (!picked.length) picked = candidates.filter(f => f.lines).map(f => f.path).slice(0, 12); // the changed files, when the AI could not choose
    if (!picked.length) picked = candidates.slice(0, 12).map(f => f.path);
  }
  // The code shown: changed lines with their surroundings (a branch), or the start of each file (the whole project). Secrets are hidden.
  const parts = [];
  let budget = 70000;
  for (const rel of picked) {
    if (budget <= 0) break;
    const meta = files.find(x => x.path === rel);
    const text = await fs.readFile(path.join(root, rel), "utf8").catch(() => "");
    if (!text || text.includes("\u0000")) continue;
    const lines = text.split(/\r?\n/);
    const block = meta?.lines ? forAi(rel, lines, meta.lines)
      : `FILE: ${rel}\n${lines.slice(0, 400).map((l, i) => `${String(i + 1).padStart(5)}  ${hideSecrets(l.slice(0, 300))}`).join("\n")}`.slice(0, 9000);
    parts.push(block.slice(0, Math.min(block.length, budget)));
    budget -= block.length;
  }
  onStatus?.(`Checking the code against ${requirements.length} requirement(s) (${parts.length} file(s))…`);
  let answers = [];
  try {
    answers = await checkRequirementsInCode({ requirements, code: parts.join("\n\n"), scopeText: `${what}. ${scope === "all" ? "The whole project; only the most relevant files are shown." : "Only what this branch changed is reviewed: a requirement the change does not touch is \"not-found\"."}`, onStatus });
  } catch (err) {
    log?.(`The requirement check failed: ${err.message}`);
    return requirements.map(r => ({ ...r, status: "not-checked", file: "", line: 0, note: `The AI could not check it: ${String(err.message).slice(0, 200)}` }));
  }
  return requirements.map(r => {
    const a = answers.find(x => String(x?.id || "").trim() === r.id) || null;
    const status = a && CODE_REQ_STATUS.includes(a.status) ? a.status : "not-checked";
    const file = a && picked.includes(String(a.file || "")) ? String(a.file) : "";
    return { id: r.id, text: r.text, status, file, line: file ? Math.max(0, Number(a.line) || 0) : 0, note: String(a?.note || (a ? "" : "The AI gave no answer for this requirement.")).slice(0, 800) };
  });
}

// ---------- the review ----------

const RANK = { Critical: 0, High: 1, Medium: 2, Low: 3 };

/**
 * @param {{folder, scope: "branch"|"published"|"uncommitted"|"all", base, branch?, fetch?, useAi, checkPackages, runChecks?, aiTests?, testEnvFile?}} input
 */
export async function runReview(input, { onStatus, shouldStop, log = console.log, keepCopy = false } = {}) {
  // keepCopy: the caller (testing frontend + backend together) gets the installed temporary copy and deletes it itself.
  const scope = ["branch", "published", "uncommitted", "all"].includes(input.scope) ? input.scope : "branch";
  const notes = [];
  const runChecks = Boolean(input.runChecks || input.aiTests); // AI tests need the installed packages
  const envExtra = runChecks ? await readEnvFile(input.testEnvFile) : {}; // read first: a wrong path fails before any work
  if (scope === "published" && input.fetch !== false) {
    const first = await repoInfo(input.folder);
    if (first.isGit) {
      onStatus?.("Getting the latest pushed code (git fetch)…");
      const f = await gitIn(first.folder, ["fetch", "--prune", "--quiet"], { timeout: 180000 });
      if (!f.ok) notes.push(`git fetch did not work, so the copy of the remote branches already on this computer was used (it may be older than what was pushed): ${(f.stderr.trim().split("\n").pop() || "").slice(0, 160)}`);
    }
  }
  onStatus?.("Reading the project…");
  const { root, info, files, base, mergeBase, note, ref, commit } = await collectFiles({ folder: input.folder, scope, base: input.base, branch: input.branch });
  if (note) notes.push(note);
  const what = scope === "branch" ? `changes on "${info.current}" compared with "${base}"`
    : scope === "published" ? `the pushed branch "${ref}" (commit ${commit.hash}) compared with "${base}"`
    : scope === "uncommitted" ? "uncommitted changes" : "the whole project";
  log(`Code review of ${root}: ${what}, ${files.length} file(s).`);
  let findings = [];
  let linesReviewed = 0;
  let ai = null, checks = null, aiTests = null, requirementItems = null;
  let copy = null;
  try {
    if (scope === "published" || runChecks) {
      onStatus?.("Making a temporary copy of the code (your folder is not touched)…");
      copy = await prepareCopy({ root, isGit: info.isGit, ref: scope === "published" ? ref : "HEAD", overlay: scope !== "published", log });
    }
    const readRoot = scope === "published" ? copy.dir : root; // a pushed branch is read from its copy, not from your files
    let i = 0;
    for (const f of files) {
      if (shouldStop?.()) { notes.push("You stopped the review before it finished."); break; }
      if (++i % 25 === 0) onStatus?.(`Checking file ${i} of ${files.length}…`);
      const full = path.join(readRoot, f.path);
      const stat = await fs.stat(full).catch(() => null);
      if (!stat?.isFile() || stat.size > MAX_FILE_BYTES) continue;
      const text = await fs.readFile(full, "utf8").catch(() => "");
      if (!text || text.includes("\u0000")) continue;
      linesReviewed += f.lines ? f.lines.size : text.split(/\r?\n/).length;
      findings.push(...scanFile(f.path, text, f.lines));
    }
    if (input.checkPackages !== false && !shouldStop?.()) {
      const pkgChanged = scope === "all" || files.some(f => /(^|\/)package\.json$/.test(f.path));
      const pkg = await auditPackages(readRoot, onStatus);
      if (pkg.note) notes.push(pkg.note);
      for (const p of pkg.findings) findings.push({ ...p, title: p.title, why: `${p.why}${scope !== "all" && !pkgChanged ? " (Already in the project before these changes.)" : ""}` });
    }
    if (input.useAi && !shouldStop?.()) {
      if (!aiConfig().configured) notes.push(`AI review skipped: ${NO_KEY}.`);
      else {
        ai = await aiReview(readRoot, files, { onStatus, shouldStop, log });
        // The same spot already found by a pattern check: keep one row, with the AI's explanation added.
        for (const x of ai.findings) {
          const twin = findings.find(f => f.file === x.file && Math.abs(f.line - x.line) <= 1 && f.source !== "Package check");
          if (twin) { twin.why += `\nAI review: ${x.why}`; twin.source += " + AI review"; continue; }
          findings.push(x);
        }
      }
    }
    // A requirement document: the code is checked against each requirement.
    if (input.requirements?.length && !shouldStop?.()) {
      if (!aiConfig().configured) notes.push(`Requirement check skipped: ${NO_KEY}.`);
      else {
        requirementItems = await requirementsReview(readRoot, files, input.requirements, { scope, what, onStatus, log });
        // Code that goes against a requirement is a finding too, so it is in the bug list and the reports.
        for (const r of requirementItems.filter(x => x.status === "contradicted")) {
          findings.push({ source: "Requirement check", sev: "High", owasp: "Requirement", title: `${r.id}: the code goes against the requirement`, file: r.file || "(project)", line: r.line || 0, code: "", why: `Requirement ${r.id}: ${r.text}\nWhat the code does: ${r.note}`, fix: "Change the code so it does what the requirement says, or correct the requirement document." });
        }
      }
    }
    // Run the code: install, lint, type check, build, the project's tests, then the AI's own unit tests.
    const hide = Object.values(envExtra);
    if (runChecks && !shouldStop?.()) {
      checks = await runProjectChecks(copy.dir, { changedFiles: files.map(f => f.path), diffScope: scope !== "all", envExtra, hide, mask: hideSecrets, onStatus, shouldStop, log, installOnly: Boolean(input.installOnly) });
      findings.push(...checks.findings);
      notes.push(...checks.notes);
    }
    if (input.aiTests && !shouldStop?.()) {
      if (!aiConfig().configured) notes.push(`AI unit tests skipped: ${NO_KEY}.`);
      else if (!checks?.installed) notes.push("AI unit tests skipped: the project's packages could not be installed, so no test can run.");
      else {
        aiTests = await runAiTests(copy.dir, files, { mask: hideSecrets, hide, envExtra, onStatus, shouldStop, log });
        findings.push(...aiTests.findings);
      }
    }
  } catch (err) {
    if (copy && keepCopy) await copy.cleanup();
    throw err;
  } finally {
    if (copy && !keepCopy) { onStatus?.("Removing the temporary copy…"); await copy.cleanup(); }
  }
  // One row per rule per file: the same mistake repeated on many lines is listed once, with every line.
  const merged = [];
  for (const f of findings) {
    const same = f.rule && merged.find(m => m.rule === f.rule && m.file === f.file);
    if (same) { same.moreLines.push(f.line); continue; }
    merged.push({ ...f, moreLines: [] });
  }
  merged.sort((a, b) => RANK[a.sev] - RANK[b.sev] || a.file.localeCompare(b.file) || a.line - b.line);
  // Security findings are SEC-…, findings from running the code (tests, build, lint) are TST-….
  const seq = { SEC: 0, TST: 0, REQ: 0 };
  const rows = merged.map(f => {
    const kind = /^(Test run|AI unit test)/.test(f.source) ? "TST" : /^Requirement/.test(f.source) ? "REQ" : "SEC";
    return {
      id: `${kind}-${String(++seq[kind]).padStart(3, "0")}`, severity: f.sev, type: f.owasp, title: f.title, file: f.file, line: f.line,
      lines: f.moreLines.length ? [f.line, ...f.moreLines] : [f.line], code: f.code, why: f.why, fix: f.fix, source: f.source
    };
  });
  const counts = Object.fromEntries(["Critical", "High", "Medium", "Low"].map(s => [s, rows.filter(r => r.severity === s).length]));
  const result = {
    kind: "code-review", folder: root, scope, what, branch: scope === "published" ? ref : info.current || "", base: base || "", mergeBase: mergeBase || "",
    commit: commit || null,
    filesReviewed: files.length, linesReviewed, files: files.slice(0, 500).map(f => ({ path: f.path, status: f.status, changedLines: f.lines ? f.lines.size : null })),
    ai: input.useAi ? { used: Boolean(ai), reviewed: ai?.reviewed || 0, total: ai?.total || 0, provider: aiConfig().label } : null,
    run: checks ? { steps: checks.steps, tests: checks.tests, coverage: checks.coverage, settingsFile: Boolean(input.testEnvFile) } : null,
    aiTests: aiTests ? { framework: aiTests.framework, provider: aiConfig().label, results: aiTests.results } : input.aiTests ? { framework: "", provider: aiConfig().label, results: [] } : null,
    counts, findings: rows, notes, stopped: Boolean(shouldStop?.()),
    // Each requirement of the document with what the code shows (only when a document was given).
    requirements: requirementItems ? { source: input.requirementsSource || "", items: requirementItems.map(r => ({ id: r.id, text: r.text, results: { code: { status: r.status, file: r.file, line: r.line, note: r.note } } })) } : null
  };
  // Not saved with the result (not enumerable): the copy, the changed lines and whether it installed, for the caller.
  if (keepCopy) Object.defineProperties(result, {
    copy: { value: copy, enumerable: false },
    installed: { value: Boolean(checks?.installed), enumerable: false },
    changed: { value: files, enumerable: false },
    envExtra: { value: envExtra, enumerable: false }
  });
  return result;
}
