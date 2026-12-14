// Registers a new test account when the site cannot be used without one.
// The AI reads the sign-up screens and decides what to fill; it only ever sees placeholders
// ({{EMAIL}}, {{PASSWORD}}, {{CODE}}), which are replaced here, so the password never reaches the AI or a report.
import crypto from "node:crypto";
import { planRegistration } from "./ai-planner.js";
import { stamp } from "./time.js";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const MAX_ROUNDS = 16;
// Buttons a sign-up needs that are otherwise blocked for containing words like "send".
const PERMIT = /\b(send|resend|get|request|email)\b.{0,20}\b(otp|code|link|verification|email|mail)\b|\b(verify|sign\s?up|register|create (my |an |your )?account|continue|next|get started|join)\b/i;

import { watchRobotCheck, solveRobotCheck } from "./humancheck.js";
import { askCodeEverywhere } from "./auth.js";
const SUBMIT_LIKE = /sign.?up|register|create( an)?( my)?( account)?|submit|continue|next|join|get started|verify|confirm|proceed|finish/i;

export const isYopmail = email => /@yopmail\.(com|fr|net)$/i.test(String(email || ""));

/** A fresh disposable address, e.g. qa-firmli-3fa9c1d2@yopmail.com */
export function newYopmailAddress(targetUrl) {
  let site = "site";
  try { site = new URL(targetUrl).hostname.replace(/^www\./, "").split(".").slice(-2, -1)[0] || "site"; } catch {}
  return `qa-${site.replace(/[^a-z0-9]/gi, "").slice(0, 12).toLowerCase()}-${crypto.randomBytes(4).toString("hex")}@yopmail.com`;
}

export const inboxUrl = email => `https://yopmail.com/en/?login=${encodeURIComponent(String(email).split("@")[0])}`;

/** A password that passes the usual rules: upper, lower, digit, symbol, 14 characters. */
export function newPassword() {
  return `Qa!${crypto.randomBytes(5).toString("hex")}7Z`;
}

const pick = list => list[crypto.randomInt(list.length)];
const FIRST = ["Aarav", "Maya", "Liam", "Sofia", "Noah", "Priya", "Ethan", "Anika", "Lucas", "Zara", "Owen", "Nina", "Kabir", "Elena", "Rohan", "Clara"];
const LAST = ["Mehta", "Carter", "Iyer", "Bennett", "Kapoor", "Hughes", "Nair", "Foster", "Rao", "Sutton", "Verma", "Hayes", "Joshi", "Palmer"];
const TRADE = ["Logistics", "Consulting", "Finance", "Labs", "Foods", "Systems", "Realty", "Studio", "Health", "Motors"];
const JOB = ["QA Analyst", "Operations Manager", "Accountant", "Office Manager", "Sales Lead", "Product Owner"];
const CITY = ["Pune", "Mumbai", "Bengaluru", "Delhi", "Hyderabad", "Chennai", "Jaipur", "Kochi"];

/** Made-up details for a sign-up form, different on every run. The company starts with "QA Test" so the record is easy to recognise. */
export function newProfile() {
  const firstName = pick(FIRST);
  const lastName = pick(LAST);
  return {
    firstName, lastName, fullName: `${firstName} ${lastName}`,
    company: `QA Test ${pick(LAST)} ${pick(TRADE)}`,
    phone: `90000${String(crypto.randomInt(100000)).padStart(5, "0")}`,
    jobTitle: pick(JOB),
    city: pick(CITY)
  };
}

