import type { Browser, Page } from "puppeteer";
import * as fs from "fs";
import * as path from "path";

// Overridable only for local testing
export const BASE_URL = process.env.PANDORA_BASE_URL || "https://www.pandoracampus.it";

export interface TocItem {
  docbookId: string;
  title: string;
  pageNum: number;
}

// ---------------------------------------------------------------------------
// Settings (command-line flags or environment variables)
// ---------------------------------------------------------------------------

function flagValue(name: string): string | undefined {
  const args = process.argv.slice(2);
  const i = args.indexOf(`--${name}`);
  if (i !== -1 && args[i + 1] && !args[i + 1].startsWith("--")) return args[i + 1];
  const inline = args.find((a) => a.startsWith(`--${name}=`));
  return inline ? inline.split("=").slice(1).join("=") : undefined;
}

function numberSetting(flag: string, env: string, fallback: number): number {
  const raw = flagValue(flag) ?? process.env[env];
  const n = raw ? parseInt(raw, 10) : NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export const settings = {
  // Hidden browser by default; pass --show (or SHOW_BROWSER=1) to watch it work
  headless: !(process.argv.includes("--show") || process.env.SHOW_BROWSER === "1"),
  // How many reader tabs work at the same time
  concurrency: numberSetting("concurrency", "CONCURRENCY", 2),
  // Attempts per section before giving up on it
  maxAttempts: numberSetting("attempts", "MAX_ATTEMPTS", 4),
  navigationTimeout: 60_000,
  contentTimeout: 45_000,
  // Re-download sections even if their PDF already exists
  force: process.argv.includes("--force"),
};

/** Positional (non-flag) command-line arguments. */
export function positionalArgs(): string[] {
  const out: string[] = [];
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      if (["--concurrency", "--attempts", "--format", "--page-size", "--pdf-layout"].includes(a)) i++; // skip its value
      continue;
    }
    out.push(a);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Browser
// ---------------------------------------------------------------------------

export async function launchBrowser(): Promise<Browser> {
  const puppeteer = (await import("puppeteer")).default;
  return puppeteer.launch({
    headless: settings.headless,
    defaultViewport: { width: 1280, height: 900 },
    protocolTimeout: 180_000,
    args: [
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--disable-extensions",
      "--no-first-run",
      "--mute-audio",
      "--disable-background-networking",
      // Chrome refuses to start as root (e.g. in Docker) without this
      ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []),
    ],
  });
}

// Requests that the reader does not need to show the text
const BLOCKED_HOSTS = [
  "google-analytics.com",
  "googletagmanager.com",
  "doubleclick.net",
  "facebook.net",
  "facebook.com",
  "hotjar.com",
  "clarity.ms",
  "iubenda.com",
  "cookiebot.com",
];

/**
 * Configure a page for light, predictable scraping.
 * Blocking is done with CDP (not request interception) so the browser cache
 * keeps working and the reader's scripts are not re-downloaded every time.
 */
export async function preparePage(page: Page): Promise<void> {
  page.setDefaultNavigationTimeout(settings.navigationTimeout);
  page.setDefaultTimeout(settings.contentTimeout);
  const client = await page.createCDPSession();
  await client.send("Network.enable");
  await client.send("Network.setBlockedURLs", {
    urls: [
      ...BLOCKED_HOSTS.map((h) => `*${h}*`),
      "*.mp4*",
      "*.webm*",
      "*.mp3*",
      // The reader pre-loads text-to-speech audio we never use
      "*Texttospeechoperation/getaudio*",
      "*texttospeechoperation/getaudio*",
    ],
  });
}

// ---------------------------------------------------------------------------
// File names and resume
// ---------------------------------------------------------------------------

export function pageBaseName(item: TocItem): string {
  return `page_${item.pageNum.toString().padStart(3, "0")}_${item.docbookId.replace(
    /[^a-zA-Z0-9]/g,
    "_"
  )}`;
}

