/**
 * Builds an EPUB and/or a single PDF from a book saved by book-api.ts.
 * Works offline: no login needed, only the files in downloads/<book>/.
 *
 *   npm run export -- downloads/10_979_1255_970408 --format epub
 */
import type { Browser } from "puppeteer";
import * as fs from "fs";
import * as path from "path";
import JSZip from "jszip";
import { PDFDocument, PDFName, PDFString } from "pdf-lib";
import { BookState, TocNode, Unit, boxIdsIn, loadState, loadUnit } from "./book-api";
import { launchBrowser, positionalArgs } from "./downloader";
import { buildLatex } from "./export-latex";
import { PageSize, PdfLayout, injectSplitter, layoutPrintedPages, pdfOptionsFromArgs, printPagesCss } from "./print-layout";

export type OutputFormat = "epub" | "pdf" | "latex";

export function formatsFromArgs(): OutputFormat[] {
  const args = process.argv.slice(2);
  const i = args.indexOf("--format");
  const raw = (i !== -1 ? args[i + 1] : args.find((a) => a.startsWith("--format="))?.split("=")[1]) || "both";
  const v = raw.toLowerCase();
  if (v === "both") return ["epub", "pdf"];
  if (v === "all") return ["epub", "pdf", "latex"];
  const out = v
    .split(",")
    .map((f) => (f === "tex" ? "latex" : f))
    .filter((f): f is OutputFormat => f === "epub" || f === "pdf" || f === "latex");
  if (out.length === 0) {
    console.error(`Unknown --format "${raw}". Use epub, pdf, latex (comma-separated), both (epub+pdf) or all.`);
    process.exit(1);
  }
  return out;
}

const BOOK_CSS = `
body { font-family: Georgia, "Times New Roman", serif; line-height: 1.45; margin: 0 4%; color: #111; }
h1, h2, h3, h4, h5, h6, .like-h1, .like-h2, .like-h3 {
  font-family: "Helvetica Neue", Arial, sans-serif; line-height: 1.25;
  margin: 1.2em 0 0.5em; font-weight: bold; text-indent: 0; text-align: left;
}
h1, .like-h1 { font-size: 1.6em; }
h2, .like-h2 { font-size: 1.35em; }
h3, .like-h3 { font-size: 1.15em; }
h4, h5, h6 { font-size: 1em; }
p { margin: 0; text-indent: 1.2em; text-align: justify; hyphens: auto; -webkit-hyphens: auto; }
header + p, .titoletto + p, h1 + p, h2 + p, h3 + p, h4 + p, td p, th p, li p, .testobox, .tabellacorpo, .tabellatestatina { text-indent: 0; }
/* Paragraph numbers, bold at the start of the paragraph as in print */
section.sect2 > header { margin: 0.5em 0 0; }
.pnum { float: left; font-weight: bold; margin-right: 0.35em; }
h4.titoletto, h3.titoletto { font-family: Georgia, "Times New Roman", serif; font-style: italic; font-weight: normal; font-size: 1.2em; margin: 1em 0 0.4em; }
/* Classes used by the publisher's markup (styles match the online reader) */
.emphatize { font-style: italic; }
.maiuscoletto { text-transform: uppercase; font-size: 0.9em; }
blockquote.corpominore, .corpominore { font-size: 0.93em; margin: 0.8em 0 0.8em 2em; }
.tabellacorpo, .tabellatestatina { margin: 0; text-align: left; }
.beginpage-side { display: block; text-align: right; font-size: 0.7em; color: #999; margin: 0; }
.end-of-page, .aside-clear, .highlight-box-action { display: none; }
.strong { font-weight: bold; }
.maiuscolo { text-transform: uppercase; }
.sup { vertical-align: super; font-size: 0.7em; line-height: 0; }
.sub { vertical-align: sub; font-size: 0.7em; line-height: 0; }
.sopratitolo { text-transform: uppercase; font-size: 0.9em; }
/* In-depth notes: smaller, with a rule on the left as in the printed book */
.evidenziato { font-size: 0.93em; border-left: 1px solid #444; padding-left: 0.8em; margin: 0.8em 0; }
/* Boxed insets ("Dubbi grammaticali", ...) */
aside.highlight-box { border: 1px solid #444; padding: 0.6em 1em; margin: 1.2em 0; page-break-inside: avoid; break-inside: avoid; }
aside.highlight-box h1, .highlight-box-title { font-size: 1em; text-transform: uppercase; text-align: center; letter-spacing: 0.05em; margin: 0.2em 0 0.6em; }
.testobox { margin: 0.15em 0; text-align: left; }
/* Cross-references ("cfr. IV.5a") look like the printed text but stay clickable */
a[href] { color: inherit; text-decoration: none; }
img { max-width: 100%; height: auto; }
figure { margin: 1em 0; text-align: center; }
figcaption { font-size: 0.85em; font-style: italic; }
table { border-collapse: collapse; width: 100%; margin: 1em 0; font-size: 0.9em; }
td, th { border: 1px solid #999; padding: 0.25em 0.4em; vertical-align: top; text-align: left; }
th, .th-header, .tabellatestatina { font-weight: bold; background: #eee; }
.tabellafonte { font-size: 0.85em; font-style: italic; }
.divtable-responsive { overflow: visible; }
.note-container { font-size: 0.85em; border-top: 1px solid #bbb; margin-top: 1.2em; padding-top: 0.5em; }
blockquote { margin: 0.8em 1.5em; font-size: 0.95em; }
sup, sub { line-height: 0; }
[role="doc-pagebreak"] { display: none; }
`;

