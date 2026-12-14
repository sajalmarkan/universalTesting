import { stamp } from "./time.js";
import crypto from "node:crypto";
import { isRiskyLabel } from "./safety.js";
import { watchRobotCheck, solveRobotCheck } from "./humancheck.js";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const now = () => stamp();
const CLICK_TIMEOUT_MS = Math.max(1000, Number(process.env.CLICK_TIMEOUT_MS) || 10000);
const AFTER_CLICK_WAIT_MS = Math.max(500, Number(process.env.AFTER_CLICK_WAIT_MS) || 2500);
const PAGE_SETTLE_TIMEOUT_MS = Math.max(1000, Number(process.env.PAGE_SETTLE_TIMEOUT_MS) || 15000);

const USER_SEL = [
  'input[type="email"]', 'input[autocomplete="username"]', 'input[autocomplete="email"]',
  'input[name*="user" i]', 'input[name*="email" i]', 'input[name*="login" i]',
  'input[id*="user" i]', 'input[id*="email" i]', 'input[id*="login" i]'
].join(", ");
const PASS_SEL = 'input[type="password"]';
const OTP_SEL = [
  'input[autocomplete="one-time-code"]', 'input[inputmode="numeric"]',
  'input[name*="otp" i]', 'input[id*="otp" i]', 'input[name*="2fa" i]', 'input[id*="2fa" i]',
  'input[name*="mfa" i]', 'input[id*="mfa" i]', 'input[name*="verif" i]', 'input[id*="verif" i]',
  'input[name*="code" i]', 'input[id*="code" i]', 'input[name*="token" i]', 'input[id*="token" i]',
  'input[placeholder*="code" i]'
].join(", ");

const OTP_TEXT = /two.?factor|two.?step|2fa|multi.?factor|\bmfa\b|verification code|authentication code|authenticator|one.?time (pass|code|pin)|\botp\b|security code|enter the code|code (we )?sent|\d.digit code/i;
const LOGIN_LINK = /^\s*(sign in|log in|login|signin|sign-in|log-in|member login|account login)\s*$/i;
const LOGIN_BTN = /^\s*(sign in|log in|login|signin|sign on|log on|continue|next|submit)\b/i;
const VERIFY_BTN = /^\s*(verify|confirm|continue|submit|next|sign in|log in|login|authenticate|validate|done)\b/i;
const AVOID_BTN = /forgot|reset|cancel|back|sign up|register|create|google|microsoft|apple|github|facebook|sso|show|hide|resend|help|another/i;

// ---------- TOTP (RFC 6238) ----------

function base32Decode(text) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = text.toUpperCase().replace(/[\s=-]/g, "");
  if (!clean || /[^A-Z2-7]/.test(clean)) throw new Error("The authenticator secret is not valid base32.");
  let bits = 0, value = 0;
  const out = [];
  for (const ch of clean) {
    value = (value << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) { bits -= 8; out.push((value >>> bits) & 0xff); }
  }
  if (out.length < 5) throw new Error("The authenticator secret is too short.");
  return Buffer.from(out);
}

/** Accepts a base32 setup key or an otpauth:// URI. Returns null when empty. */
export function parseTotp(input) {
  const raw = String(input || "").trim();
  if (!raw) return null;
  const cfg = { secret: null, digits: 6, period: 30, algorithm: "sha1" };
  if (/^otpauth:\/\//i.test(raw)) {
    let uri;
    try { uri = new URL(raw); } catch { throw new Error("The otpauth:// URI is not valid."); }
    if (uri.hostname.toLowerCase() !== "totp") throw new Error("Only time-based (TOTP) authenticator secrets are supported.");
    cfg.secret = base32Decode(uri.searchParams.get("secret") || "");
    const digits = Number(uri.searchParams.get("digits") || 6);
    const period = Number(uri.searchParams.get("period") || 30);
    const algorithm = (uri.searchParams.get("algorithm") || "SHA1").toLowerCase();
    if (![6, 7, 8].includes(digits) || !(period >= 10 && period <= 120) || !["sha1", "sha256", "sha512"].includes(algorithm)) {
      throw new Error("Unsupported authenticator settings in the otpauth:// URI.");
    }
    Object.assign(cfg, { digits, period, algorithm });
  } else {
    cfg.secret = base32Decode(raw);
  }
  return cfg;
}

