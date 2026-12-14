// Sets a new password for an account, from the computer the tool runs on:   npm run reset-password -- someone@example.com
// For a forgotten super admin password when the tool has no email set up. The new password is printed here only.
import "dotenv/config";
import crypto from "node:crypto";

const email = String(process.argv[2] || "").trim();
if (!email) { console.error("Give the email of the account:  npm run reset-password -- someone@example.com"); process.exit(1); }
const db = await import("../src/db.js");
const user = await db.userByEmail(email);
if (!user) { console.error(`No account has the email ${email}.`); process.exit(1); }
const letters = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
const password = [...crypto.randomBytes(14)].map(n => letters[n % letters.length]).join("");
await db.setPassword(user.id, password);
console.log(`\nNew password for ${user.email}${user.isAdmin ? " (super admin)" : ""}:  ${password}\nSign in at ${user.isAdmin ? "/admin/login" : "/login"} and change it under My account. Every device signed in with this account was signed out.\n`);
process.exit(0);
