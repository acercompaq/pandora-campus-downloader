/**
 * Downloads a book through the same JSON requests the Pandora Campus reader
 * makes, using a logged-in tab. No reader page is opened per section: each
 * section is one small request, and the "next section" id of each answer
 * gives the reading order, so every piece of text is fetched exactly once.
 *
 * Everything is saved under downloads/<book>/ so an interrupted run resumes
 * where it stopped, and the EPUB/PDF can be rebuilt later without logging in.
 */
import type { Page } from "puppeteer";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { BASE_URL, settings } from "./downloader";

export interface TocNode {
  idDocbook?: string;
  idDocbookSection?: string;
  linkend?: string;
  label?: string;
  title?: string;
  type?: string;
  pageNumber?: string;
  href?: string;
  childs?: TocNode[];
}

export interface Unit {
  idDocbook: string;
  idDocbookSection?: string;
  idSectionUnit?: string;
  title?: string;
  sectionTitle?: string;
  beginPage?: number;
  endPage?: number;
  nextIdDocbook?: string;
  prevIdDocbook?: string;
  content: string;
}

export interface BookState {
  doi: string; // e.g. 10.979.1255/970408
  bookReleaseId: string;
  title: string;
  author?: string;
  totalPages?: string;
  toc: TocNode[];
  order: string[]; // unit ids in reading order
  complete: boolean;
  images: Record<string, string>; // remote src -> local file name
  boxes?: string[]; // ids of the boxed insets ("Dubbi grammaticali", ...) already saved
  updatedAt: string;
}

/**
 * Boxed insets are sent as a placeholder (title only) whose onclick opens
 * the full box: <div class="highlight-box" onclick="gotourl('doi/<doi>/<boxId>')">.
 * The box itself comes from the same fetch request, with its own id.
 */
export function boxIdsIn(content: string): string[] {
  const ids: string[] = [];
  for (const m of content.matchAll(/<div\b[^>]*class="[^"]*highlight-box[^"]*"[^>]*>/gi)) {
    const target = m[0].match(/gotourl\('([^']+)'\)/i)?.[1];
    const id = target ? target.split("/").pop() : m[0].match(/\sid="([^"]+)"/)?.[1];
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

class SessionError extends Error {}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function bookDirFor(doi: string): string {
  return path.join(process.cwd(), "downloads", doi.replace(/[^a-zA-Z0-9]/g, "_"));
}

export function loadState(bookDir: string): BookState | null {
  const p = path.join(bookDir, "book.json");
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : null;
}

function saveState(bookDir: string, state: BookState): void {
  state.updatedAt = new Date().toISOString();
  const p = path.join(bookDir, "book.json");
  fs.writeFileSync(`${p}.part`, JSON.stringify(state, null, 2), "utf8");
  fs.renameSync(`${p}.part`, p);
}

function unitPath(bookDir: string, id: string): string {
  return path.join(bookDir, "units", `${id.replace(/[^a-zA-Z0-9_-]/g, "_")}.json`);
}

export function loadUnit(bookDir: string, id: string): Unit | null {
  const p = unitPath(bookDir, id);
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : null;
}

// ---------------------------------------------------------------------------
// HTTP through the logged-in tab (cookies are sent automatically)
// ---------------------------------------------------------------------------

async function rawGet(page: Page, url: string): Promise<{ status: number; text: string }> {
  return page.evaluate(async (u: string) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 45_000);
    try {
      const r = await fetch(u, { credentials: "include", signal: ctrl.signal });
      return { status: r.status, text: await r.text() };
    } finally {
      clearTimeout(timer);
    }
  }, url);
}

async function getJson(page: Page, url: string): Promise<any> {
  const { status, text } = await rawGet(page, url);
  if (status === 401 || status === 403) throw new SessionError(`HTTP ${status}`);
  if (status >= 400) throw new Error(`HTTP ${status} for ${url}`);
  try {
    return JSON.parse(text);
  } catch {
    // An HTML page instead of JSON usually means we were logged out
    throw new SessionError("answer is not JSON (session expired?)");
  }
}

export type Relogin = () => Promise<Page>;

