// AI-written unit tests: for each changed source file, the AI writes a test file in the project's own test framework,
// the test runs in the temporary copy, and when it fails the AI decides whether the CODE or the TEST is wrong.
// Only a failure judged to be a code bug becomes a finding; the test that shows it is saved with the report.
import fs from "node:fs/promises";
import path from "node:path";
import { askAi } from "./ai-planner.js";
import { runStep, safeEnv, tidy, readTestOutput } from "./branchtest.js";

const exists = p => fs.access(p).then(() => true, () => false);
const MAX_FILES = Number(process.env.AI_TEST_MAX_FILES || 5);
const TEST_MS = Number(process.env.AI_TEST_TIMEOUT_MS || 3 * 60000);

async function framework(dir) {
  const pkg = JSON.parse(await fs.readFile(path.join(dir, "package.json"), "utf8").catch(() => "{}") || "{}");
  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  const nm = (...p) => path.join(dir, "node_modules", ...p);
  if (deps.vitest && await exists(nm("vitest", "vitest.mjs"))) return { name: "vitest", run: file => [nm("vitest", "vitest.mjs"), "run", file], type: pkg.type };
  if ((deps.jest || deps["react-scripts"]) && await exists(nm("jest", "bin", "jest.js"))) return { name: "jest", run: file => [nm("jest", "bin", "jest.js"), "--ci", "--runTestsByPath", file], type: pkg.type };
  if (deps.mocha) {
    const bin = (await exists(nm("mocha", "bin", "mocha.js"))) ? nm("mocha", "bin", "mocha.js") : nm("mocha", "bin", "mocha");
    if (await exists(bin)) return { name: "mocha", run: file => [bin, file], type: pkg.type };
  }
  return { name: "node:test", run: file => ["--test", file], type: pkg.type };
}

/** One existing test from the project, so the AI copies its style (imports, mocks, helpers). */
async function exampleTest(dir, files) {
  const pick = files.find(f => /\.(test|spec)\.[cm]?[jt]sx?$/.test(f));
  if (!pick) return "";
  const text = await fs.readFile(path.join(dir, pick), "utf8").catch(() => "");
  return text ? `AN EXISTING TEST IN THIS PROJECT (${pick}), copy its style:\n${text.slice(0, 3000)}` : "";
}

const WRITE_SYSTEM = `You are a senior QA engineer. You write unit tests for code a developer just changed, to find bugs before it is merged.
You get one source file with line numbers; lines marked ">" were added or changed. Write ONE test file that tests the changed behaviour.
- Test what the code SHOULD do, judged from its names, comments, error messages and the obvious business rule, not merely what it returns today. That is how bugs are found.
- Cover: the normal case, edge cases (empty, missing, null, zero, negative, very large, wrong type, duplicates), boundaries (off by one), and error paths (does it throw or reject with the right error).
- Never use the network, a real database, email, payment or the real file system. Mock such modules with the framework's mocking (jest.mock / vi.mock), or test only the pure functions.
- If nothing in the file can be unit-tested without a running server, a database or a browser, return a skip reason instead of a test.
- Import the code under test exactly from the import path you are given. Use only the given framework and packages the project already has.
- Keep it to at most 12 focused tests with clear names.
Return ONLY JSON: {"skip":"" or "reason","covers":["function or behaviour names"],"test":"the complete test file"}.`;

const JUDGE_SYSTEM = `You are a senior QA engineer. A unit test written for a source file FAILED. Decide what is wrong:
- "code-bug": the source code really behaves wrongly (the test's expectation is what the code clearly should do).
- "test-mistake": the test is wrong (bad import or mock, wrong assumption about intended behaviour, environment problem, syntax error).
Be strict: call it a code bug only when you can name the input and the wrong result.
Return ONLY JSON: {"verdict":"code-bug"|"test-mistake","fixedTest":"the complete corrected test file when verdict is test-mistake, else empty","bugs":[{"title":"short title","severity":"High|Medium|Low","line":123,"input":"the input that shows the bug","why":"what goes wrong","fix":"how to fix the code"}]}`;

function numbered(text, changed, mask) {
  return text.split(/\r?\n/).map((l, i) => `${String(i + 1).padStart(5)}${!changed || changed.has(i + 1) ? ">" : " "} ${mask(l.slice(0, 300))}`).join("\n").slice(0, 24000);
}
const stripFence = t => String(t || "").replace(/^\s*```[\w-]*\s*\n/, "").replace(/\n```\s*$/, "");

/**
 * @param files  [{path, lines: Set|null}] changed files of the review (paths relative to the project)
 * @returns {{ framework, results: [{source, test, status, passed, failed, note, content}], findings }}
 */
