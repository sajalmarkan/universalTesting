// Uploading a file in a test step: "click Import and upload the 10000_yopmail_users file from the Downloads folder".
// The site's upload button opens the computer's file window, which a test cannot click through. Instead the tool finds
// the file the step names on this computer and hands it to the page. Only a file the tester named is ever chosen: by its
// full path, or by its name in the Downloads, Desktop or Documents folder of this computer's user.
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";

const FOLDERS = ["Downloads", "Desktop", "Documents"];
const MAX_BYTES = 200 * 1024 * 1024;
const TYPES = "csv|tsv|xlsx|xls|txt|pdf|docx|doc|pptx|png|jpg|jpeg|gif|webp|svg|json|xml|zip|vcf|md|html|mp4|mp3";

const isFile = async file => { const s = await fs.stat(file).catch(() => null); return s?.isFile() && s.size <= MAX_BYTES ? s : null; };

/** The file a step's text names, or null with the reason. */
export async function findUploadFile(text) {
  const said = String(text || "");
  // 1. A full path written in the step: C:\Users\me\Downloads\users.csv (or /home/me/users.csv).
  for (const m of said.matchAll(new RegExp(`(?:[A-Za-z]:[\\\\/]|/)[^:*?"<>|\\r\\n]*?\\.(?:${TYPES})\\b`, "gi"))) {
    const file = path.resolve(m[0].trim());
    if (await isFile(file)) return { path: file, name: path.basename(file) };
  }
  // 2. A name: with its ending ("users.csv"), in quotes, or a word that looks like a file name ("10000_yopmail_users").
  const names = new Set();
  for (const m of said.matchAll(new RegExp(`[\\w()\\-.]+\\.(?:${TYPES})\\b`, "gi"))) names.add(m[0]);
  for (const m of said.matchAll(/["'“‘]([^"'”’\r\n]{3,120})["'”’]/g)) names.add(m[1].trim());
  for (const m of said.matchAll(/[A-Za-z0-9][\w-]{3,}/g)) if (/[_\d-]/.test(m[0])) names.add(m[0]);
  if (!names.size) return { reason: "The step does not name a file. Write its name, for example: upload users.csv from the Downloads folder." };
  // The folder the step names comes first; otherwise Downloads, Desktop, Documents.
  const home = os.homedir();
  const asked = FOLDERS.filter(f => new RegExp(`\\b${f.replace(/s$/, "")}s?\\b`, "i").test(said));
  const folders = [...new Set([...asked, ...FOLDERS])].flatMap(f => [path.join(home, f), path.join(home, "OneDrive", f)]);
  const wanted = [...names].map(n => n.toLowerCase());
  let best = null;
  for (const [rank, exact] of [[0, true], [1, false]]) {
    for (const folder of folders) {
      const entries = await fs.readdir(folder).catch(() => []);
      for (const entry of entries) {
        const low = entry.toLowerCase(), stem = low.replace(/\.[^.]+$/, "");
        const hit = exact ? wanted.some(w => w === low || w === stem) : wanted.some(w => w.length >= 6 && stem.startsWith(w));
        if (!hit) continue;
        const stat = await isFile(path.join(folder, entry));
        // The newest matching file wins (a file downloaded twice: "users (1).csv").
        if (stat && (!best || rank < best.rank || (rank === best.rank && stat.mtimeMs > best.at))) best = { rank, at: stat.mtimeMs, path: path.join(folder, entry), name: entry };
      }
      if (best && asked.length && folder.includes(asked[0])) break; // found in the folder the step named
    }
    if (best) return { path: best.path, name: best.name };
  }
  return { reason: `No file named ${[...names].slice(0, 3).map(n => `"${n}"`).join(" or ")} was found in the Downloads, Desktop or Documents folder of this computer. Write the file's full path in the step, for example C:\\Users\\you\\Downloads\\users.csv.` };
}
