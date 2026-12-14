// Accounts, sign-in sessions, each user's own AI keys, and who owns which run. Everything is kept in a MySQL database
// (settings MYSQL_HOST, MYSQL_PORT, MYSQL_USER, MYSQL_PASSWORD and MYSQL_DATABASE in the .env file). AI keys are stored
// encrypted; passwords are stored as a one-way hash and can never be read back.
import mysql from "mysql2/promise";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const setting = (name, fallback = "") => String(process.env[name] ?? "").trim().replace(/^['"]|['"]$/g, "") || fallback;
const DB_NAME = setting("MYSQL_DATABASE", "qa_agent");
const CONNECTION = {
  host: setting("MYSQL_HOST", "127.0.0.1"),
  port: Number(setting("MYSQL_PORT", "3306")),
  user: setting("MYSQL_USER", "root"),
  password: setting("MYSQL_PASSWORD"),
  // A hosted database usually asks for an encrypted connection: MYSQL_SSL=true.
  ...(/^(true|1|yes|on)$/i.test(setting("MYSQL_SSL")) ? { ssl: { rejectUnauthorized: setting("MYSQL_SSL_VERIFY", "true") !== "false" } } : {}),
  charset: "utf8mb4",
  connectTimeout: 10000
};

const TABLES = [
  `CREATE TABLE IF NOT EXISTS users (
    id INT AUTO_INCREMENT PRIMARY KEY,
    email VARCHAR(190) NOT NULL UNIQUE,
    name VARCHAR(120) NOT NULL DEFAULT '',
    pass VARCHAR(255) NOT NULL,
    role VARCHAR(20) NOT NULL DEFAULT 'user',
    active TINYINT(1) NOT NULL DEFAULT 1,
    provider VARCHAR(20) NOT NULL DEFAULT '',
    other_keys TINYINT(1) NOT NULL DEFAULT 1,
    local_ai TINYINT(1) NOT NULL DEFAULT 0,
    created_at VARCHAR(40) NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash CHAR(64) PRIMARY KEY,
    user_id INT NOT NULL,
    expires_at BIGINT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS api_keys (
    user_id INT NOT NULL,
    provider VARCHAR(20) NOT NULL,
    key_enc TEXT NOT NULL,
    model VARCHAR(120) NOT NULL DEFAULT '',
    updated_at VARCHAR(40) NOT NULL,
    PRIMARY KEY (user_id, provider),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS runs (
    id VARCHAR(64) PRIMARY KEY,
    user_id INT NOT NULL,
    started_at BIGINT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS run_dirs (
    dir VARCHAR(190) PRIMARY KEY,
    user_id INT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  // "Forgot password": one row per request. Only a fingerprint of the link's code is kept, never the code itself.
  `CREATE TABLE IF NOT EXISTS password_resets (
    token_hash CHAR(64) PRIMARY KEY,
    user_id INT NOT NULL,
    expires_at BIGINT NOT NULL,
    requested_at BIGINT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
];

/** Connects, makes the database and its tables when they are not there yet, and returns the pool of connections. */
async function connect() {
  if (!/^[A-Za-z0-9_]{1,64}$/.test(DB_NAME)) throw new Error("MYSQL_DATABASE may only contain letters, digits and _.");
  // The database itself is made when the MySQL user is allowed to; otherwise it must exist already.
  try {
    const first = await mysql.createConnection(CONNECTION);
    await first.query(`CREATE DATABASE IF NOT EXISTS \`${DB_NAME}\` CHARACTER SET utf8mb4`).catch(() => {});
    await first.end();
  } catch (err) {
    if (err.code !== "ER_DBACCESS_DENIED_ERROR") throw err;
  }
  const pool = mysql.createPool({ ...CONNECTION, database: DB_NAME, waitForConnections: true, connectionLimit: 10 });
  for (const table of TABLES) await pool.query(table);
  return pool;
}

let pool;
try {
  pool = await connect();
  // Columns added after the first version: what each run tested and how it ended, so the results can be read per user.
  const [have] = await pool.query("SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'runs'", [DB_NAME]);
  const names = new Set(have.map(c => c.name));
  for (const [name, type] of [["kind", "VARCHAR(20) NOT NULL DEFAULT ''"], ["target", "VARCHAR(500) NOT NULL DEFAULT ''"], ["status", "VARCHAR(20) NOT NULL DEFAULT 'running'"], ["issue_count", "INT NULL"], ["error", "VARCHAR(1000) NOT NULL DEFAULT ''"], ["finished_at", "BIGINT NULL"], ["folder", "VARCHAR(190) NOT NULL DEFAULT ''"]]) {
    if (!names.has(name)) await pool.query(`ALTER TABLE runs ADD COLUMN ${name} ${type}`);
  }
  // May this user run tests on the AI of the tool's own computer (Ollama)? The super admin switches it on per user.
  const [userColumns] = await pool.query("SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'users'", [DB_NAME]);
  if (!userColumns.some(c => c.name === "local_ai")) await pool.query("ALTER TABLE users ADD COLUMN local_ai TINYINT(1) NOT NULL DEFAULT 0");
} catch (err) {
  const why = err.code === "ECONNREFUSED" ? `no MySQL server answers at ${CONNECTION.host}:${CONNECTION.port}. Is MySQL started?`
    : err.code === "ER_ACCESS_DENIED_ERROR" ? `MySQL refused the user "${CONNECTION.user}" with this password. Check MYSQL_USER and MYSQL_PASSWORD.`
    : err.code === "ER_BAD_DB_ERROR" ? `the database "${DB_NAME}" does not exist and this MySQL user may not create it. Create it, or change MYSQL_DATABASE.`
    : err.code === "ENOTFOUND" ? `the address "${CONNECTION.host}" was not found. Check MYSQL_HOST.`
    : err.message;
  console.error(`\nThe QA Agent cannot reach its database: ${why}\nThe settings are MYSQL_HOST, MYSQL_PORT, MYSQL_USER, MYSQL_PASSWORD and MYSQL_DATABASE in the .env file.\n`);
  process.exit(1);
}

/** Rows of a SELECT. */
const all = async (sql, values = []) => (await pool.execute(sql, values))[0];
/** The first row of a SELECT, or undefined. */
const one = async (sql, values = []) => (await all(sql, values))[0];
/** An INSERT, UPDATE or DELETE. */
const run = async (sql, values = []) => (await pool.execute(sql, values))[0];

export const databaseLabel = `MySQL database "${DB_NAME}" at ${CONNECTION.host}:${CONNECTION.port}`;

// ---- the secret that locks the AI keys ----
// SECRET_KEY in .env, or a random one made on the first start and kept in data/secret.key. Without the same secret the
// saved keys cannot be read again, so it must be kept (and backed up) together with the database.
function loadSecret() {
  const fromEnv = setting("SECRET_KEY");
  if (fromEnv) return fromEnv;
  const dir = path.resolve(process.env.DATA_DIR || "data");
  const file = path.join(dir, "secret.key");
  try { const kept = fs.readFileSync(file, "utf8").trim(); if (kept) return kept; } catch { /* first start */ }
  const made = crypto.randomBytes(32).toString("hex");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, made, { encoding: "utf8", mode: 0o600 });
  return made;
}
const MASTER = crypto.createHash("sha256").update(loadSecret()).digest();

function lock(text) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", MASTER, iv);
  const body = Buffer.concat([cipher.update(String(text), "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), body.toString("base64")].join(":");
}
function unlock(stored) {
  try {
    const [version, iv, tag, body] = String(stored).split(":");
    if (version !== "v1") return "";
    const decipher = crypto.createDecipheriv("aes-256-gcm", MASTER, Buffer.from(iv, "base64"));
    decipher.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(body, "base64")), decipher.final()]).toString("utf8");
  } catch {
    return ""; // locked with another secret (SECRET_KEY changed or data/secret.key lost): the key must be saved again
  }
}

// ---- passwords ----
function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  return `scrypt$${salt.toString("hex")}$${crypto.scryptSync(String(password), salt, 64).toString("hex")}`;
}
function passwordMatches(password, stored) {
  const [kind, salt, hash] = String(stored).split("$");
  if (kind !== "scrypt" || !salt || !hash) return false;
  const given = crypto.scryptSync(String(password), Buffer.from(salt, "hex"), 64);
  const kept = Buffer.from(hash, "hex");
  return kept.length === given.length && crypto.timingSafeEqual(kept, given);
}
// Compared against when the email is unknown, so a wrong email takes as long to refuse as a wrong password.
const DUMMY_HASH = hashPassword(crypto.randomBytes(12).toString("hex"));