const PRINT_CSS = `
@page { size: A4; margin: 2cm 2cm 2.2cm; }
body { margin: 0; font-size: 11pt; }
.chapter-start { break-before: page; }
h1, h2, h3, h4 { break-after: avoid; }
img, table, figure { break-inside: avoid; }
.cover { text-align: center; padding-top: 30%; }
.cover h1 { font-size: 2.2em; }
.cover p { font-size: 1.2em; margin-top: 1em; text-align: center; }
* { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
`;

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function safeFileName(title: string): string {
  return (
    title
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/[^a-zA-Z0-9 _.-]/g, "")
      .trim()
      .replace(/\s+/g, " ")
      .slice(0, 100) || "book"
  );
}

/**
 * Output file name: title plus the authors' surnames, e.g.
 * "Grammatica italiana - Serianni Castelvecchi" from "Serianni L., Castelvecchi A.".
 */
function outputBaseName(title: string, author?: string): string {
  const surnames = (author ?? "")
    .split(",")
    .map((name) =>
      name
        .trim()
        .split(/\s+/)
        .filter((w) => w && !/^[A-ZÀ-Ý]\.$/.test(w)) // drop initials like "L."
        .join(" ")
    )
    .filter(Boolean);
  return safeFileName(surnames.length ? `${title} - ${surnames.join(" ")}` : title);
}

function tocText(n: TocNode): string {
  const label = (n.label || "").trim();
  const title = (n.title || "").trim();
  if (label && title && !title.startsWith(label)) {
    // "1.2 Title" for numbers, "Capitolo I. Title" for words
    return /^[\dIVXLC.]+$/i.test(label) ? `${label} ${title}` : `${label}. ${title}`.replace(/\.\. /, ". ");
  }
  return title || label || "—";
}

interface Prepared {
  state: BookState;
  units: Unit[];
  fileOf: Map<string, string>; // element/section id -> unit file name
}