/** Run fn with retries and growing pauses; log in again if the session dropped. */
async function withRetry<T>(
  label: string,
  getPage: () => Page,
  relogin: Relogin | undefined,
  setPage: (p: Page) => void,
  fn: (page: Page) => Promise<T>
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= settings.maxAttempts; attempt++) {
    try {
      return await fn(getPage());
    } catch (error) {
      lastError = error;
      const msg = error instanceof Error ? error.message.split("\n")[0] : String(error);
      if (attempt === settings.maxAttempts) break;
      const wait = 2000 * 2 ** (attempt - 1);
      console.warn(`   ⚠️  ${label}: ${msg} (attempt ${attempt}/${settings.maxAttempts}), retrying in ${wait / 1000}s`);
      await sleep(wait);
      if (error instanceof SessionError && relogin) {
        console.log("   🔑 Logging in again...");
        setPage(await relogin());
      }
    }
  }
  throw lastError;
}

// ---------------------------------------------------------------------------
// Book download
// ---------------------------------------------------------------------------

function fetchUnitUrl(doi: string, id: string): string {
  return `${BASE_URL}/reader/maincomponentoperationsrouter/fetch?targetUrl=${encodeURIComponent(
    `/doi/${doi}/${id}`
  )}`;
}

function flattenToc(nodes: TocNode[], out: TocNode[] = []): TocNode[] {
  for (const n of nodes) {
    out.push(n);
    if (n.childs?.length) flattenToc(n.childs, out);
  }
  return out;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

/** Titles the site uses for its own pages, never a real book title. */
const GENERIC_TITLE = /^pandora\s*campus/i;

/**
 * Title and authors of a book. The reader page's <title> is always
 * "Pandoracampus Reader", so read the book's home page (/doi/<doi>), whose
 * <title> is "<Book title> - Home libro" and whose first "ul.authors" list
 * holds the authors ("Serianni L.", "Castelvecchi A."). Falls back to the DOI.
 */
async function fetchBookMeta(page: Page, doi: string): Promise<{ title: string; author?: string }> {
  let title = doi;
  let author: string | undefined;
  try {
    const { text } = await rawGet(page, `${BASE_URL}/doi/${doi}`);
    const heading = text.match(/<h2[^>]*class="title"[^>]*>([^<]+)</i)?.[1];
    const head = text.match(/<title>([^<]+)<\/title>/i)?.[1]?.replace(/\s+-\s+Home libro\s*$/i, "");
    const t = [heading, head]
      .map((s) => s && decodeEntities(s.replace(/\s+/g, " ").trim()))
      .find((s) => s && !GENERIC_TITLE.test(s));
    if (t) title = t;

    const list = text.match(/<ul class="authors">([\s\S]*?)<\/ul>/i)?.[1];
    if (list) {
      const names = Array.from(list.matchAll(/<li>([\s\S]*?)<\/li>/gi))
        .map((m) => decodeEntities(m[1].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim()))
        .filter(Boolean);
      if (names.length) author = names.join(", ");
    }
  } catch {
    // not essential
  }
  return { title, author };
}

/** Parse a reader link: https://www.pandoracampus.it/doi/10.979.1255/970408/_12_2127 */
export function parseBookUrl(url: string): { doi: string; id?: string } | null {
  const m = url.match(/\/doi\/([\d.]+\/[^/?#]+)(?:\/([^/?#]+))?/);
  return m ? { doi: m[1], id: m[2] } : null;
}

export async function downloadBook(
  initialPage: Page,
  doi: string,
  startId: string | undefined,
  relogin?: Relogin
): Promise<{ bookDir: string; state: BookState }> {
  let page = initialPage;
  const getPage = () => page;
  const setPage = (p: Page) => (page = p);
  const retry = <T>(label: string, fn: (p: Page) => Promise<T>) =>
    withRetry(label, getPage, relogin, setPage, fn);

  const bookDir = bookDirFor(doi);
  fs.mkdirSync(path.join(bookDir, "units"), { recursive: true });
  fs.mkdirSync(path.join(bookDir, "images"), { recursive: true });

  let state = settings.force ? null : loadState(bookDir);

  const fetchUnit = async (id: string): Promise<Unit> => {
    const json = await retry(`section ${id}`, (p) => getJson(p, fetchUnitUrl(doi, id)));
    const v = json?.values;
    if (!json?.success || !v || typeof v.content !== "string") {
      throw new Error(`unexpected answer for ${id}: ${json?.message || "no content"}`);
    }
    if (v.hasReadAccess === false) {
      throw new Error("this account has no read access to the book");
    }
    return {
      idDocbook: v.idDocbook || id,
      idDocbookSection: v.idDocbookSection,
      idSectionUnit: v.idSectionUnit,
      title: v.title,
      sectionTitle: v.sectionTitle,
      beginPage: v.beginPage,
      endPage: v.endPage,
      nextIdDocbook: v.nextIdDocbook || undefined,
      prevIdDocbook: v.prevIdDocbook || undefined,
      content: v.content,
      // kept separately, not part of Unit's type but handy for setup
      ...(v.bookReleaseId ? { bookReleaseId: v.bookReleaseId } : {}),
      ...(v.totalNumPages ? { totalNumPages: v.totalNumPages } : {}),
    } as Unit;
  };

  // --- First run: book info and table of contents ---------------------------
  if (!state) {
    console.log(`📚 Reading book info for ${doi}...`);
    if (!startId) throw new Error("The book link must include a section id (open the book and copy the link)");
    const probe: any = await fetchUnit(startId);
    const bookReleaseId: string = probe.bookReleaseId;
    if (!bookReleaseId) throw new Error("Could not find the book release id");

    const tocJson = await retry("table of contents", (p) =>
      getJson(
        p,
        `${BASE_URL}/reader/tocoperation/gettocstructure/?doi=${encodeURIComponent(doi)}&bookReleaseId=${encodeURIComponent(bookReleaseId)}`
      )
    );
    const toc: TocNode[] = Array.isArray(tocJson?.values) ? tocJson.values : [];
    console.log(`✓ Table of contents: ${flattenToc(toc).length} entries`);

    const { title, author } = await fetchBookMeta(page, doi);
    console.log(`✓ Book: "${title}"${author ? ` by ${author}` : ""}`);

    state = {
      doi,
      bookReleaseId,
      title,
      author,
      totalPages: probe.totalNumPages,
      toc,
      order: [],
      complete: false,
      images: {},
      updatedAt: "",
    };
    saveState(bookDir, state);
  } else if (GENERIC_TITLE.test(state.title) || state.title === state.doi) {
    // Saved by an older version that took the reader's generic page title
    const meta = await fetchBookMeta(page, state.doi);
    if (meta.title !== state.doi) {
      console.log(`✓ Fixed saved title: "${state.title}" → "${meta.title}"`);
      state.title = meta.title;
      state.author = meta.author ?? state.author;
      saveState(bookDir, state);
    }
  }

  const alreadyComplete = state.complete;
  if (alreadyComplete) {
    console.log(`⏭️  "${state.title}" is already fully downloaded (use --force to download it again)`);
  } else if (state.order.length > 0) {
    console.log(`↻ Resuming "${state.title}" from section ${state.order.length + 1}`);
  }

  const seen = new Set(state.order);
  const store = (unit: Unit, insertAt?: number) => {
    const { content, ...meta } = unit;
    fs.writeFileSync(unitPath(bookDir, unit.idDocbook), JSON.stringify({ ...meta, content }), "utf8");
    if (insertAt === undefined) state!.order.push(unit.idDocbook);
    else state!.order.splice(insertAt, 0, unit.idDocbook);
    seen.add(unit.idDocbook);
    saveState(bookDir, state!);
  };

  // --- Walk the "next section" chain ----------------------------------------
  const walk = async (fromId: string | undefined, insertAt?: number): Promise<number> => {
    let id = fromId;
    let added = 0;
    const started = Date.now();
    while (id) {
      const unit = await fetchUnit(id);
      if (seen.has(unit.idDocbook)) break; // joined text we already have
      store(unit, insertAt === undefined ? undefined : insertAt + added);
      added++;
      await downloadImages(unit);
      const elapsed = (Date.now() - started) / 1000;
      const pages = unit.endPage ? `p. ${unit.endPage}/${state!.totalPages ?? "?"}` : "";
      console.log(
        `✓ [${state!.order.length}] ${pages} ${unit.title ?? ""}`.trim() +
          (added % 20 === 0 ? `  (${(added / elapsed).toFixed(1)} sections/s)` : "")
      );
      id = unit.nextIdDocbook;
      await sleep(150); // be gentle with the server
    }
    return added;
  };

  // --- Images: saved once, referenced by the EPUB and PDF --------------------
  const downloadImages = async (unit: Unit) => {
    const srcs = Array.from(unit.content.matchAll(/<img[^>]+src="([^"]+)"/gi)).map((m) =>
      decodeEntities(m[1])
    );
    for (const src of srcs) {
      if (state!.images[src] || src.startsWith("data:")) continue;
      const url = new URL(src, `${BASE_URL}/doi/${doi}/`).toString();
      try {
        const data = await retry(`image`, (p) =>
          p.evaluate(async (u: string) => {
            const r = await fetch(u, { credentials: "include" });
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            const type = r.headers.get("content-type") || "";
            const buf = new Uint8Array(await r.arrayBuffer());
            let bin = "";
            for (let i = 0; i < buf.length; i += 0x8000) {
              bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
            }
            return { type, b64: btoa(bin) };
          }, url)
        );
        const ext =
          data.type.includes("png") ? "png" :
          data.type.includes("gif") ? "gif" :
          data.type.includes("svg") ? "svg" :
          data.type.includes("webp") ? "webp" : "jpg";
        const name = `${crypto.createHash("sha1").update(src).digest("hex").slice(0, 16)}.${ext}`;
        fs.writeFileSync(path.join(bookDir, "images", name), Buffer.from(data.b64, "base64"));
        state!.images[src] = name;
        saveState(bookDir, state!);
      } catch (error) {
        console.warn(`   ⚠️  image not downloaded (${src.slice(0, 80)}): ${error}`);
      }
    }
  };

  // --- Boxed insets: fetched separately, kept outside the reading order ------
  const fetchBoxes = async () => {
    const done = new Set(state!.boxes ?? []);
    const todo: string[] = [];
    for (const uid of state!.order) {
      const u = loadUnit(bookDir, uid);
      if (u) for (const id of boxIdsIn(u.content)) if (!done.has(id) && !todo.includes(id)) todo.push(id);
    }
    if (todo.length === 0) return;
    console.log(`📦 Fetching ${todo.length} boxed insets (e.g. "Dubbi grammaticali")...`);
    for (const id of todo) {
      try {
        const box = await fetchUnit(id);
        box.idDocbook = id; // keep the id the placeholder refers to
        const { content, ...meta } = box;
        fs.writeFileSync(unitPath(bookDir, id), JSON.stringify({ ...meta, content }), "utf8");
        await downloadImages(box);
        state!.boxes = [...(state!.boxes ?? []), id];
        saveState(bookDir, state!);
        console.log(`✓ Box ${state!.boxes.length}/${done.size + todo.length}: ${id}`);
      } catch (error) {
        console.warn(`   ⚠️  box ${id} not downloaded: ${error instanceof Error ? error.message : error}`);
      }
      await sleep(150);
    }
  };

  if (alreadyComplete) {
    await fetchBoxes();
    return { bookDir, state };
  }

  const firstTocId = flattenToc(state.toc).find((n) => n.idDocbook)?.idDocbook || startId;
  if (state.order.length === 0) {
    await walk(firstTocId);
  } else {
    const last = loadUnit(bookDir, state.order[state.order.length - 1]);
    await walk(last?.nextIdDocbook);
  }

  // --- Fill gaps: TOC entries the chain never reached -------------------------
  const knownIds = () => {
    const ids = new Set<string>();
    for (const uid of state!.order) {
      const u = loadUnit(bookDir, uid);
      if (!u) continue;
      ids.add(u.idDocbook);
      if (u.idDocbookSection) ids.add(u.idDocbookSection);
      if (u.idSectionUnit) ids.add(u.idSectionUnit);
      for (const m of u.content.matchAll(/\sid="([^"]+)"/g)) ids.add(m[1]);
    }
    return ids;
  };
  let ids = knownIds();
  const flat = flattenToc(state.toc);
  for (let i = 0; i < flat.length; i++) {
    const entry = flat[i];
    const target = entry.idDocbook;
    if (!target || ids.has(target) || (entry.linkend && ids.has(entry.linkend))) continue;
    // Insert after the unit holding the previous TOC entry that we do have
    let insertAt = state.order.length;
    for (let j = i - 1; j >= 0; j--) {
      const prev = flat[j].idDocbook;
      if (!prev || !ids.has(prev)) continue;
      const idx = state.order.findIndex((uid) => {
        const u = loadUnit(bookDir, uid);
        return !!u && (u.idDocbook === prev || u.content.includes(`id="${prev}"`));
      });
      if (idx !== -1) insertAt = idx + 1;
      break;
    }
    const name = `${entry.label ?? ""} ${entry.title ?? ""}`.trim();
    console.log(`↪ Fetching "${name}", missing from the reading chain`);
    const added = await walk(target, insertAt);
    if (added > 0) ids = knownIds();
    else ids.add(target); // already covered under another id
  }

  await fetchBoxes();

  state.complete = true;
  saveState(bookDir, state);
  console.log(`✓ Downloaded ${state.order.length} sections of "${state.title}"`);
  return { bookDir, state };
}