// ---- users ----
const now = () => new Date().toISOString();
const publicUser = u => u ? { id: u.id, email: u.email, name: u.name, role: u.role, active: Boolean(u.active), isAdmin: u.role === "superadmin", localAi: Boolean(u.local_ai), createdAt: u.created_at } : null;

export const userCount = async () => Number((await one("SELECT COUNT(*) AS n FROM users")).n);
export const getUser = async id => Number.isInteger(id) ? publicUser(await one("SELECT * FROM users WHERE id = ?", [id])) : null;
export const firstAdmin = async () => publicUser(await one("SELECT * FROM users WHERE role = 'superadmin' ORDER BY id LIMIT 1"));

// How many tests this person has started: shown on their own profile.
export const runCountOf = async userId => Number((await one("SELECT COUNT(*) AS n FROM runs WHERE user_id = ?", [userId])).n);

export async function listUsers() {
  const rows = await all(`
    SELECT u.*, (SELECT COUNT(*) FROM api_keys k WHERE k.user_id = u.id) AS key_count,
                (SELECT COUNT(*) FROM runs r WHERE r.user_id = u.id) AS run_count,
                (SELECT COUNT(*) FROM password_resets p WHERE p.user_id = u.id) AS reset_count
    FROM users u ORDER BY (u.role = 'superadmin') DESC, u.email`);
  return rows.map(u => ({ ...publicUser(u), keyCount: Number(u.key_count), runCount: Number(u.run_count), askedForPassword: Number(u.reset_count) > 0 }));
}

