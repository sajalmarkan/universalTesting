import dns from "node:dns/promises";
import net from "node:net";

const BLOCKED_LABEL = /\b(delete|remove|destroy|purchase|buy now|pay now|checkout|transfer|refund|send|publish(?!\s*(?:&|and|\/)\s*(?:embed|share))|invite|terminate|cancel subscription|logout|log out|disable account|reset password)\b/i;

function isPrivateIPv4(ip) {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  return p[0] === 10 ||
    p[0] === 127 ||
    (p[0] === 169 && p[1] === 254) ||
    (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
    (p[0] === 192 && p[1] === 168) ||
    p[0] === 0 ||
    (p[0] >= 224);
}

const LOCAL_HOW = " To test your own local app: in the .env file set ALLOW_PRIVATE_TARGETS=true and save it (npm start restarts the tool by itself). Only do this on your own computer.";

export async function validateTarget(rawUrl) {
  let url;
  try { url = new URL(rawUrl); } catch { throw new Error("Enter a valid URL."); }
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Only http/https URLs are allowed.");
  if (url.username || url.password) throw new Error("Do not put credentials inside the URL.");
  if (url.port && !/^\d{1,5}$/.test(url.port)) throw new Error("Invalid port.");
  const allowPrivate = process.env.ALLOW_PRIVATE_TARGETS === "true";
  const host = url.hostname.toLowerCase();

  if (!allowPrivate) {
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host === "metadata.google.internal") {
      throw new Error(`"${host}" is a local address, and local sites are switched off for safety.${LOCAL_HOW}`);
    }
    if (net.isIP(host) === 4 && isPrivateIPv4(host)) throw new Error(`${host} is a private network address, and local sites are switched off for safety.${LOCAL_HOW}`);
    if (net.isIP(host) === 6 && (host === "::1" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80:"))) {
      throw new Error(`${host} is a private network address, and local sites are switched off for safety.${LOCAL_HOW}`);
    }
    if (!net.isIP(host)) {
      const records = await dns.lookup(host, { all: true }).catch(() => []);
      if (!records.length) throw new Error("The target hostname could not be resolved.");
      if (records.some(r => net.isIP(r.address) === 4 ? isPrivateIPv4(r.address) : (r.address === "::1" || /^(fc|fd|fe80:)/i.test(r.address)))) {
        throw new Error(`"${host}" points to a private network address, and local sites are switched off for safety.${LOCAL_HOW}`);
      }
    }
  }
  return url.toString();
}

/**
 * True when two addresses belong to the same site: the same host, or sub-addresses of one domain
 * (app.example.com and forms.example.com; app.example.co.in and share.example.co.in).
 */
export function sameSite(a, b) {
  let x, y;
  try { x = new URL(a).hostname.toLowerCase(); y = new URL(b).hostname.toLowerCase(); } catch { return false; }
  if (x === y) return true;
  if (net.isIP(x) || net.isIP(y) || !x.includes(".") || !y.includes(".")) return false;
  const base = host => {
    const parts = host.split(".");
    const twoPart = parts.length >= 3 && parts[parts.length - 1].length === 2 && /^(co|com|org|net|gov|ac|edu|ltd|plc|nic|res)$/.test(parts[parts.length - 2]);
    return parts.slice(twoPart ? -3 : -2).join(".");
  };
  return base(x) === base(y);
}

export function isRiskyLabel(label = "") {
  return BLOCKED_LABEL.test(String(label).slice(0, 300));
}

export function assertSafeAction(action, { allowMutations = false } = {}) {
  const allowed = new Set(["click", "search", "fill", "select", "scroll", "navigate", "finish"]);
  if (!action || !allowed.has(action.type)) throw new Error("Unsupported AI action.");
  if (action.type === "navigate") {
    if (typeof action.url !== "string") throw new Error("Navigation URL is missing.");
    const target = new URL(action.url);
    if (!["http:", "https:"].includes(target.protocol)) throw new Error("Only http/https navigation is allowed.");
  }
  if (action.type === "click" && isRiskyLabel(action.label || "")) {
    throw new Error("Blocked risky control: " + action.label);
  }
  if (["fill", "select"].includes(action.type) && !allowMutations) {
    // Filling is permitted only in visible non-sensitive fields by the runner.
    // "select" is decided by the runner: a filter dropdown outside a form only changes what is shown and is allowed.
  }
  return true;
}