/** Same rule as check-downloads: a PDF under 1 KB counts as failed. */
export function isAlreadyDownloaded(bookDir: string, item: TocItem): boolean {
  const file = path.join(bookDir, `${pageBaseName(item)}.pdf`);
  try {
    return fs.statSync(file).size > 1000;
  } catch {
    return false;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Content extraction
// ---------------------------------------------------------------------------

/** Wait until #selectableArea has text and has stopped changing. */
async function waitForContent(page: Page): Promise<void> {
  await page.waitForFunction(
    () => {
      const el = document.querySelector("#selectableArea");
      const loader = document.querySelector("#reader-main-loader");
      const loaderDone = !loader || loader.classList.contains("hide");
      return !!el && loaderDone && (el.textContent || "").trim().length > 0;
    },
    { timeout: settings.contentTimeout, polling: 250 }
  );

  // Wait for the HTML to be stable for ~600 ms (content may arrive in pieces)
  let last = -1;
  let stableSince = Date.now();
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const len = await page.evaluate(
      () => document.querySelector("#selectableArea")?.innerHTML.length ?? 0
    );
    if (len !== last) {
      last = len;
      stableSince = Date.now();
    } else if (Date.now() - stableSince >= 600) {
      break;
    }
    await sleep(200);
  }

  // Give images inside the content a short chance to finish loading
  await page
    .waitForFunction(
      () =>
        Array.from(document.querySelectorAll("#selectableArea img")).every(
          (img) => (img as HTMLImageElement).complete
        ),
      { timeout: 10_000, polling: 250 }
    )
    .catch(() => {});
}

interface ExtractedContent {
  html: string;
  styles: string;
  computedStyles: string;
  baseUrl: string;
}

async function extractContent(page: Page, withStyles: boolean): Promise<ExtractedContent> {
  const data = await page.evaluate((withStyles: boolean) => {
    const element = document.querySelector("#selectableArea");
    if (!element) return null;

    let allStyles = "";
    let computedStyles = "";
    if (withStyles) {
      for (const sheet of Array.from(document.styleSheets)) {
        try {
          for (const rule of Array.from(sheet.cssRules || [])) {
            allStyles += rule.cssText + "\n";
          }
        } catch {
          // Cross-origin stylesheet: not readable, skip it
        }
      }

      const props = [
        "font-family", "font-size", "font-weight", "font-style", "line-height",
        "color", "text-align", "text-decoration", "margin", "padding",
        "background-color", "width", "max-width", "text-indent",
        "letter-spacing", "word-spacing",
      ];
      const cs = window.getComputedStyle(element);
      computedStyles = "#selectableArea {\n";
      for (const p of props) {
        const v = cs.getPropertyValue(p);
        if (v && !["initial", "normal", "auto"].includes(v)) {
          computedStyles += `  ${p}: ${v} !important;\n`;
        }
      }
      computedStyles += "}\n";
    }

    const clone = element.cloneNode(true) as Element;

    // Make image and link URLs absolute so they work outside the reader
    clone.querySelectorAll("img[src]").forEach((img) => {
      img.setAttribute("src", (img as HTMLImageElement).src);
      img.removeAttribute("srcset");
      img.removeAttribute("loading");
    });
    clone.querySelectorAll("a[href]").forEach((a) => {
      a.setAttribute("href", (a as HTMLAnchorElement).href);
    });

    // Glossary popups: keep only their text
    clone
      .querySelectorAll('.glossary-popup, [class*="glossary-popup"]')
      .forEach((popup) => {
        const text = popup.textContent?.replace(/Vai al Glossario/g, "").trim() || "";
        if (text) popup.parentNode?.replaceChild(document.createTextNode(text), popup);
        else popup.remove();
      });

    // Personal notes, highlights and glosses
    clone
      .querySelectorAll(
        '.mask, [class*="mask"], [id*="mask-"], [id*="complement-"], .glossa, [class*="glossa"]'
      )
      .forEach((m) => m.remove());

    clone.querySelectorAll("div:empty, span:empty, p:empty").forEach((empty) => {
      if (!empty.hasAttributes() || (empty.attributes.length === 1 && empty.className)) {
        empty.remove();
      }
    });

    return {
      html: clone.outerHTML,
      styles: allStyles,
      computedStyles,
      baseUrl: location.href,
    };
  }, withStyles);

  if (!data) throw new Error("#selectableArea not found");
  return data;
}

// ---------------------------------------------------------------------------
// PDF rendering (one shared tab, used by one section at a time)
// ---------------------------------------------------------------------------

class PdfRenderer {
  private page: Page | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private browser: Browser) {}

  render(html: string, filePath: string): Promise<void> {
    const job = this.queue.then(() => this.doRender(html, filePath));
    this.queue = job.catch(() => {});
    return job;
  }

  private async doRender(html: string, filePath: string): Promise<void> {
    if (!this.page || this.page.isClosed()) {
      this.page = await this.browser.newPage();
      this.page.setDefaultTimeout(60_000);
    }
    try {
      await this.page.setContent(html, { waitUntil: "load", timeout: 60_000 });
      const tmp = `${filePath}.part`;
      await this.page.pdf({
        path: tmp,
        format: "A4",
        printBackground: true,
        margin: { top: "1cm", right: "1cm", bottom: "1cm", left: "1cm" },
        timeout: 120_000,
      });
      // Rename only when complete, so a crash never leaves a half-written PDF
      fs.renameSync(tmp, filePath);
    } catch (error) {
      // Throw the tab away; a fresh one will be created for the next section
      await this.page?.close().catch(() => {});
      this.page = null;
      throw error;
    }
  }

  async close(): Promise<void> {
    await this.page?.close().catch(() => {});
  }
}

