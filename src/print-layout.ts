/**
 * "Printed pages" PDF layout: one PDF page for every page of the printed
 * book, breaking exactly where the publisher's page markers are
 * (<span id="beginpage_89">), with each page's font size adjusted so its
 * text fits. Pages are labelled with the printed number (ix, 14, 15, ...).
 */

export interface PageSize {
  name: string;
  widthMm: number;
  heightMm: number;
}

export type PdfLayout = "print" | "flow";

const NAMED_SIZES: Record<string, [number, number]> = {
  a4: [210, 297],
  a5: [148, 210],
  b5: [176, 250],
  letter: [215.9, 279.4],
};

function flag(name: string): string | undefined {
  const args = process.argv.slice(2);
  const i = args.indexOf(`--${name}`);
  if (i !== -1 && args[i + 1] && !args[i + 1].startsWith("--")) return args[i + 1];
  return args.find((a) => a.startsWith(`--${name}=`))?.split("=").slice(1).join("=");
}

/** "A4", "A5", "B5", "letter", or WIDTHxHEIGHT with unit mm (default), cm or in: "150x210", "15x21cm". */
export function parsePageSize(raw: string): PageSize {
  const v = raw.trim().toLowerCase();
  if (NAMED_SIZES[v]) {
    const [w, h] = NAMED_SIZES[v];
    return { name: raw.toUpperCase(), widthMm: w, heightMm: h };
  }
  const m = v.match(/^(\d+(?:[.,]\d+)?)\s*[x×]\s*(\d+(?:[.,]\d+)?)\s*(mm|cm|in)?$/);
  if (!m) throw new Error(`Unknown page size "${raw}". Use A4, A5, B5, letter or e.g. 15x21cm / 150x210mm.`);
  const factor = m[3] === "cm" ? 10 : m[3] === "in" ? 25.4 : 1;
  const w = parseFloat(m[1].replace(",", ".")) * factor;
  const h = parseFloat(m[2].replace(",", ".")) * factor;
  if (w < 50 || h < 50 || w > 1000 || h > 1000) throw new Error(`Page size ${raw} looks wrong (${w}x${h} mm).`);
  return { name: `${+w.toFixed(1)}x${+h.toFixed(1)}mm`, widthMm: w, heightMm: h };
}