/** Opens the yopmail inbox for the address in a second tab and leaves it open, so the verification email can be read from it later. */
export async function openYopmail(context, email) {
  const tab = await context.newPage().catch(() => null);
  if (!tab) return null;
  await tab.goto(inboxUrl(email), { waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {});
  await tab.locator('#accept, button:has-text("Accept"), button:has-text("Consent"), button:has-text("Agree")').first().click({ timeout: 3000 }).catch(() => {});
  return tab;
}

/** True when the page in front of us is asking the visitor to sign in. */
export async function showsLoginWall(page) {
  return await page.evaluate(() => {
    const vis = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none"; };
    const password = [...document.querySelectorAll('input[type="password"]')].some(vis);
    const email = [...document.querySelectorAll('input[type="email"],input[name*="email" i],input[name*="user" i],input[autocomplete="username"]')].some(vis);
    return password || (email && /sign.?in|log.?in|auth/i.test(location.pathname + " " + document.title));
  }).catch(() => false);
}

/**
 * Opens the public yopmail inbox in a second tab and looks for a verification code or link.
 * Best effort: yopmail sometimes shows a robot check, in which case the tester is asked instead.
 */
const codeIn = text => (text.match(/(?:code|otp|pin|passcode|verification)[^\d]{0,60}(\d{4,8})\b/i) || text.match(/\b(\d{6})\b/) || text.match(/\b(\d{4,8})\b/) || [])[1] || "";

/** The code in the newest email of an open yopmail tab, without waiting ("" when there is none). */
export async function peekYopmailCode(tab) {
  if (!tab || tab.isClosed()) return "";
  const text = (await tab.frameLocator("#ifmail").locator("body").innerText({ timeout: 4000 }).catch(() => "")).replace(/\s+/g, " ").trim();
  return text.length > 30 ? codeIn(text) : "";
}

// ignoreCodes: codes already seen (an older email, or a code the site rejected). shouldStop: the tester typed the code meanwhile.
export async function readYopmail(context, email, { siteHost = "", timeoutMs = 90000, onStatus, tab: openTab = null, ignoreCodes = [], shouldStop = () => false, codeOnly = false } = {}) {
  const reuse = Boolean(openTab) && !openTab.isClosed();
  const tab = reuse ? openTab : await context.newPage();
  const base = siteHost.split(".").slice(-2).join(".");
  try {
    if (!reuse) {
      await tab.goto(inboxUrl(email), { waitUntil: "domcontentloaded", timeout: 30000 });
      await tab.locator('#accept, button:has-text("Accept"), button:has-text("Consent"), button:has-text("Agree")').first().click({ timeout: 3000 }).catch(() => {});
    }
    // yopmail often asks automated browsers to "confirm you're human". The test does not get around that:
    // the tester can tick the box in this tab of the test browser, otherwise they are asked for the code instead.
    const robotCheck = async () => /confirm you.?re human|verify you are human/i.test(await tab.locator("body").innerText({ timeout: 3000 }).catch(() => ""))
      || tab.frames().some(f => /challenges.cloudflare.com|recaptcha|hcaptcha/i.test(f.url()));
    await sleep(2500);
    if (await robotCheck()) {
      await tab.bringToFront().catch(() => {});
      onStatus?.(`yopmail is asking to confirm you are human. Tick the box in the yopmail tab of the test browser (waiting 40 seconds), or wait to type the code here.`);
      const until = Date.now() + 40000;
      while (Date.now() < until && !shouldStop() && await robotCheck()) await sleep(2000);
      if (await robotCheck()) return null;
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !shouldStop()) {
      onStatus?.(`Waiting for the verification email in ${email}…`);
      // If the inbox did not open by itself, type the name and press Enter.
      if (!await tab.locator("#ifinbox").count()) {
        const box = tab.locator("input#login").first();
        if (await box.isVisible().catch(() => false)) { await box.fill(email.split("@")[0]).catch(() => {}); await box.press("Enter").catch(() => {}); await sleep(2500); }
      }
      const mail = tab.frameLocator("#ifmail");
      const text = (await mail.locator("body").innerText({ timeout: 3000 }).catch(() => "")).replace(/\s+/g, " ").trim();
      if (text.length > 30) {
        const links = await mail.locator("a[href]").evaluateAll(list => list.map(a => ({ href: a.href, text: (a.innerText || "").trim() }))).catch(() => []);
        const found = codeIn(text);
        const code = ignoreCodes.includes(found) ? "" : found;
        const link = (links.find(l => /^https?:/.test(l.href) && /verif|confirm|activat|validat|magic|token|sign.?up|register|welcome/i.test(`${l.href} ${l.text}`))
          || links.find(l => { try { return base && new URL(l.href).hostname.endsWith(base); } catch { return false; } }) || {}).href || "";
        if (code || (link && !codeOnly)) return { code, link, text: text.slice(0, 300) };
      }
      await tab.locator("#refresh").click({ timeout: 2000 }).catch(() => {});
      await sleep(5000);
    }
    return null;
  } catch {
    return null;
  } finally {
    if (!reuse) await tab.close().catch(() => {});
  }
}

/**
 * @returns {{ attempted: true, status: "registered"|"failed", email, inbox, note, password, generatedPassword }}
 */
export async function registerAccount(page, ctx) {
  const { context, email, password, generatedPassword, inventoryPage, executeAction, history, hooks = {}, log, logError, testDataTag, codeFrom = "inbox" } = ctx;
  const profile = newProfile();
  const result = { attempted: true, status: "failed", email, inbox: isYopmail(email) ? inboxUrl(email) : "", note: "", password, generatedPassword, profile };
  const siteHost = new URL(page.url()).hostname;
  const steps = [];   // what happened so far, told back to the AI (never contains the password or code)
  const scratch = []; // registration clicks are not reproduction steps for later bugs
  let code = "";
  let codeRequests = 0;
  let linkRequests = 0;
  const note = (label, text) => history.push({ time: stamp(), type: "registration", label, result: text });
  log(`Registering a new account with ${email}${result.inbox ? ` (inbox: ${result.inbox})` : ""}.`);
  hooks.onStatus?.(`Registering a new account with ${email}…`);

  // A demo address: open its yopmail inbox first, so the inbox is ready before the site sends its email.
  let inboxTab = null;
  if (isYopmail(email)) {
    hooks.onStatus?.(`Creating the demo inbox ${email} on yopmail…`);
    inboxTab = await openYopmail(context, email);
    await page.bringToFront().catch(() => {});
  }
  const readInbox = async () => {
    if (!isYopmail(email) || codeFrom === "manual") return null; // "I will enter it myself": the tester reads the code, the tool does not
    const found = await readYopmail(context, email, { siteHost, onStatus: hooks.onStatus, tab: inboxTab });
    await page.bringToFront().catch(() => {});
    return found;
  };
  log(`Sign-up data for this run: ${profile.fullName}, ${profile.company}, phone ${profile.phone}.`);

  const askTester = async reason => (await askCodeEverywhere(page, hooks, reason, codeRequests + linkRequests)) || "";

  registration: for (let round = 1; round <= MAX_ROUNDS; round++) {
    // A robot check on the form is solved by the tester while the tool fills in the rest (see humancheck.js).
    await watchRobotCheck(page, hooks, "sign-up form");
    const inventory = await inventoryPage(page);
    let plan;
    try {
      plan = await planRegistration({
        inventory: { ...inventory, controls: inventory.controls.slice(0, 200) },
        email, profile, steps: steps.slice(-12), codeAvailable: Boolean(code), testDataTag, onStatus: hooks.onStatus
      });
    } catch (err) {
      result.note = `The AI could not plan the registration: ${err.message}`;
      break;
    }
    if (plan.note) log(`Registration: ${plan.note}`);

    if (plan.status === "registered") {
      result.status = "registered";
      result.note = plan.note || "The account was created.";
      break;
    }
    if (plan.status === "failed") {
      result.note = plan.note || "Registration is not possible on this site.";
      break;
    }
    if (plan.status === "needs_code" && !code) {
      if (++codeRequests > 3) { result.note = "The site kept asking for a verification code."; break; }
      const found = await readInbox();
      if (found?.link && !found.code) { await page.goto(found.link, { waitUntil: "domcontentloaded" }).catch(() => {}); steps.push("Opened the verification link from the email."); continue; }
      code = found?.code || (await askTester(isYopmail(email)
        ? (codeFrom === "manual"
          ? `The site sent a verification code to ${email}. Open ${result.inbox} (it is also open in another tab of the test browser), read the code and type it here, or in the box in the test browser.`
          : `The site sent a verification code to ${email}. I could not read it automatically: open ${result.inbox} and type the code here, or in the box in the test browser.`)
        : `The site sent a verification code to ${email}. Type it here, or in the box in the test browser.`)).replace(/[\s-]/g, "");
      if (!code) { result.note = "No verification code was received in time."; break; }
      note("Verification code", "A verification code was received.");
      steps.push("A verification code has arrived. Fill it into the code field using the placeholder {{CODE}}, then confirm.");
      continue;
    }
    if (plan.status === "needs_link") {
      if (++linkRequests > 2) { result.note = "The verification link did not complete the registration."; break; }
      const found = await readInbox();
      if (found?.link) {
        await page.goto(found.link, { waitUntil: "domcontentloaded" }).catch(() => {});
        await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
        note("Verification link", "Opened the verification link from the email.");
        steps.push("Opened the verification link from the email. Look at the page: is the account active now?");
      } else {
        const typed = await askTester(`The site sent a verification link to ${email}. Open that email, click the link, then type DONE here.`);
        if (!typed) { result.note = "The verification link was not confirmed in time."; break; }
        await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
        steps.push("The tester clicked the verification link in the email. Look at the page: is the account active now, or is there a sign-in form?");
      }
      continue;
    }

    if (!plan.actions.length) { steps.push("You returned no actions. Decide: registered, failed, needs_code, needs_link, or give actions."); continue; }
    for (const raw of plan.actions) {
      const value = String(raw.value ?? "");
      const usesSecret = /\{\{(PASSWORD|CODE)\}\}/.test(value);
      const action = {
        ...raw,
        value: value.replaceAll("{{EMAIL}}", email).replaceAll("{{PASSWORD}}", password).replaceAll("{{CODE}}", code),
        display: value.replaceAll("{{EMAIL}}", email).replace("{{PASSWORD}}", "(the password)").replace("{{CODE}}", "(the verification code)")
      };
      const what = `${raw.type} "${raw.label || raw.id || ""}"${raw.type === "fill" ? ` = ${action.display}` : ""}`;
      // A robot-check field or widget is for the tester only: never filled or clicked by the tool.
      if (["fill", "click"].includes(raw.type) && /captcha|not a robot|i'?m human|characters (shown|in|from)|security (code|check)|type the (text|code) (shown|in|from)/i.test(String(raw.label || ""))) {
        steps.push(`skipped: ${what} (a robot check is solved by the tester, not by the tool)`);
        continue;
      }
      // About to press the button that sends the form: the robot check must be solved first (by the tester).
      if (raw.type === "click" && SUBMIT_LIKE.test(String(raw.label || ""))) {
        const robot = await solveRobotCheck(page, hooks, { where: "sign-up form" });
        if (robot === "solved") { note("Robot check", "The tester solved the robot check."); steps.push("The tester solved the robot check on the form."); }
        if (robot === "closed") { result.note = "The test browser window was closed while the robot check was being solved, so the registration stopped. Keep that window open until the run ends (press \"Stop and get the report\" on the QA Agent page to end a run early)."; break registration; }
        if (robot === "timeout") { result.note = "The robot check on the sign-up form was not solved in time (or the run was stopped), so the form was not sent. Solve it in the test browser window while the test runs."; break registration; }
      }
      try {
        if (raw.type === "fill" && value.includes("{{CODE}}")) {
          if (!code) throw new Error("No verification code is available yet: answer needs_code first.");
          // Code screens often use one box per digit: click the box and type, the page moves along by itself.
          const box = page.locator(`[data-qa-agent-id="${raw.id}"]`).first();
          await box.click({ timeout: 4000 });
          await page.keyboard.type(code, { delay: 60 });
          code = ""; // a code works once
        } else {
          await executeAction(page, action, { allowMutations: true, history, trail: scratch, permit: PERMIT, secret: usesSecret });
        }
        steps.push(`done: ${what}`);
        await sleep(raw.type === "fill" || raw.type === "select" ? 300 : 2000);
      } catch (err) {
        const reason = String(err.message).replace(/\u001b\[\d+m/g, "").replace(/\s+/g, " ").replaceAll(password, "(the password)").slice(0, 200);
        steps.push(`FAILED: ${what}: ${reason}`);
        logError(`Registration step failed: ${what}: ${reason}`);
        break; // let the AI look at the page again
      }
    }
    if (round === MAX_ROUNDS) result.note = "Registration did not finish within the allowed number of steps.";
  }

  await inboxTab?.close().catch(() => {});
  note("Registration", result.status === "registered" ? `Account created for ${email}.` : `Registration did not complete: ${result.note}`);
  if (result.status === "registered") log(`Registration succeeded for ${email}.`);
  else logError(`Registration did not complete: ${result.note}`);
  return result;
}