function buildPrintableHtml(content: ExtractedContent, styles: string, computedStyles: string): string {
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<base href="${content.baseUrl.replace(/"/g, "&quot;")}">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    margin: 0; padding: 0; background: white;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif;
  }
  body { padding: 20px; line-height: 1.6; color: #333; }

  /* Original stylesheets from the reader */
  ${styles}

  /* Essential computed styles for the content element */
  ${computedStyles}

  #selectableArea {
    display: block !important; visibility: visible !important; opacity: 1 !important;
    position: relative !important; clear: both !important; overflow: visible !important;
    line-height: 1.6 !important;
  }
  #selectableArea p, #selectableArea div, #selectableArea span {
    position: relative !important; float: none !important; clear: both !important;
    display: block !important;
  }
  #selectableArea span { display: inline !important; }
  #selectableArea img { max-width: 100% !important; height: auto !important; }

  [class*="overlay"], [class*="modal"], [class*="popup"],
  [id*="overlay"], [id*="modal"], [id*="popup"],
  [class*="cookie"], [id*="cookie"],
  .mask, .glossa, [class*="mask"], [class*="glossa"],
  [id*="mask-"], [id*="complement-"],
  .glossary-popup, [class*="glossary-popup"] {
    display: none !important; visibility: hidden !important;
  }

  #selectableArea p { margin-bottom: 1em !important; margin-top: 0 !important; }
  #selectableArea p:last-child { margin-bottom: 0 !important; }
  #selectableArea div:empty, #selectableArea span:empty { display: none !important; }

  * {
    -webkit-print-color-adjust: exact !important;
    color-adjust: exact !important;
    print-color-adjust: exact !important;
  }
  @media print { body { margin: 0; padding: 10px; } }
</style>
</head>
<body>
${content.html}
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Download engine
// ---------------------------------------------------------------------------

export interface DownloadResult {
  downloaded: TocItem[];
  skipped: TocItem[];
  failed: TocItem[];
}

/**
 * Download the given sections as PDFs using a small pool of reused tabs.
 * Sections whose PDF already exists are skipped (resume), failures are
 * retried with growing pauses.
 */