export async function createUser({ email, name = "", password, role = "user", active = true }) {
  if (await one("SELECT 1 AS found FROM users WHERE email = ?", [String(email).trim()])) throw new Error("An account with this email already exists.");
  const made = await run("INSERT INTO users (email, name, pass, role, active, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    [String(email).trim(), String(name).trim(), hashPassword(password), role === "superadmin" ? "superadmin" : "user", active ? 1 : 0, now()]);
  return getUser(made.insertId);
}

/** Changes the name and/or the email of an account. The email must not belong to another account. */
export async function updateProfile(userId, { email, name }) {
  if (email !== undefined) {
    const clean = String(email).trim();
    if (await one("SELECT 1 AS found FROM users WHERE email = ? AND id <> ?", [clean, userId])) throw new Error("Another account already uses this email.");
    await run("UPDATE users SET email = ? WHERE id = ?", [clean, userId]);
  }
  if (name !== undefined) await run("UPDATE users SET name = ? WHERE id = ?", [String(name).trim(), userId]);
  return getUser(userId);
}

export async function setPassword(userId, password, { keepSession = "" } = {}) {
  await run("UPDATE users SET pass = ? WHERE id = ?", [hashPassword(password), userId]);
  // Every other sign-in of this account ends: a changed password must lock out whoever knew the old one.
  await run("DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?", [userId, keepSession ? tokenHash(keepSession) : ""]);
  await run("DELETE FROM password_resets WHERE user_id = ?", [userId]); // a waiting "forgot password" request is answered by this
}

// ---- "forgot password" ----
const RESET_MS = 60 * 60 * 1000; // a reset link works for one hour
/** The account with this email (switched-off accounts too), or null. */
export const userByEmail = async email => publicUser(await one("SELECT * FROM users WHERE email = ?", [String(email).trim()]));

/** Notes that this user asked for a new password and returns the code for their reset link. */
export async function createReset(userId) {
  await run("DELETE FROM password_resets WHERE user_id = ? OR requested_at < ?", [userId, Date.now() - 7 * 24 * 60 * 60 * 1000]);
  const token = crypto.randomBytes(32).toString("hex");
  await run("INSERT INTO password_resets (token_hash, user_id, expires_at, requested_at) VALUES (?, ?, ?, ?)", [tokenHash(token), userId, Date.now() + RESET_MS, Date.now()]);
  return token;
}

/** Sets the new password when the link's code is still good. Returns the user, or null for a wrong or old code. */
export async function useReset(token, password) {
  const row = await one("SELECT p.user_id FROM password_resets p JOIN users u ON u.id = p.user_id WHERE p.token_hash = ? AND p.expires_at > ? AND u.active = 1", [tokenHash(token), Date.now()]);
  if (!row) return null;
  await setPassword(row.user_id, password); // also ends every sign-in of the account and removes the request
  return getUser(row.user_id);
}

export async function checkPassword(userId, password) {
  const row = await one("SELECT pass FROM users WHERE id = ?", [userId]);
  return Boolean(row) && passwordMatches(password, row.pass);
}

/** Lets a user run tests on the AI of the tool's own computer, or takes that away (and with it their choice of it). */
export async function setLocalAi(userId, on) {
  await run("UPDATE users SET local_ai = ? WHERE id = ?", [on ? 1 : 0, userId]);
  if (on) return;
  await run("DELETE FROM api_keys WHERE user_id = ? AND provider = 'ollama'", [userId]);
  await run("UPDATE users SET provider = '' WHERE id = ? AND provider = 'ollama'", [userId]);
}

export async function setActive(userId, active) {
  await run("UPDATE users SET active = ? WHERE id = ?", [active ? 1 : 0, userId]);
  if (!active) await run("DELETE FROM sessions WHERE user_id = ?", [userId]);
}

export const deleteUser = userId => run("DELETE FROM users WHERE id = ?", [userId]); // sessions, keys and run ownership go with it

// ---- sign-in sessions ----
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const tokenHash = token => crypto.createHash("sha256").update(String(token)).digest("hex");

/** The user for this email and password, or null. A switched-off account cannot sign in. */
export async function signIn(email, password) {
  const row = await one("SELECT * FROM users WHERE email = ?", [String(email).trim()]);
  const ok = passwordMatches(password, row ? row.pass : DUMMY_HASH);
  return row && ok && row.active ? publicUser(row) : null;
}

export async function openSession(userId) {
  await run("DELETE FROM sessions WHERE expires_at < ?", [Date.now()]);
  const token = crypto.randomBytes(32).toString("hex");
  await run("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)", [tokenHash(token), userId, Date.now() + SESSION_MS]);
  return { token, maxAgeMs: SESSION_MS };
}

export async function userOfSession(token) {
  if (!token) return null;
  return publicUser(await one("SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ? AND u.active = 1", [tokenHash(token), Date.now()]));
}

export const closeSession = async token => { if (token) await run("DELETE FROM sessions WHERE token_hash = ?", [tokenHash(token)]); };

// ---- each user's own AI keys ----
/** What the "My account" page shows: never the key itself, only its last 4 characters. */
export async function keySummary(userId) {
  const user = await one("SELECT provider, other_keys FROM users WHERE id = ?", [userId]);
  const keys = (await all("SELECT provider, key_enc, model, updated_at FROM api_keys WHERE user_id = ?", [userId])).map(k => {
    const key = unlock(k.key_enc);
    return { provider: k.provider, model: k.model, updatedAt: k.updated_at, ending: key ? key.slice(-4) : "", unreadable: !key };
  });
  return { provider: user?.provider || "", otherKeys: Boolean(user?.other_keys ?? 1), keys };
}

export async function saveKey(userId, provider, { key, model = "" }) {
  const kept = await one("SELECT key_enc FROM api_keys WHERE user_id = ? AND provider = ?", [userId, provider]);
  if (!key && !kept) throw new Error("Paste the key first.");
  // An empty key box keeps the saved key and changes only the model.
  const locked = key ? lock(key) : kept.key_enc, name = String(model).trim(), at = now();
  await run(`INSERT INTO api_keys (user_id, provider, key_enc, model, updated_at) VALUES (?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE key_enc = ?, model = ?, updated_at = ?`, [userId, provider, locked, name, at, locked, name, at]);
  // The first key a user saves becomes the one their tests run on.
  await run("UPDATE users SET provider = ? WHERE id = ? AND provider = ''", [provider, userId]);
}

export async function deleteKey(userId, provider) {
  await run("DELETE FROM api_keys WHERE user_id = ? AND provider = ?", [userId, provider]);
  const user = await one("SELECT provider FROM users WHERE id = ?", [userId]);
  if (user?.provider === provider) {
    const next = await one("SELECT provider FROM api_keys WHERE user_id = ? ORDER BY updated_at LIMIT 1", [userId]);
    await run("UPDATE users SET provider = ? WHERE id = ?", [next?.provider || "", userId]);
  }
}

export async function setProvider(userId, { provider, otherKeys }) {
  if (provider !== undefined) await run("UPDATE users SET provider = ? WHERE id = ?", [provider, userId]);
  if (otherKeys !== undefined) await run("UPDATE users SET other_keys = ? WHERE id = ?", [otherKeys ? 1 : 0, userId]);
}

/** The AI settings of one user, with the keys unlocked. Used only on the server, for that user's own requests. */
export async function aiSettingsOf(userId) {
  const user = await one("SELECT provider, other_keys, role FROM users WHERE id = ?", [userId]);
  const services = {};
  for (const k of await all("SELECT provider, key_enc, model FROM api_keys WHERE user_id = ?", [userId])) {
    const key = unlock(k.key_enc);
    if (key) services[k.provider] = { key, model: k.model };
  }
  return { userId, provider: user?.provider || "", otherKeys: Boolean(user?.other_keys ?? 1), services, isAdmin: user?.role === "superadmin" };
}

// ---- who owns which run, and how it ended ----
const kindOf = id => id.startsWith("review-") ? "code-review" : id.startsWith("together-") ? "frontend+backend" : "website";
/** Writes the outcome of a run next to its owner: what was tested, how it ended, how many bugs, where its files are. */
export const finishRun = (id, { status, target = "", issueCount = null, error = "", folder = "", finishedAt = Date.now() }) =>
  run("UPDATE runs SET kind = ?, target = ?, status = ?, issue_count = ?, error = ?, finished_at = ?, folder = ? WHERE id = ?",
    [kindOf(id), String(target || "").slice(0, 500), status, Number.isInteger(issueCount) ? issueCount : null, String(error || "").slice(0, 1000), finishedAt, String(folder || "").slice(0, 190), id]);
/** Runs whose outcome is not in the database yet (made before it was kept there). */
export const runsWithoutOutcome = () => all("SELECT id, user_id AS userId FROM runs WHERE finished_at IS NULL");
/** Everything a deleted user leaves behind goes to another account (the super admin). */
export async function handOverRuns(fromUserId, toUserId) {
  await run("UPDATE runs SET user_id = ? WHERE user_id = ?", [toUserId, fromUserId]);
  await run("UPDATE run_dirs SET user_id = ? WHERE user_id = ?", [toUserId, fromUserId]);
}
export const allRunDirs = () => all("SELECT dir, user_id AS userId FROM run_dirs");
export const allRuns = () => all("SELECT id, user_id AS userId FROM runs");
export const recordRun = (id, userId) => run("INSERT IGNORE INTO runs (id, user_id, started_at, kind, status) VALUES (?, ?, ?, ?, 'running')", [id, userId, Date.now(), kindOf(id)]);
export const recordRunDir = async (dir, userId) => { if (dir) await run("INSERT IGNORE INTO run_dirs (dir, user_id) VALUES (?, ?)", [String(dir), userId]); };
export const runOwner = async id => (await one("SELECT user_id FROM runs WHERE id = ?", [id]))?.user_id ?? null;
export const runDirOwner = async dir => (await one("SELECT user_id FROM run_dirs WHERE dir = ?", [dir]))?.user_id ?? null;

/** Run ids, newest first: one user's, or everybody's with the owner's email (for the super admin). */
export async function listRuns({ userId = null, limit = 15 } = {}) {
  const most = Math.max(1, Math.min(200, Math.floor(Number(limit)) || 15)); // a checked whole number, written into the query
  const rows = userId === null
    ? await all(`SELECT r.id, r.user_id AS userId, u.email AS owner FROM runs r JOIN users u ON u.id = r.user_id ORDER BY r.started_at DESC LIMIT ${most}`)
    : await all(`SELECT r.id, r.user_id AS userId, u.email AS owner FROM runs r JOIN users u ON u.id = r.user_id WHERE r.user_id = ? ORDER BY r.started_at DESC LIMIT ${most}`, [userId]);
  return rows;
}

/** Runs and report folders made before accounts existed (or left without an owner) go to the super admin. */
export async function adoptOrphans(reportsDir, adminId) {
  let names = [];
  try { names = fs.readdirSync(reportsDir, { withFileTypes: true }); } catch { return; }
  for (const entry of names) {
    const status = entry.isFile() && entry.name.match(/^((?:scan|review|together)-(\d+))-status\.json$/);
    if (status) await run("INSERT IGNORE INTO runs (id, user_id, started_at) VALUES (?, ?, ?)", [status[1], adminId, Number(status[2])]);
    else if (entry.isDirectory() && !entry.name.startsWith(".") && !/^user-\d+$/.test(entry.name) && entry.name.length <= 190) await run("INSERT IGNORE INTO run_dirs (dir, user_id) VALUES (?, ?)", [entry.name, adminId]);
  }
}