export function pdfOptionsFromArgs(): { layout: PdfLayout; size: PageSize } {
  const layoutRaw = (flag("pdf-layout") || "print").toLowerCase();
  if (layoutRaw !== "print" && layoutRaw !== "flow") {
    console.error(`Unknown --pdf-layout "${layoutRaw}". Use print or flow.`);
    process.exit(1);
  }
  let size: PageSize;
  try {
    size = parsePageSize(flag("page-size") || "A4");
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
  return { layout: layoutRaw as PdfLayout, size };
}

/** CSS for the printed-pages layout; sizes scale with the page. */
export function printPagesCss(size: PageSize): string {
  const w = size.widthMm;
  const h = size.heightMm;
  const side = +(w * 0.11).toFixed(1);
  const top = +(h * 0.075).toFixed(1);
  const bottom = +(h * 0.09).toFixed(1);
  return `
@page { size: ${w}mm ${h}mm; margin: 0; }
html, body { margin: 0; padding: 0; }
body { font-size: 11pt; line-height: 1.3; }
.pp {
  width: ${w}mm; height: ${h}mm; box-sizing: border-box;
  padding: ${top}mm ${side}mm ${bottom}mm; position: relative;
  overflow: hidden; break-after: page; page-break-after: always; contain: strict;
}
.pp:last-child { break-after: auto; page-break-after: auto; }
.pp-body { height: 100%; overflow: hidden; }
.pp-in { transform-origin: top left; }
.pp-num {
  position: absolute; left: 0; right: 0; bottom: ${+(bottom * 0.45).toFixed(1)}mm;
  text-align: center; font-size: 9pt; color: #444;
}
.pp img { max-height: ${+(h * 0.55).toFixed(0)}mm; }
.pp-cover .pp-body { display: flex; flex-direction: column; justify-content: center; text-align: center; }
.pp-cover h1 { font-size: 2.2em; }
.pp-cover p { text-align: center; font-size: 1.2em; }
.pc-cont { text-indent: 0 !important; margin-top: 0 !important; }
.beginpage-side, .pc-unit-start { display: none !important; }
h1, h2, h3, h4, .like-h1, .like-h2 { margin-top: 0.8em; }
.pp-in > :first-child, .pp-in > :first-child > :first-child { margin-top: 0; }
`;
}

/**
 * Runs in the browser (injected with injectSplitter). Splits root into the
 * printed book's pages: at the publisher's page markers
 * (<span id="beginpage_89">, "beginpage_r9" for roman front-matter pages)
 * and at section starts whose first page has no marker. Returns the pages in
 * order; the first one (label "") holds anything before the first marker.
 */
export function splitPrintedPages(root: HTMLElement): { label: string; content: HTMLElement }[] {
  const toRoman = (n: number) => {
    const map: [number, string][] = [[1000, "m"], [900, "cm"], [500, "d"], [400, "cd"], [100, "c"], [90, "xc"], [50, "l"], [40, "xl"], [10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"]];
    let out = "";
    for (const [v, s] of map) while (n >= v) { out += s; n -= v; }
    return out;
  };
  const labelOf = (raw: string) => {
    const r = raw.match(/^r(\d+)$/i);
    return r ? toRoman(parseInt(r[1], 10)) : raw;
  };

  // 1. Breakpoints in reading order: publisher markers, plus section starts
  //    whose first page has no marker (typically chapter openings)
  const candidates = Array.from(root.querySelectorAll('span[id^="beginpage_"], .pc-unit-start'));
  const breaks: { el: Element; label: string }[] = [];
  let lastNum = -1;
  let lastLabel = "";
  for (const el of candidates) {
    if (el.classList.contains("pc-unit-start")) {
      const p = parseInt(el.getAttribute("data-page") || "", 10);
      if (Number.isFinite(p) && p > lastNum && lastNum >= 0) {
        breaks.push({ el, label: String(p) });
        lastNum = p;
        lastLabel = String(p);
      }
      continue;
    }
    const raw = el.id.replace("beginpage_", "");
    const label = labelOf(raw);
    if (label === lastLabel) continue;
    if (/^\d+$/.test(raw)) {
      const n = parseInt(raw, 10);
      if (n <= lastNum) continue;
      lastNum = n;
    }
    breaks.push({ el, label });
    lastLabel = label;
  }

  // 2. Split the content at each breakpoint, from the last one backwards.
  //    Elements cut in two (a paragraph running onto the next page) are
  //    cloned without their id and marked as continuations.
  const splitAt = (node: Node): HTMLElement => {
    let parent = node.parentNode as HTMLElement;
    let first: Node = node;
    for (;;) {
      const clone = parent.cloneNode(false) as HTMLElement;
      clone.removeAttribute("id");
      if (parent !== root && first !== parent.firstChild) clone.classList.add("pc-cont");
      let n: Node | null = first;
      while (n) {
        const next: Node | null = n.nextSibling;
        clone.appendChild(n);
        n = next;
      }
      if (parent === root) return clone;
      parent.parentNode!.insertBefore(clone, parent.nextSibling);
      first = clone;
      parent = clone.parentNode as HTMLElement;
    }
  };

  const pieces: { label: string; content: HTMLElement }[] = [];
  for (let i = breaks.length - 1; i >= 0; i--) {
    pieces.unshift({ label: breaks[i].label, content: splitAt(breaks[i].el) });
  }
  pieces.unshift({ label: "", content: root }); // anything before the first marker
  root.removeAttribute("id");

  return pieces;
}

/** Make splitPrintedPages available to code running in the page. */
export async function injectSplitter(page: { addScriptTag(o: { content: string }): Promise<unknown> }): Promise<void> {
  await page.addScriptTag({ content: `window.__pcSplitPages = ${splitPrintedPages.toString()};` });
}

/**
 * Runs in the browser. Splits #book into pages at the page markers, wraps
 * each in a fixed-size .pp box and picks a font size so the text fits.
 * Returns the printed label of every PDF page, in order.
 */
export function layoutPrintedPages(opts: { title: string; author?: string; minPt: number; maxPt: number }): {
  labels: string[];
  scaled: number;
  baseFontPt: number;
} {
  const root = document.getElementById("book")!;

  const pieces: { label: string; content: HTMLElement }[] = (window as any).__pcSplitPages(root);

  // 3. One fixed-size box per page
  const hasContent = (el: Element) =>
    (el.textContent || "").replace(/\s+/g, "").length > 0 || !!el.querySelector("img, svg, table");
  const container = document.createElement("div");
  container.id = "pages";
  root.parentNode!.insertBefore(container, root);
  const makePage = (label: string, inner: Node[], extraClass = "") => {
    const pp = document.createElement("div");
    pp.className = `pp ${extraClass}`.trim();
    const body = document.createElement("div");
    body.className = "pp-body";
    const wrap = document.createElement("div");
    wrap.className = "pp-in";
    inner.forEach((n) => wrap.appendChild(n));
    body.appendChild(wrap);
    pp.appendChild(body);
    if (label) {
      const num = document.createElement("div");
      num.className = "pp-num";
      num.textContent = label;
      pp.appendChild(num);
    }
    container.appendChild(pp);
  };

  const labels: string[] = [];
  const cover = document.createElement("div");
  cover.innerHTML = `<h1></h1>${opts.author ? "<p></p>" : ""}`;
  cover.querySelector("h1")!.textContent = opts.title;
  if (opts.author) cover.querySelector("p")!.textContent = opts.author;
  makePage("", Array.from(cover.childNodes), "pp-cover");
  labels.push("");

  for (const piece of pieces) {
    if (!hasContent(piece.content)) continue;
    makePage(piece.label, [piece.content]);
    labels.push(piece.label);
  }
  if (root.parentNode !== null && !container.contains(root)) root.remove();

  // 4. Fit: find the largest font size at which each page's text fits,
  //    use one common size for most pages and shrink only the fuller ones
  const pages = Array.from(container.querySelectorAll<HTMLElement>(".pp"));
  const fits = (body: HTMLElement) => body.scrollHeight <= body.clientHeight + 1;
  const best: number[] = pages.map((pp) => {
    const body = pp.querySelector<HTMLElement>(".pp-body")!;
    let lo = opts.minPt;
    let hi = opts.maxPt;
    body.style.fontSize = `${hi}pt`;
    if (fits(body)) return hi;
    body.style.fontSize = `${lo}pt`;
    if (!fits(body)) return lo;
    for (let k = 0; k < 7; k++) {
      const mid = (lo + hi) / 2;
      body.style.fontSize = `${mid}pt`;
      if (fits(body)) lo = mid;
      else hi = mid;
    }
    return Math.floor(lo * 10) / 10;
  });

  const textPages = best.slice(1).filter((_, i) => labels[i + 1] !== "");
  const sorted = [...textPages].sort((a, b) => a - b);
  // 25th percentile: most pages share it, fuller pages get smaller text
  const base = sorted.length ? sorted[Math.floor(sorted.length * 0.25)] : 11;

  let scaled = 0;
  pages.forEach((pp, i) => {
    const body = pp.querySelector<HTMLElement>(".pp-body")!;
    const size = i === 0 ? base : Math.min(base, best[i]);
    body.style.fontSize = `${size}pt`;
    if (!fits(body)) {
      // Still too long at the smallest size (big tables, images): scale it down
      const inner = body.querySelector<HTMLElement>(".pp-in")!;
      const ratio = body.clientHeight / inner.scrollHeight;
      inner.style.transform = `scale(${ratio})`;
      inner.style.width = `${100 / ratio}%`;
      scaled++;
    }
  });

  return { labels, scaled, baseFontPt: base };
}
