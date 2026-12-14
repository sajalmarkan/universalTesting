// A PDF's pages, opened with PDF.js inside the tool's own browser: the text each page holds (when it holds any) and a
// picture of each page. The pictures are for PDFs without real text (scanned pages, "Print to PDF" files that draw
// every letter as a shape): the AI reads them. The browser page is cut off from the internet; it gets only PDF.js
// (from node_modules) and the document.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "node_modules", "pdfjs-dist");
const ORIGIN = "https://pdf-pages.invalid";
const TYPES = { ".mjs": "text/javascript", ".js": "text/javascript", ".wasm": "application/wasm", ".json": "application/json" };
export const MAX_PDF_PAGES = Math.max(1, Number(process.env.PDF_PICTURE_PAGES || 40));

/** { total, pages: [{ text, image }] }: "image" is a base64 JPEG; at most MAX_PDF_PAGES pages. */
export async function pdfPages(buffer, { maxPages = MAX_PDF_PAGES } = {}) {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ serviceWorkers: "block" });
    await context.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (url.origin !== ORIGIN) return route.abort();
      if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>PDF pages</title>" });
      if (url.pathname === "/doc.pdf") return route.fulfill({ contentType: "application/pdf", body: buffer });
      const file = path.join(ROOT, decodeURIComponent(url.pathname));
      if (!file.startsWith(ROOT + path.sep)) return route.abort();
      const body = await fs.readFile(file).catch(() => null);
      if (!body) return route.fulfill({ status: 404, body: "" });
      return route.fulfill({ contentType: TYPES[path.extname(file)] || "application/octet-stream", body });
    });
    const page = await context.newPage();
    await page.goto(ORIGIN + "/");
    return await page.evaluate(async ({ maxPages }) => {
      const lib = await import("/build/pdf.min.mjs");
      await import("/build/pdf.worker.min.mjs"); // the reading part runs in this page; no separate worker file is fetched
      let pdf;
      try {
        pdf = await lib.getDocument({ url: "/doc.pdf", cMapUrl: "/cmaps/", cMapPacked: true, standardFontDataUrl: "/standard_fonts/", wasmUrl: "/wasm/", iccUrl: "/iccs/", isEvalSupported: false, disableWorkerRendering: true }).promise;
      } catch (err) {
        if (err?.name === "PasswordException") throw new Error("PDF_PASSWORD");
        throw err;
      }
      const pages = [];
      for (let n = 1; n <= Math.min(pdf.numPages, maxPages); n++) {
        const pg = await pdf.getPage(n);
        const content = await pg.getTextContent().catch(() => ({ items: [] }));
        const text = content.items.map(item => (item.str || "") + (item.hasEOL ? "\n" : "")).join("");
        const base = pg.getViewport({ scale: 1 });
        const viewport = pg.getViewport({ scale: Math.max(1, Math.min(2.5, 1400 / base.width)) }); // about 1400 px wide: small print stays readable
        const canvas = document.createElement("canvas");
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        await pg.render({ canvas, viewport }).promise;
        pages.push({ text, image: canvas.toDataURL("image/jpeg", 0.85).replace(/^data:[^,]*,/, "") });
        pg.cleanup();
      }
      return { total: pdf.numPages, pages };
    }, { maxPages });
  } catch (err) {
    if (/PDF_PASSWORD/.test(err.message)) throw new Error("This PDF is locked with a password, so it could not be read. Save a copy without the password, or copy its text into the \"Describe what to test\" box.");
    if (/Executable doesn't exist|browserType\.launch/.test(err.message)) throw new Error("The pages of this PDF could not be read as pictures because the tool's browser is not installed (run: npm run install:browser).");
    throw err;
  } finally {
    await browser.close().catch(() => {});
  }
}