export async function runAiTests(copyDir, files, { mask = t => t, hide = [], envExtra = {}, onStatus, shouldStop, log = () => {} }) {
  const fw = await framework(copyDir);
  const all = files.map(f => f.path);
  const candidates = files
    .filter(f => /\.(m?js|cjs|jsx|ts|tsx)$/i.test(f.path) && !/\.(test|spec)\.|(^|\/)(__tests__|tests?|e2e|cypress|playwright)\/|\.config\.|\.d\.ts$|(^|\/)(public|static|assets|migrations|seeders?|scripts)\//i.test(f.path))
    .filter(f => fw.name !== "node:test" || !/\.tsx?$/.test(f.path))
    .sort((a, b) => (b.lines ? b.lines.size : 1e6) - (a.lines ? a.lines.size : 1e6))
    .slice(0, MAX_FILES);
  const example = await exampleTest(copyDir, all);
  const results = [], findings = [];
  const out = text => tidy(text, { mask, hide });
  let k = 0;
  for (const f of candidates) {
    if (shouldStop?.()) break;
    onStatus?.(`AI unit tests: writing tests for ${f.path} (${++k} of ${candidates.length})…`);
    const source = await fs.readFile(path.join(copyDir, f.path), "utf8").catch(() => "");
    if (!source || source.length > 120000) continue;
    const ext = path.extname(f.path);
    const base = path.basename(f.path, ext);
    const testRel = path.posix.join(path.posix.dirname(f.path), `${base}.qa-generated.test${ext}`);
    const testFull = path.join(copyDir, testRel);
    const esm = ext === ".mjs" || (ext !== ".cjs" && (fw.type === "module" || /\.tsx?$/.test(ext) || /^\s*(import|export)\s/m.test(source)));
    const brief = [
      `FRAMEWORK: ${fw.name}${fw.name === "node:test" ? " (import { test, describe } from 'node:test' and assert from 'node:assert/strict')" : ""}`,
      `MODULE STYLE: ${esm ? "ES modules (import/export)" : "CommonJS (require/module.exports)"}`,
      `THE TEST FILE WILL BE SAVED AS: ${testRel}`,
      `IMPORT THE CODE UNDER TEST FROM: ./${base}${esm && !/\.tsx?$/.test(ext) ? ext : ""}`,
      example,
      `SOURCE FILE ${f.path}:\n${numbered(source, f.lines, mask)}`
    ].filter(Boolean).join("\n\n");
    const entry = { source: f.path, test: testRel, status: "skipped", passed: 0, failed: 0, note: "", content: "" };
    results.push(entry);
    let written;
    try { written = await askAi({ system: WRITE_SYSTEM, user: brief, maxTokens: 6000, onStatus }); }
    catch (err) { entry.status = "error"; entry.note = `The AI could not write the test: ${err.message}`.slice(0, 300); log(entry.note); if (/quota|429|rate limit|API key|credit/i.test(err.message)) break; continue; }
    if (written?.skip || !written?.test) { entry.note = String(written?.skip || "The AI wrote no test.").slice(0, 300); continue; }
    let content = stripFence(written.test);
    for (let round = 0; round < 2; round++) {
      if (shouldStop?.()) break;
      await fs.writeFile(testFull, content, "utf8");
      onStatus?.(`AI unit tests: running the tests for ${f.path}…`);
      const r = await runStep(process.execPath, fw.run(testFull), { cwd: copyDir, env: safeEnv(envExtra), timeoutMs: TEST_MS, shouldStop });
      const text = out(r.out);
      const counts = readTestOutput(text);
      entry.content = content;
      entry.passed = counts.passed || 0;
      entry.failed = counts.failed || 0;
      if (r.stopped) { entry.status = "stopped"; break; }
      if (r.code === 0 && !r.timedOut) { entry.status = "passed"; entry.note = `${entry.passed || "All"} test(s) passed.`; break; }
      if (r.timedOut) { entry.status = "error"; entry.note = "The test did not finish in time."; break; }
      onStatus?.(`AI unit tests: a test failed for ${f.path}, checking whether the code or the test is wrong…`);
      let verdict;
      try {
        verdict = await askAi({ system: JUDGE_SYSTEM, user: `SOURCE FILE ${f.path}:\n${numbered(source, f.lines, mask)}\n\nTEST FILE ${testRel}:\n${content.slice(0, 12000)}\n\nTEST OUTPUT:\n${text.slice(-6000)}`, maxTokens: 6000, onStatus });
      } catch (err) { entry.status = "error"; entry.note = `The AI could not judge the failure: ${err.message}`.slice(0, 300); break; }
      if (verdict?.verdict === "code-bug" && Array.isArray(verdict.bugs) && verdict.bugs.length) {
        entry.status = "bug";
        entry.note = `${entry.failed || "Some"} test(s) failed: the AI judged it a bug in the code.`;
        const lines = source.split(/\r?\n/);
        for (const b of verdict.bugs.slice(0, 5)) {
          const n = Math.min(Math.max(Number(b.line) || 0, 0), lines.length);
          findings.push({
            source: "AI unit test", sev: ["High", "Medium", "Low"].includes(b.severity) ? b.severity : "Medium", owasp: "Functional (unit test)",
            title: String(b.title || "Wrong result from the changed code").slice(0, 160), file: f.path, line: n,
            code: [`Test: ${testRel} (saved with this report)`, b.input ? `Input: ${String(b.input).slice(0, 400)}` : "", "", "Failure:", counts.failures.slice(0, 5).map(x => "- " + x).join("\n"), text.split(/\r?\n/).filter(l => /expected|received|actual|assert|error/i.test(l)).slice(0, 12).join("\n")].filter(x => x !== "").join("\n").slice(0, 3000),
            why: String(b.why || "").slice(0, 1200), fix: String(b.fix || "").slice(0, 1200)
          });
        }
        break;
      }
      if (verdict?.fixedTest && round === 0) { content = stripFence(verdict.fixedTest); continue; } // one repair of the test, then run again
      entry.status = "discarded";
      entry.note = "The test kept failing because of the test itself, not the code, so it was not counted as a bug.";
      break;
    }
    await fs.rm(testFull, { force: true });
  }
  log(`AI unit tests (${fw.name}): ${results.map(r => `${r.source} ${r.status}`).join(", ") || "none"}`);
  return { framework: fw.name, results, findings };
}