function prepare(bookDir: string): Prepared {
  const state = loadState(bookDir);
  if (!state) throw new Error(`No book.json in ${bookDir}: download the book first`);
  if (!state.complete) console.warn("⚠️ The download is not complete: the output will miss the last sections.");

  const units: Unit[] = [];
  const fileOf = new Map<string, string>();
  let missingBoxes = 0;
  for (const id of state.order) {
    const loaded = loadUnit(bookDir, id);
    if (!loaded) continue;
    const u = { ...loaded };
    const file = `u${String(units.length + 1).padStart(4, "0")}.xhtml`;

    // Attach the boxed insets this section refers to; toXhtml() moves each
    // one into the place of its title-only placeholder
    for (const boxId of boxIdsIn(u.content)) {
      const box = loadUnit(bookDir, boxId);
      if (!box) {
        missingBoxes++;
        continue;
      }
      u.content += `<div class="pc-box-source" data-box-id="${boxId.replace(/"/g, "&quot;")}">${box.content}</div>`;
    }

    units.push(u);
    for (const key of [u.idDocbook, u.idDocbookSection, u.idSectionUnit]) {
      if (key && !fileOf.has(key)) fileOf.set(key, file);
    }
    for (const m of u.content.matchAll(/\sid="([^"]+)"/g)) {
      if (!fileOf.has(m[1])) fileOf.set(m[1], file);
    }
  }
  if (missingBoxes > 0) {
    console.warn(`⚠️ ${missingBoxes} boxed insets are not downloaded yet: run the download command again to fetch them.`);
  }
  return { state, units, fileOf };
}

/** Where a TOC entry points: "file#id", or null if we don't have it. */
function tocTarget(n: TocNode, fileOf: Map<string, string>): { file: string; id: string } | null {
  for (const id of [n.idDocbook, n.linkend, n.idDocbookSection]) {
    if (id && fileOf.has(id)) return { file: fileOf.get(id)!, id };
  }
  for (const c of n.childs || []) {
    const t = tocTarget(c, fileOf);
    if (t) return t;
  }
  return null;
}

/**
 * Turn the reader's HTML into clean XHTML using the browser's own parser,
 * which handles entities and unclosed tags reliably.
 */