export function generateTotp(cfg, time = Date.now()) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(time / 1000 / cfg.period)));
  const mac = crypto.createHmac(cfg.algorithm, cfg.secret).update(counter).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const number = mac.readUInt32BE(offset) & 0x7fffffff;
  return String(number % 10 ** cfg.digits).padStart(cfg.digits, "0");
}

// ---------- page helpers ----------

async function firstVisible(locator, max = 8) {
  const n = Math.min(await locator.count().catch(() => 0), max);
  for (let i = 0; i < n; i++) {
    const el = locator.nth(i);
    if (await el.isVisible().catch(() => false)) return el;
  }
  return null;
}

async function poll(fn, timeout, interval = 400) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await fn().catch(() => null);
    if (value) return value;
    if (Date.now() >= deadline) return null;
    await sleep(interval);
  }
}

async function settle(page, ms = AFTER_CLICK_WAIT_MS) {
  await page.waitForLoadState("domcontentloaded", { timeout: PAGE_SETTLE_TIMEOUT_MS }).catch(() => {});
  await sleep(ms);
}

async function pageText(page) {
  return await page.evaluate(() => (document.body?.innerText || "").slice(0, 6000)).catch(() => "");
}

/** Click the best submit control near `field`, or press Enter in it. */
async function submitFrom(page, field, preferred, notes) {
  const form = field.locator("xpath=ancestor::form[1]");
  const scope = (await form.count().catch(() => 0)) ? form : page;
  const buttons = scope.locator('button, input[type="submit"], [role="button"]');
  const n = Math.min(await buttons.count().catch(() => 0), 15);
  let fallback = null;
  for (let i = 0; i < n; i++) {
    const b = buttons.nth(i);
    if (!await b.isVisible().catch(() => false) || await b.isDisabled().catch(() => false)) continue;
    const info = await b.evaluate(el => ({
      label: (el.innerText || el.value || el.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim(),
      submit: (el.getAttribute("type") || "").toLowerCase() === "submit"
    })).catch(() => null);
    if (!info || AVOID_BTN.test(info.label)) continue;
    if (preferred.test(info.label)) { fallback = b; break; }
    if (!fallback && info.submit && scope !== page && !isRiskyLabel(info.label)) fallback = b;
  }
  if (fallback) {
    try {
      await fallback.click({ timeout: CLICK_TIMEOUT_MS });
      return;
    } catch (e) {
      // Button covered, animating or re-rendered: fall back to submitting from the keyboard.
      notes?.push(`Button click failed, pressed Enter instead: ${clean(e.message, 500)}`);
    }
  }
  await field.press("Enter");
}

function clean(message, max = 300) {
  return String(message || "").replace(/\u001b\[\d+m/g, "").replace(/\s+/g, " ").slice(0, max);
}

async function findOtpInputs(page) {
  const strong = await firstVisible(page.locator('input[autocomplete="one-time-code"]'));
  const text = await pageText(page);
  if (!strong && !OTP_TEXT.test(text)) return null;

  const boxes = page.locator('input[maxlength="1"]');
  const fields = [];
  const count = Math.min(await boxes.count().catch(() => 0), 10);
  for (let i = 0; i < count; i++) {
    if (await boxes.nth(i).isVisible().catch(() => false)) fields.push(boxes.nth(i));
  }
  if (fields.length >= 4 && fields.length <= 8) return { kind: "split", fields };
  if (strong) return { kind: "single", field: strong };

  const candidates = page.locator(OTP_SEL);
  const total = Math.min(await candidates.count().catch(() => 0), 10);
  for (let i = 0; i < total; i++) {
    const el = candidates.nth(i);
    if (!await el.isVisible().catch(() => false)) continue;
    const type = ((await el.getAttribute("type").catch(() => "")) || "text").toLowerCase();
    if (["text", "tel", "number", "password"].includes(type)) return { kind: "single", field: el };
  }
  return null;
}

async function enterCode(page, otp, code) {
  if (otp.kind === "split") {
    const digits = code.slice(0, otp.fields.length).split("");
    for (let i = 0; i < digits.length; i++) await otp.fields[i].fill(digits[i], { timeout: CLICK_TIMEOUT_MS });
    return otp.fields[Math.min(digits.length, otp.fields.length) - 1];
  }
  await otp.field.fill(code, { timeout: CLICK_TIMEOUT_MS });
  return otp.field;
}

// ---------- 2FA ----------

// A code box shown inside the test browser, on the site's own code screen, so the tester does not have to switch to the QA Agent tab.
// It lives in a closed shadow root (the site's styles and the code-field search cannot see it) and is styled through
// element.style only, so a site's Content-Security-Policy does not block it. The code goes back through a Playwright binding.
const boxWaiters = new Map(); // page -> function that receives a code typed in the box
async function bindCodeBox(page) {
  if (page.__qaCodeBound) return;
  page.__qaCodeBound = true;
  await page.exposeBinding("__qaAgentSendCode", (_source, code) => boxWaiters.get(page)?.(String(code || ""))).catch(() => {});
}
async function showCodeBox(page, reason) {
  await page.evaluate(reason => {
    if (document.getElementById("__qa_agent_code_box")) return;
    const host = document.createElement("div");
    host.id = "__qa_agent_code_box";
    Object.assign(host.style, { position: "fixed", right: "20px", bottom: "20px", zIndex: "2147483647" });
    const root = host.attachShadow({ mode: "closed" });
    const el = (tag, style, text) => { const n = document.createElement(tag); Object.assign(n.style, style); if (text) n.textContent = text; return n; };
    const card = el("div", { width: "340px", maxWidth: "calc(100vw - 40px)", boxSizing: "border-box", padding: "16px 18px", borderRadius: "14px", background: "#141a22", color: "#e9eef4", font: "14px/1.45 system-ui,'Segoe UI',sans-serif", boxShadow: "0 12px 40px rgba(0,0,0,.45)", border: "2px solid #6b9bff" });
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-label", "QA Agent: enter the code");
    const title = el("div", { fontWeight: "700", fontSize: "15px", marginBottom: "4px" }, "QA Agent · Enter the code");
    const text = el("div", { color: "#9eaab9", fontSize: "13px", marginBottom: "10px" }, `${reason} Type it here, or in the site's own box.`);
    const row = el("div", { display: "flex", gap: "8px" });
    const input = el("input", { flex: "1", minWidth: "0", padding: "10px 12px", borderRadius: "9px", border: "1px solid #566477", background: "#0b0f14", color: "#e9eef4", font: "600 17px/1.2 system-ui,sans-serif", letterSpacing: "3px", outline: "none" });
    Object.assign(input, { inputMode: "numeric", autocomplete: "off", placeholder: "123456", maxLength: 32 });
    input.setAttribute("aria-label", "Code");
    const button = el("button", { padding: "10px 16px", borderRadius: "9px", border: "0", background: "#6b9bff", color: "#07101f", font: "700 14px system-ui,sans-serif", cursor: "pointer" }, "Send");
    const note = el("div", { color: "#9eaab9", fontSize: "12px", marginTop: "8px", minHeight: "16px" });
    const send = () => {
      const code = input.value.replace(/[\s-]/g, "");
      if (!/^[0-9A-Za-z]{4,12}$/.test(code)) { note.textContent = "Type the code from the email, SMS or app."; input.focus(); return; }
      button.disabled = true; input.disabled = true;
      note.textContent = "Sending the code…";
      window.__qaAgentSendCode?.(code);
    };
    button.addEventListener("click", send);
    input.addEventListener("keydown", e => { e.stopPropagation(); if (e.key === "Enter") { e.preventDefault(); send(); } });
    input.addEventListener("paste", () => setTimeout(() => { if (/^\d{4,8}$/.test(input.value.replace(/[\s-]/g, ""))) send(); }, 0));
    row.append(input, button);
    card.append(title, text, row, note);
    root.append(card);
    document.documentElement.append(host);
    setTimeout(() => input.focus(), 50);
  }, reason).catch(() => {});
}
const hideCodeBox = page => page.evaluate(() => document.getElementById("__qa_agent_code_box")?.remove()).catch(() => {});

/**
 * A code (or a "done") asked from the tester outside the sign-in flow, for example the verification code of a NEW account:
 * the QA Agent page and a box in the test browser ask at the same time, and whichever is answered first wins.
 */
export async function askCodeEverywhere(page, hooks, reason, attempt = 1) {
  await bindCodeBox(page);
  const inBrowser = new Promise(resolve => boxWaiters.set(page, code => resolve({ code, from: "browser" })));
  const show = () => showCodeBox(page, reason);
  page.on("load", show);
  await page.bringToFront().catch(() => {});
  await show();
  const asked = Promise.resolve(hooks.requestTwoFactorCode?.({ attempt, reason })).then(code => ({ code, from: "tester" }));
  const winner = await Promise.race([asked, inBrowser]);
  boxWaiters.delete(page);
  page.off("load", show);
  await hideCodeBox(page);
  if (winner.from !== "tester") hooks.cancelTwoFactorPrompt?.();
  return String(winner.code || "");
}

async function handleTwoFactor(page, { twoFactorCode, totp, hooks, history }) {
  const MAX_ATTEMPTS = 3;
  const notes = { push: result => history.push({ time: now(), type: "login_note", label: "Sign-in", result }) };
  let attempts = 0;
  let totpTries = 0;
  const used = [...(hooks.inboxCodesBefore?.() || [])]; // codes already in the inbox before sign-in, then each code tried
  let preset = String(twoFactorCode || "").replace(/[\s-]/g, "");
  let reason = "This site is asking for a two-factor verification code.";

  // Give the 2FA screen a moment to appear after the password step.
  let otp = await poll(() => findOtpInputs(page), 5000, 500);
  if (!otp) {
    if (OTP_TEXT.test(await pageText(page)) && !await firstVisible(page.locator(PASS_SEL))) {
      history.push({ time: now(), type: "two_factor", label: "2FA screen", result: "A two-factor step was detected but no code field was found (push approval or method chooser?). Not completed." });
      return "unsupported";
    }
    return "not_required";
  }

  while (otp && attempts < MAX_ATTEMPTS) {
    let code = "";
    if (preset) {
      code = preset; preset = "";
    } else if (totp && totpTries < 2) {
      if (totpTries === 1) {
        // First generated code was rejected: wait for the next time window before retrying.
        const periodMs = totp.period * 1000;
        await sleep(periodMs - (Date.now() % periodMs) + 1000);
      }
      code = generateTotp(totp);
      totpTries++;
    } else {
      hooks.onStatus?.("Waiting for your 2FA code…");
      // A yopmail account: the code is also read from its inbox. Whichever comes first is used: the inbox, or the tester typing it.
      let settled = false;
      const inbox = hooks.readInboxCode
        ? hooks.readInboxCode({ ignoreCodes: used, shouldStop: () => settled }).then(c => (c ? { code: c, from: "inbox" } : new Promise(() => {})), () => new Promise(() => {}))
        : new Promise(() => {});
      const asked = Promise.resolve(hooks.requestTwoFactorCode?.({ attempt: attempts + 1, reason: hooks.readInboxCode ? `${reason} The tool is also reading it from the yopmail inbox, so you may not need to type it.` : reason }))
        .then(c => ({ code: c, from: "tester" }));
      // The same request, on the screen the tester is looking at: a box in the test browser, and the site's own code box.
      await bindCodeBox(page);
      const inBrowser = new Promise(resolve => boxWaiters.set(page, code => resolve({ code, from: "browser" })));
      const showBox = () => showCodeBox(page, reason);
      page.on("load", showBox); // the box comes back if the site reloads its code screen
      await page.bringToFront().catch(() => {});
      await showBox();
      const bySite = (async () => {
        while (!settled) {
          await sleep(1000);
          if (settled) break;
          if (!page.isClosed() && !(await findOtpInputs(page))) {
            await sleep(800);
            if (!settled && !(await findOtpInputs(page))) return { code: "", from: "site" };
          }
        }
        return new Promise(() => {});
      })();
      const winner = await Promise.race([asked, inbox, inBrowser, bySite]);
      settled = true;
      boxWaiters.delete(page);
      page.off("load", showBox);
      await hideCodeBox(page);
      if (winner.from !== "tester") hooks.cancelTwoFactorPrompt?.();
      if (winner.from === "inbox") history.push({ time: now(), type: "two_factor", label: "2FA code", result: "The code was read from the yopmail inbox." });
      if (winner.from === "browser") history.push({ time: now(), type: "two_factor", label: "2FA code", result: "The tester typed the code in the test browser." });
      if (winner.from === "site") {
        // The tester typed the code into the site's own box and sent it: the code screen is gone.
        attempts++;
        await settle(page);
        history.push({ time: now(), type: "two_factor", label: "2FA code", result: "The tester entered the code on the site itself; the code screen closed." });
        return "completed";
      }
      code = String(winner.code || "").replace(/[\s-]/g, "");
      if (code) used.push(code);
      if (!code) {
        history.push({ time: now(), type: "two_factor", label: "2FA code", result: "No code was provided in time. Sign-in not completed." });
        return "timed_out";
      }
    }

    hooks.onStatus?.("Submitting 2FA code…");
    const before = page.url();
    try {
      const last = await enterCode(page, otp, code);
      await sleep(1200); // many sites auto-submit once the last digit is entered
      if (page.url() === before && await findOtpInputs(page)) await submitFrom(page, last, VERIFY_BTN, notes);
    } catch (e) {
      history.push({ time: now(), type: "two_factor", label: "2FA code", result: `Could not enter the code: ${clean(e.message, 600)}` });
      return "failed";
    }
    attempts++;
    await settle(page);
    const gone = await poll(async () => !(await findOtpInputs(page)), 5000, 500);
    if (gone) {
      history.push({ time: now(), type: "two_factor", label: "2FA code", result: `Code accepted on attempt ${attempts}.` });
      return "completed";
    }
    reason = "The last code was not accepted. Enter a fresh code.";
    otp = await findOtpInputs(page);
  }
  history.push({ time: now(), type: "two_factor", label: "2FA code", result: `Code was not accepted after ${attempts} attempt(s).` });
  return "failed";
}

// ---------- sign-in ----------

/**
 * Signs in with the supplied credentials and completes a code-based 2FA step if one appears.
 * Credentials and codes are only typed into the local browser; they are never added to history.
 */
export async function signIn(page, { username, password, twoFactorCode, totp, history, hooks = {} }) {
  const auth = { attempted: false, submitted: false, twoFactor: "not_required", loggedIn: null, note: "" };
  const notes = { push: result => history.push({ time: now(), type: "login_note", label: "Sign-in", result }) };
  if (!username && !password) return auth;
  auth.attempted = true;
  hooks.onStatus?.("Signing in…");

  try {
    const loginLink = () => firstVisible(
      page.locator('a, button, [role="button"], [role="link"]').filter({ hasText: LOGIN_LINK }), 5
    );
    // Single-page apps render (or redirect to) the sign-in form after load: wait for it.
    await poll(async () =>
      await firstVisible(page.locator(`${USER_SEL}, ${PASS_SEL}`)) || await loginLink(), 10000);
    await sleep(500);

    let pass = await firstVisible(page.locator(PASS_SEL));
    let user = await firstVisible(page.locator(USER_SEL));
    let openedLogin = false;
    let identifierSent = false;

    // No login form on the landing page: follow a "Sign in" link if there is one.
    if (!pass && !user) {
      const link = await loginLink();
      if (link) {
        await link.click({ timeout: CLICK_TIMEOUT_MS });
        await settle(page);
        openedLogin = true;
        await poll(() => firstVisible(page.locator(`${USER_SEL}, ${PASS_SEL}`)), 6000);
        pass = await firstVisible(page.locator(PASS_SEL));
        user = await firstVisible(page.locator(USER_SEL));
      }
    }

    // Identifier-first flows: email, Next, then password on a second screen.
    if (!pass && user && username) {
      const looksLikeLogin = openedLogin || /log.?in|sign.?in|auth|sso|account/i.test(`${page.url()} ${await page.title().catch(() => "")}`);
      if (looksLikeLogin) {
        await user.fill(username);
        await submitFrom(page, user, LOGIN_BTN, notes);
        await settle(page);
        identifierSent = true;
        // Next screen is either a password field or a code prompt (email/SMS code sign-in).
        await poll(async () => await firstVisible(page.locator(PASS_SEL)) || await findOtpInputs(page), PAGE_SETTLE_TIMEOUT_MS);
        pass = await firstVisible(page.locator(PASS_SEL));
        user = null;
      }
    }

    if (pass) {
      if (username) {
        if (!user) user = await firstVisible(pass.locator("xpath=ancestor::form[1]").locator('input[type="text"], input:not([type])'));
        if (user) await user.fill(username);
      }
      if (password) await pass.fill(password);
      // A robot check on the sign-in form is solved by the tester, in the test browser window, before the form is sent.
      await watchRobotCheck(page, hooks, "sign-in form");
      const robot = await solveRobotCheck(page, hooks, { where: "sign-in form" });
      if (robot === "solved") history.push({ time: now(), type: "robot_check", label: "Robot check", result: "The tester solved the robot check on the sign-in form." });
      if (robot === "closed") history.push({ time: now(), type: "robot_check", label: "Robot check", result: "The test browser window was closed while the robot check was being solved." });
      if (robot === "timeout") history.push({ time: now(), type: "robot_check", label: "Robot check", result: "The robot check on the sign-in form was not solved in time; the form was sent anyway." });
      await submitFrom(page, pass, LOGIN_BTN, notes);
      await settle(page);
      auth.submitted = true;
      history.push({ time: now(), type: "login_attempt", label: "Sign-in form", result: "Credentials submitted through the local browser." });
    } else if (identifierSent && await findOtpInputs(page)) {
      auth.submitted = true;
      history.push({ time: now(), type: "login_attempt", label: "Sign-in form", result: "Email submitted; the site asked for a code instead of a password." });
    } else {
      auth.note = identifierSent
        ? "The email was submitted but no password or code field appeared afterwards."
        : "No sign-in form was found on the start page.";
      history.push({ time: now(), type: "login_attempt", label: "Sign-in form", result: auth.note });
    }

    // A code prompt can follow the password, or replace it entirely (email code sign-in).
    if (auth.submitted) {
      auth.twoFactor = await handleTwoFactor(page, { twoFactorCode, totp, hooks, history });
    }

    if (auth.submitted) {
      const stillAsking = await firstVisible(page.locator(PASS_SEL)) || await findOtpInputs(page);
      auth.loggedIn = !stillAsking && !["failed", "timed_out", "unsupported"].includes(auth.twoFactor);
      if (!auth.loggedIn && !auth.note) {
        auth.note = auth.twoFactor === "not_required"
          ? "The sign-in form is still showing after submitting; the credentials may have been rejected."
          : `Two-factor step: ${auth.twoFactor.replace("_", " ")}.`;
      }
      history.push({
        time: now(), type: "login_result", label: "Sign-in",
        result: auth.loggedIn ? "Sign-in appears to have succeeded." : `Sign-in appears to have failed. ${auth.note}`
      });
    }
  } catch (e) {
    auth.loggedIn = false;
    auth.note = `Sign-in helper could not complete: ${clean(e.message, 600)}`;
    history.push({ time: now(), type: "login_attempt", label: "Sign-in form", result: auth.note });
  }
  return auth;
}