export async function downloadSections(
  browser: Browser,
  firstPage: Page,
  tocItems: TocItem[],
  bookDir: string,
  bookNumber: string
): Promise<DownloadResult> {
  const result: DownloadResult = { downloaded: [], skipped: [], failed: [] };

  const htmlDir = path.join(bookDir, "html");
  fs.mkdirSync(htmlDir, { recursive: true });
  const stylesPath = path.join(htmlDir, "styles.css");
  const computedPath = path.join(htmlDir, "computed.css");

  // Styles are the same for every section: read them once (or from disk)
  let styles: string | null = fs.existsSync(stylesPath) ? fs.readFileSync(stylesPath, "utf8") : null;
  let computedStyles: string = fs.existsSync(computedPath) ? fs.readFileSync(computedPath, "utf8") : "";

  const todo = tocItems.filter((item) => {
    if (!settings.force && isAlreadyDownloaded(bookDir, item)) {
      result.skipped.push(item);
      return false;
    }
    return true;
  });

  if (result.skipped.length > 0) {
    console.log(`⏭️  ${result.skipped.length} sections already downloaded, skipping them`);
  }
  if (todo.length === 0) return result;

  const total = tocItems.length;
  let done = result.skipped.length;
  const renderer = new PdfRenderer(browser);

  const processItem = async (page: Page, item: TocItem): Promise<void> => {
    const url = `${BASE_URL}/doi/${bookNumber}/${item.docbookId}`;
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await waitForContent(page);

    const needStyles = styles === null;
    const content = await extractContent(page, needStyles);
    if (needStyles && styles === null) {
      styles = content.styles;
      computedStyles = content.computedStyles;
      fs.writeFileSync(stylesPath, styles, "utf8");
      fs.writeFileSync(computedPath, computedStyles, "utf8");
    }

    const base = pageBaseName(item);
    // Keep the clean HTML too: useful for other output formats (e.g. EPUB)
    fs.writeFileSync(path.join(htmlDir, `${base}.html`), content.html, "utf8");

    const printable = buildPrintableHtml(content, styles ?? "", computedStyles);
    await renderer.render(printable, path.join(bookDir, `${base}.pdf`));
  };

  // Shared queue consumed by the workers
  const queue = [...todo];
  const workerCount = Math.max(1, Math.min(settings.concurrency, todo.length));

  const worker = async (workerId: number, initialPage: Page): Promise<void> => {
    let page = initialPage;
    for (;;) {
      const item = queue.shift();
      if (!item) return;

      let success = false;
      for (let attempt = 1; attempt <= settings.maxAttempts; attempt++) {
        try {
          if (page.isClosed()) {
            page = await browser.newPage();
            await preparePage(page);
            extraPages.push(page);
          }
          await processItem(page, item);
          success = true;
          break;
        } catch (error) {
          const msg = error instanceof Error ? error.message.split("\n")[0] : String(error);
          if (attempt < settings.maxAttempts) {
            const wait = 2000 * 2 ** (attempt - 1); // 2s, 4s, 8s, ...
            console.warn(
              `   ⚠️  [${workerId}] "${item.title}" failed (attempt ${attempt}/${settings.maxAttempts}): ${msg}. Retrying in ${wait / 1000}s`
            );
            // A stuck tab is the usual cause: replace it
            await page.close().catch(() => {});
            await sleep(wait);
          } else {
            console.error(`   ✗ [${workerId}] "${item.title}" failed for good: ${msg}`);
          }
        }
      }

      done++;
      if (success) {
        result.downloaded.push(item);
        console.log(`✓ [${done}/${total}] ${item.title}`);
      } else {
        result.failed.push(item);
      }

      // Be gentle with the server
      await sleep(300);
    }
  };

  const pages: Page[] = [firstPage];
  const extraPages: Page[] = [];
  for (let i = 1; i < workerCount; i++) {
    const p = await browser.newPage();
    await preparePage(p);
    pages.push(p);
  }

  console.log(
    `Downloading ${todo.length} sections with ${workerCount} tab(s)${settings.headless ? " (hidden browser)" : ""}...`
  );

  try {
    await Promise.all(pages.map((p, i) => worker(i + 1, p)));
  } finally {
    await renderer.close();
    for (const p of [...pages.slice(1), ...extraPages]) await p.close().catch(() => {});
  }

  // Keep results in book order
  const order = (a: TocItem, b: TocItem) => a.pageNum - b.pageNum;
  result.downloaded.sort(order);
  result.failed.sort(order);
  return result;
}