async function toXhtml(
  browser: Browser,
  units: Unit[],
  opts: { imagePrefix: string; images: Record<string, string>; fileOf: Record<string, string>; singleDocument: boolean }
): Promise<string[]> {
  const page = await browser.newPage();
  try {
    const out: string[] = [];
    // Process in chunks to keep each round trip small
    for (let i = 0; i < units.length; i += 25) {
      const chunk = units.slice(i, i + 25).map((u) => u.content);
      const res = await page.evaluate(
        (htmls: string[], o: typeof opts) => {
          const ser = new XMLSerializer();
          return htmls.map((html) => {
            const doc = new DOMParser().parseFromString(`<!DOCTYPE html><html><body>${html}</body></html>`, "text/html");
            const body = doc.body;
            body.querySelectorAll("script, style, link, iframe, object, embed, audio, video, button, input, select, textarea, form, noscript")
              .forEach((e) => e.remove());
            // Boxed insets: replace the title-only placeholder with the full box
            const boxIdOf = (el: Element) => {
              const target = (el.getAttribute("onclick") || "").match(/gotourl\('([^']+)'\)/i)?.[1];
              return target ? target.split("/").pop() || "" : el.id;
            };
            const sources = new Map<string, Element>();
            body.querySelectorAll(".pc-box-source").forEach((src) => {
              sources.set(src.getAttribute("data-box-id") || "", src);
              src.remove();
            });
            body.querySelectorAll(".highlight-box").forEach((ph) => {
              const src = sources.get(boxIdOf(ph));
              if (!src) {
                ph.querySelectorAll(".highlight-box-action").forEach((e) => e.remove());
                return;
              }
              const inner = src.querySelector(".standalone-box") || src.querySelector("#full-text-inner-container") || src;
              const aside = doc.createElement("aside");
              aside.className = "highlight-box";
              if (ph.id) aside.id = ph.id;
              while (inner.firstChild) aside.appendChild(inner.firstChild);
              ph.replaceWith(aside);
            });
            body.querySelectorAll(".end-of-page, .aside-clear, .highlight-box-action").forEach((e) => e.remove());
            body.querySelectorAll(".like-h2").forEach((e) => {
              if (!(e.textContent || "").trim() && !e.querySelector("img")) e.remove();
            });

            // Numbered paragraphs: the reader shows "24." as a big heading, the
            // printed book as a bold number at the start of the paragraph.
            // "Varianti libere e combinatorie - 4." is a subheading plus number.
            body.querySelectorAll("section.sect2 > header h3.like-h1, section.sect2 > header h3").forEach((h) => {
              const text = (h.textContent || "").replace(/\s+/g, " ").trim();
              const m = text.match(/^(?:(.*\S)\s+-\s+)?(\d+[a-z]?\.)$/i);
              if (!m) {
                h.classList.add("titoletto");
                return;
              }
              const num = doc.createElement("span");
              num.className = "pnum";
              if (h.id) num.id = h.id;
              num.textContent = m[2];
              if (m[1]) {
                const sub = doc.createElement("h4");
                sub.className = "titoletto";
                sub.textContent = m[1];
                h.before(sub);
              }
              h.replaceWith(num);
            });

            // Cross-references are written as onclick="gotoiddocbook('_12_1625')":
            // turn them into real links before event attributes are dropped
            body.querySelectorAll("a[onclick]").forEach((a) => {
              const js = a.getAttribute("onclick") || "";
              const id =
                js.match(/gotoiddocbook\('([^']+)'\)/i)?.[1] ||
                js.match(/gotourl\('([^']+)'\)/i)?.[1]?.split("/").pop();
              if (id) a.setAttribute("href", `#${id}`);
            });

            body.querySelectorAll('.glossary-popup, [class*="glossary-popup"]').forEach((p) => {
              const text = (p.textContent || "").replace(/Vai al Glossario/g, "").trim();
              p.replaceWith(doc.createTextNode(text));
            });
            body.querySelectorAll("*").forEach((el) => {
              for (const a of Array.from(el.attributes)) {
                if (/^on/i.test(a.name) || a.name.includes(":") || a.name.startsWith("data-")) el.removeAttribute(a.name);
              }
            });
            body.querySelectorAll("img").forEach((img) => {
              const src = img.getAttribute("src") || "";
              const local = o.images[src];
              if (local) img.setAttribute("src", o.imagePrefix + local);
              else if (!src.startsWith("data:")) { img.remove(); return; }
              img.removeAttribute("srcset");
              img.removeAttribute("loading");
              if (!img.hasAttribute("alt")) img.setAttribute("alt", "");
            });
            body.querySelectorAll("a").forEach((a) => {
              const href = a.getAttribute("href") || "";
              let id: string | null = null;
              if (href.startsWith("#")) id = href.slice(1);
              else {
                const m = href.match(/\/doi\/[^/]+\/[^/]+\/([^/?#]+)(?:[^#]*#(.+))?/);
                if (m) id = m[2] || m[1];
              }
              if (id && o.fileOf[id]) {
                a.setAttribute("href", o.singleDocument ? `#${id}` : `${o.fileOf[id]}#${id}`);
              } else if (/^https?:\/\//.test(href) && !href.includes("pandoracampus.it")) {
                // external link: keep
              } else if (a.hasAttribute("href")) {
                a.removeAttribute("href");
                a.removeAttribute("target");
              }
            });
            // Every section ends with a "Note" container, usually just the
            // heading: keep it only if there is something besides headings
            body.querySelectorAll(".note-container").forEach((n) => {
              const content = n.cloneNode(true) as Element;
              content.querySelectorAll("h1, h2, h3, h4, h5, h6").forEach((h) => h.remove());
              if (!(content.textContent || "").trim() && !content.querySelector("img")) n.remove();
            });
            body.querySelectorAll('span[id^="beginpage_"]').forEach((s) => {
              s.setAttribute("role", "doc-pagebreak");
              s.setAttribute("aria-label", s.id.replace("beginpage_", ""));
              s.textContent = "";
            });
            return Array.from(body.childNodes).map((n) => ser.serializeToString(n)).join("\n");
          });
        },
        chunk,
        opts
      );
      out.push(...res);
    }
    return out;
  } finally {
    await page.close();
  }
}

// ---------------------------------------------------------------------------
// EPUB
// ---------------------------------------------------------------------------

function mediaType(file: string): string {
  const ext = path.extname(file).toLowerCase();
  return ({ ".png": "image/png", ".gif": "image/gif", ".svg": "image/svg+xml", ".webp": "image/webp" } as Record<string, string>)[ext] || "image/jpeg";
}

function navList(nodes: TocNode[], fileOf: Map<string, string>, prefix: string): string {
  const items = nodes
    .map((n) => {
      const t = tocTarget(n, fileOf);
      const kids = n.childs?.length ? navList(n.childs, fileOf, prefix) : "";
      if (!t && !kids) return "";
      const head = t ? `<a href="${prefix}${t.file}#${esc(t.id)}">${esc(tocText(n))}</a>` : `<span>${esc(tocText(n))}</span>`;
      return `<li>${head}${kids}</li>`;
    })
    .filter(Boolean);
  return items.length ? `<ol>${items.join("")}</ol>` : "";
}

export async function buildEpub(browser: Browser, bookDir: string): Promise<string> {
  const { state, units, fileOf } = prepare(bookDir);
  console.log(`📗 Building EPUB from ${units.length} sections...`);
  const bodies = await toXhtml(browser, units, {
    imagePrefix: "../images/",
    images: state.images,
    fileOf: Object.fromEntries(fileOf),
    singleDocument: false,
  });

  const zip = new JSZip();
  zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
  zip.file(
    "META-INF/container.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`
  );
  zip.file("OEBPS/style.css", BOOK_CSS);

  const xhtml = (title: string, body: string, css = "../style.css") => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="it" xml:lang="it">
<head><meta charset="UTF-8"/><title>${esc(title)}</title><link rel="stylesheet" type="text/css" href="${css}"/></head>
<body>
${body}
</body>
</html>`;

  const manifest: string[] = [];
  const spine: string[] = [];

  // Title page
  zip.file(
    "OEBPS/text/title.xhtml",
    xhtml(state.title, `<section epub:type="titlepage" style="text-align:center;margin-top:30%"><h1>${esc(state.title)}</h1>${state.author ? `<p style="text-align:center">${esc(state.author)}</p>` : ""}</section>`)
  );
  manifest.push(`<item id="titlepage" href="text/title.xhtml" media-type="application/xhtml+xml"/>`);
  spine.push(`<itemref idref="titlepage"/>`);

  units.forEach((u, i) => {
    const file = `u${String(i + 1).padStart(4, "0")}.xhtml`;
    zip.file(`OEBPS/text/${file}`, xhtml(u.title || state.title, bodies[i]));
    const id = `u${i + 1}`;
    manifest.push(`<item id="${id}" href="text/${file}" media-type="application/xhtml+xml"/>`);
    spine.push(`<itemref idref="${id}"/>`);
  });

  const usedImages = new Set(Object.values(state.images));
  for (const name of usedImages) {
    const p = path.join(bookDir, "images", name);
    if (!fs.existsSync(p)) continue;
    zip.file(`OEBPS/images/${name}`, fs.readFileSync(p));
    manifest.push(`<item id="img-${name.replace(/\W/g, "_")}" href="images/${name}" media-type="${mediaType(name)}"/>`);
  }

  let nav = navList(state.toc, fileOf, "text/");
  if (!nav) {
    // No usable table of contents: one entry per section
    nav = `<ol>${units.map((u, i) => `<li><a href="text/u${String(i + 1).padStart(4, "0")}.xhtml">${esc(u.title || `Sezione ${i + 1}`)}</a></li>`).join("")}</ol>`;
  }
  zip.file(
    "OEBPS/nav.xhtml",
    xhtml("Indice", `<nav epub:type="toc" id="toc"><h1>Indice</h1>${nav}</nav>`, "style.css")
  );
  manifest.push(`<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`);
  manifest.push(`<item id="css" href="style.css" media-type="text/css"/>`);

  const modified = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  zip.file(
    "OEBPS/content.opf",
    `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="it">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">urn:pandoracampus:${esc(state.doi)}</dc:identifier>
    <dc:title>${esc(state.title)}</dc:title>
    ${state.author ? `<dc:creator>${esc(state.author)}</dc:creator>` : ""}
    <dc:language>it</dc:language>
    <dc:source>${esc(`https://www.pandoracampus.it/doi/${state.doi}`)}</dc:source>
    <meta property="dcterms:modified">${modified}</meta>
  </metadata>
  <manifest>
    ${manifest.join("\n    ")}
  </manifest>
  <spine>
    ${spine.join("\n    ")}
  </spine>
</package>`
  );

  const out = path.join(bookDir, `${outputBaseName(state.title, state.author)}.epub`);
  const buf = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 9 }, mimeType: "application/epub+zip" });
  fs.writeFileSync(out, buf);
  console.log(`✓ EPUB saved: ${out}`);
  return out;
}

// ---------------------------------------------------------------------------
// PDF (one file for the whole book, with bookmarks from the headings)
// ---------------------------------------------------------------------------

/** Chrome only fills in the PDF title (from <title>), so add author and language. */
async function setPdfMetadata(file: string, state: BookState): Promise<void> {
  const pdf = await PDFDocument.load(fs.readFileSync(file), { updateMetadata: false });
  pdf.setTitle(state.title, { showInWindowTitleBar: true });
  if (state.author) pdf.setAuthor(state.author);
  pdf.setLanguage("it");
  fs.writeFileSync(file, await pdf.save());
}

/** Give every PDF page the printed book's page number as its label (ix, 14, ...). */
async function setPageLabels(file: string, labels: string[]): Promise<void> {
  const pdf = await PDFDocument.load(fs.readFileSync(file), { updateMetadata: false });
  if (pdf.getPageCount() !== labels.length) {
    console.warn(`⚠️ ${pdf.getPageCount()} PDF pages but ${labels.length} printed pages: page labels skipped`);
    return;
  }
  const nums: unknown[] = [];
  labels.forEach((label, i) => {
    nums.push(i, pdf.context.obj({ P: PDFString.of(label || (i === 0 ? "Copertina" : "-")) }));
  });
  pdf.catalog.set(PDFName.of("PageLabels"), pdf.context.obj({ Nums: nums as any }));
  fs.writeFileSync(file, await pdf.save());
}

export async function buildPdf(
  browser: Browser,
  bookDir: string,
  options: { layout: PdfLayout; size: PageSize } = { layout: "print", size: { name: "A4", widthMm: 210, heightMm: 297 } }
): Promise<string> {
  const { state, units, fileOf } = prepare(bookDir);
  const hasMarkers = units.some((u) => /id="beginpage_/.test(u.content));
  const layout: PdfLayout = options.layout === "print" && !hasMarkers ? "flow" : options.layout;
  if (layout !== options.layout) console.warn("⚠️ This book has no printed page markers: using the flowing layout.");
  console.log(
    `📕 Building PDF from ${units.length} sections, ${layout === "print" ? "one page per printed page" : "flowing text"}, ` +
      `page size ${options.size.name} (this can take a few minutes for long books)...`
  );
  const bodies = await toXhtml(browser, units, {
    imagePrefix: "images/",
    images: state.images,
    fileOf: Object.fromEntries(fileOf),
    singleDocument: true,
  });

  let html: string;
  if (layout === "print") {
    // Section starts carry their first printed page, for pages without a marker
    const content = bodies
      .map((b, i) => {
        const page = units[i].beginPage;
        return (typeof page === "number" && page > 0 ? `<span class="pc-unit-start" data-page="${page}"></span>` : "") + b;
      })
      .join("\n");
    html = `<!DOCTYPE html>
<html lang="it"><head><meta charset="UTF-8"><title>${esc(state.title)}</title>
<style>${BOOK_CSS}${printPagesCss(options.size)}</style></head>
<body><div id="book">${content}</div></body></html>`;
  } else {
    // Top-level TOC entries start on a new page
    const chapterIds = state.toc.map((n) => tocTarget(n, fileOf)?.id).filter(Boolean) as string[];
    html = `<!DOCTYPE html>
<html lang="it"><head><meta charset="UTF-8"><title>${esc(state.title)}</title>
<style>${BOOK_CSS}${PRINT_CSS.replace("size: A4;", `size: ${options.size.widthMm}mm ${options.size.heightMm}mm;`)}</style></head>
<body>
<section class="cover"><h1>${esc(state.title)}</h1>${state.author ? `<p>${esc(state.author)}</p>` : ""}</section>
${bodies.map((b, i) => `<div class="unit" data-unit="${i}">${b}</div>`).join("\n")}
<script>
  for (const id of ${JSON.stringify(chapterIds)}) {
    const el = document.getElementById(id);
    if (!el) continue;
    // Break before the whole section block, not just the heading
    const unit = el.closest(".unit");
    (unit && unit.firstElementChild && unit.firstElementChild.contains(el) ? unit : el).classList.add("chapter-start");
  }
</script>
</body></html>`;
  }

  const htmlPath = path.join(bookDir, "print.html");
  fs.writeFileSync(htmlPath, html, "utf8");

  const page = await browser.newPage();
  try {
    await page.goto(`file://${path.resolve(htmlPath)}`, { waitUntil: "load", timeout: 0 });
    const out = path.join(bookDir, `${outputBaseName(state.title, state.author)}.pdf`);

    let labels: string[] | null = null;
    if (layout === "print") {
      await page.evaluate(() => document.fonts.ready);
      await injectSplitter(page);
      const res = await page.evaluate(layoutPrintedPages, {
        title: state.title,
        author: state.author,
        minPt: 6,
        maxPt: +Math.min(13, (11 * options.size.widthMm) / 150).toFixed(1),
      });
      labels = res.labels;
      console.log(
        `   ${labels.length} pages, main text size ${res.baseFontPt.toFixed(1)} pt` +
          (res.scaled ? `, ${res.scaled} very full pages scaled down` : "")
      );
    }

    await page.pdf({
      path: `${out}.part`,
      width: `${options.size.widthMm}mm`,
      height: `${options.size.heightMm}mm`,
      preferCSSPageSize: true,
      printBackground: true,
      ...(layout === "print"
        ? { displayHeaderFooter: false, margin: { top: 0, right: 0, bottom: 0, left: 0 } }
        : {
            displayHeaderFooter: true,
            headerTemplate: "<span></span>",
            footerTemplate:
              '<div style="font-size:8px;width:100%;text-align:center;color:#666;"><span class="pageNumber"></span></div>',
          }),
      outline: true,
      tagged: true,
      timeout: 0,
    });
    await setPdfMetadata(`${out}.part`, state);
    if (labels) await setPageLabels(`${out}.part`, labels);
    fs.renameSync(`${out}.part`, out);
    console.log(`✓ PDF saved: ${out}`);
    return out;
  } finally {
    await page.close();
  }
}

/** LaTeX source (latex/<name>.tex), compiled to PDF when a TeX engine is installed. */
export async function buildLatexForBook(browser: Browser, bookDir: string, options = pdfOptionsFromArgs()): Promise<string> {
  const { state, units, fileOf } = prepare(bookDir);
  const bodies = await toXhtml(browser, units, {
    imagePrefix: "images/",
    images: state.images,
    fileOf: Object.fromEntries(fileOf),
    singleDocument: true,
  });
  return buildLatex(browser, bookDir, state, units, bodies, outputBaseName(state.title, state.author), {
    printed: options.layout === "print",
    size: options.size,
    compile: !process.argv.includes("--no-compile"),
  });
}

export async function exportBook(browser: Browser, bookDir: string, formats: OutputFormat[]): Promise<void> {
  if (formats.includes("epub")) await buildEpub(browser, bookDir);
  if (formats.includes("pdf")) await buildPdf(browser, bookDir, pdfOptionsFromArgs());
  if (formats.includes("latex")) await buildLatexForBook(browser, bookDir);
}

// CLI: rebuild outputs from an already downloaded book, no login needed
if (require.main === module) {
  const dir = positionalArgs()[0];
  if (!dir) {
    console.error(
      "Usage: npm run export -- downloads/<book-folder> [--format epub,pdf,latex|both|all] [--no-compile] [--page-size A4|15x21cm] [--pdf-layout print|flow]"
    );
    process.exit(1);
  }
  (async () => {
    const browser = await launchBrowser();
    try {
      await exportBook(browser, dir, formatsFromArgs());
    } finally {
      await browser.close();
    }
  })().catch((e) => {
    console.error("❌ Export failed:", e);
    process.exit(1);
  });
}
