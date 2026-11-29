import type { Browser, Page } from "puppeteer";
import { loginConfig } from "./config";
import * as fs from "fs";
import * as path from "path";
import { checkDownloadStatus, getFailedItems } from "./check-downloads";
import { mergeChapterPDFs } from "./merge-chapters";
import { downloadBook, parseBookUrl } from "./book-api";
import { exportBook, formatsFromArgs } from "./export-book";
import { pdfOptionsFromArgs } from "./print-layout";
import {
  TocItem,
  downloadSections,
  launchBrowser,
  positionalArgs,
  preparePage,
} from "./downloader";

async function loginToPandoraCampus(): Promise<{ browser: Browser; page: Page }> {
  console.log("Starting Pandora Campus login automation...");

  // One browser for the whole run, hidden unless --show is passed
  const browser = await launchBrowser();

  try {
    // Reuse the tab Chrome opens at startup instead of adding another one
    const page = (await browser.pages())[0] ?? (await browser.newPage());
    await preparePage(page);
    await performLogin(page);
    return { browser, page };
  } catch (error) {
    console.error("Error during login process:", error);
    await browser.close();
    throw error;
  }
}

/** Fill in the login form on the given tab. */
async function performLogin(page: Page): Promise<void> {
  {
    // Navigate to Pandora Campus
    console.log("Navigating to https://www.pandoracampus.it/");
    await page.goto("https://www.pandoracampus.it/", {
      waitUntil: "domcontentloaded",
    });

    // Wait additional 2 seconds for content to fully load
    await new Promise((resolve) => setTimeout(resolve, 2000));

    // Click the Login button
    console.log("Clicking Login button...");
    // Look for login link or button
    const loginButton = await page.waitForFunction(
      () => {
        const elements = Array.from(document.querySelectorAll("a, button"));
        return elements.find(
          (el) =>
            el.textContent?.toLowerCase().includes("login") ||
            el.getAttribute("href")?.includes("login")
        );
      },
      { timeout: 10000 }
    );

    await page.evaluate(() => {
      const elements = Array.from(document.querySelectorAll("a, button"));
      const loginEl = elements.find(
        (el) =>
          el.textContent?.toLowerCase().includes("login") ||
          el.getAttribute("href")?.includes("login")
      );
      if (loginEl) (loginEl as HTMLElement).click();
    });

    // Wait for login form to appear
    await page.waitForSelector("#mainLogindialogjsonform-username", {
      timeout: 10000,
    });

    // Fill in email
    console.log("Filling in email...");
    const emailSelector = "#mainLogindialogjsonform-username";
    await page.waitForSelector(emailSelector);
    await page.click(emailSelector);
    await page.type(emailSelector, loginConfig.email);

    // Fill in password
    console.log("Filling in password...");
    const passwordSelector = "#mainLogindialogjsonform-password";
    await page.waitForSelector(passwordSelector);
    await page.click(passwordSelector);
    await page.type(passwordSelector, loginConfig.password);

    // Submit login form
    console.log("Submitting login form...");
    // Use the specific submit button ID
    await page.waitForSelector("#mainLogindialogjsonform-dorestlogin");
    await page.click("#mainLogindialogjsonform-dorestlogin");

    // Wait for the redirect into the logged-in area. Checking the URL (instead
    // of waitForNavigation after the click) avoids missing a fast redirect.
    console.log("Waiting for login to complete...");
    await page
      .waitForFunction(() => location.pathname.startsWith("/pandora/"), {
        timeout: 30000,
        polling: 250,
      })
      .catch(() => {
        throw new Error(
          `Login did not complete (still on ${page.url()}). Check the credentials in src/config.ts.`
        );
      });

    console.log("Login completed successfully!");
  }
}

async function navigateToMyBooksAndRead(
  page: Page,
  specificDocbookIds?: string[],
  bookUrl?: string
) {
  try {
    if (bookUrl) {
      // Open the book directly, skipping the My Books page
      console.log("Opening book link:", bookUrl);
      await page.goto(bookUrl, { waitUntil: "domcontentloaded" });
    } else {
      console.log("Navigating to My Books page...");

      // Navigate to the mybooks page
      await page.goto("https://www.pandoracampus.it/pandora/mybooks", {
        waitUntil: "domcontentloaded",
      });

      // Wait additional 2 seconds for content to fully load
      await new Promise((resolve) => setTimeout(resolve, 2000));

      console.log('Looking for first "Leggi" button...');

      // Wait for the first "Leggi" button, without crashing if there is none
      const readButton = await page
        .waitForSelector("a.btn.read", { timeout: 15000 })
        .catch(() => null);
      if (!readButton) {
        throw new Error(
          'No books found in My Books (no "Leggi" button). ' +
            "Pass a book link instead: npm run dev -- <book-url>"
        );
      }

      console.log('Found "Leggi" button, clicking...');
      // "Leggi" may open the reader in a new tab: follow it instead of
      // leaving an extra window open
      const newTarget = page
        .browser()
        .waitForTarget((t) => t.opener() === page.target(), { timeout: 5000 })
        .catch(() => null);
      await readButton.click();
      const target = await newTarget;
      if (target) {
        const readerPage = await target.page();
        if (readerPage) {
          const readerUrl = readerPage.url();
          await readerPage.close();
          await page.goto(readerUrl, { waitUntil: "domcontentloaded" });
        }
      }
    }

    console.log("Waiting for reader page to load...");

    // Wait for the reader-main-loader to have class "hide"
    await page.waitForFunction(
      () => {
        const loader = document.querySelector("#reader-main-loader");
        return loader && loader.classList.contains("hide");
      },
      { timeout: 30000 }
    );

    console.log("Reader loaded, waiting for the table of contents...");
    await page
      .waitForSelector("[data-docbookid]", { timeout: 15000 })
      .catch(() => null);

    console.log("Extracting docbook IDs...");

    let bookData;

    if (specificDocbookIds && specificDocbookIds.length > 0) {
      // Use provided docbook IDs (for retry functionality)
      console.log(
        `Using provided docbook IDs: ${specificDocbookIds.length} items`
      );

      const tocItems = specificDocbookIds.map((docbookId, index) => ({
        docbookId: docbookId,
        title: `Retry Page ${index + 1}`, // Simple title for retry
        pageNum: index + 1,
      }));

      bookData = {
        docbookIds: specificDocbookIds,
        tocItems: tocItems,
      };
    } else {
      // Extract docbook IDs and table of contents metadata from page
      bookData = await page.evaluate(() => {
        const elements = Array.from(
          document.querySelectorAll("[data-docbookid]")
        );

        const tocItems = elements.map((element, index) => {
          const docbookId = element.getAttribute("data-docbookid") || "";
          const labelElement = element.querySelector(".Label");
          const titleElement = element.querySelector(".Title");

          let title = "";
          if (labelElement && titleElement) {
            // Both label and title present
            title = `${labelElement.textContent?.trim()} ${titleElement.textContent?.trim()}`;
          } else if (titleElement) {
            // Only title present
            title = titleElement.textContent?.trim() || "";
          } else {
            // Fallback to element text content
            title = element.textContent?.trim() || `Chapter ${index + 1}`;
          }

          return {
            docbookId: docbookId,
            title: title,
            pageNum: index + 1,
          };
        });

        return {
          docbookIds: elements.map((el) => el.getAttribute("data-docbookid") || ""),
          tocItems: tocItems.filter((t) => t.docbookId),
        };
      });
    }

    console.log("Total docbook elements:", bookData.docbookIds.length);
    console.log(
      "Table of contents extracted:",
      bookData.tocItems.length,
      "items"
    );

    // Download all pages as PDF
    if (bookData.docbookIds.length > 0) {
      await downloadPagesAsPDF(page, bookData.tocItems);
    } else {
      console.warn(
        "⚠️ No chapters found in the reader. Check that the book link is correct."
      );
    }

  } catch (error) {
    console.error("Error during books navigation and reading:", error);
    throw error;
  }
}

export async function downloadPagesAsPDF(
  page: Page,
  tocItems: TocItem[],
  bookNumber?: string
): Promise<void> {
  // Use provided book number or extract it from the reader URL,
  // e.g. /doi/10.978.8815/415073/_11_9 -> 10.978.8815/415073
  let finalBookNumber: string;
  if (bookNumber) {
    finalBookNumber = bookNumber;
  } else {
    const urlMatch = page.url().match(/\/doi\/([\d.]+\/[\d]+)/);
    if (!urlMatch) {
      throw new Error(`Could not extract book number from URL: ${page.url()}`);
    }
    finalBookNumber = urlMatch[1];
  }
  console.log("Book number:", finalBookNumber);

  const bookFolderName = finalBookNumber.replace(/[^a-zA-Z0-9]/g, "_");
  const bookDir = path.join(process.cwd(), "downloads", bookFolderName);
  fs.mkdirSync(bookDir, { recursive: true });

  const metadataPath = path.join(bookDir, "metadata.json");
  const metadata = {
    bookNumber: finalBookNumber,
    extractedAt: new Date().toISOString(),
    totalPages: tocItems.length,
    tableOfContents: tocItems,
  };
  fs.writeFileSync(metadataPath, JSON.stringify(metadata, null, 2), "utf8");
  console.log("✓ Generated metadata file: metadata.json");

  await downloadAndFinish(page, tocItems, bookDir, finalBookNumber);
}

/** Download, write the status report and merge the chapters. */
async function downloadAndFinish(
  page: Page,
  tocItems: TocItem[],
  bookDir: string,
  bookNumber: string
): Promise<void> {
  const started = Date.now();
  const result = await downloadSections(
    page.browser(),
    page,
    tocItems,
    bookDir,
    bookNumber
  );
  const minutes = ((Date.now() - started) / 60000).toFixed(1);

  console.log(
    `\nDone in ${minutes} min: ${result.downloaded.length} downloaded, ` +
      `${result.skipped.length} already present, ${result.failed.length} failed.`
  );

  // Writes output.json, used by "npm run retry"
  try {
    checkDownloadStatus(bookDir);
  } catch (error) {
    console.warn("Could not write the status report:", error);
  }

  if (result.failed.length > 0) {
    console.log(
      `\n⚠️ Some sections failed. Run the same command again to fetch only the missing ones, ` +
        `or: npm run retry ${path.relative(process.cwd(), bookDir)}`
    );
  }

  console.log("Starting automatic chapter merging...");
  try {
    await mergeChapterPDFs(bookDir);
    console.log("✓ Chapter merging completed automatically!");
  } catch (error) {
    console.error("✗ Error during automatic chapter merging:", error);
    console.log("You can run chapter merging manually later with: npm run merge " + bookDir);
  }
}

// Helper function to retry failed downloads using the main workflow
export async function retryFailedDownloads(
  bookDir: string,
  bookId?: string
): Promise<void> {
  // Get failed docbook IDs from the check-downloads function
  console.log("🔄 Getting failed docbook IDs...");
  const failedItems = getFailedItems(bookDir);

  if (failedItems.length === 0) {
    console.log("🎉 No failed downloads found! All pages are complete.");
    return;
  }

  const failedDocbookIds = failedItems.map((item) => item.docbookId);
  console.log(
    `Found ${failedDocbookIds.length} failed docbook IDs:`,
    failedDocbookIds
  );

  // Use the main workflow but with specific docbook IDs
  let browser: Browser | null = null;

  try {
    // Login first
    const { browser: loginBrowser, page } = await loginToPandoraCampus();
    browser = loginBrowser;

    // Skip navigation to books page and directly download the failed ones
    // We already have the docbook IDs, so we can directly call the download function
    console.log("Starting download of failed pages...");

    // Read the correct page numbers and titles from output.json or metadata.json
    let tocItems: TocItem[] = [];

    try {
      // Try to read from output.json first (has more complete info)
      const outputPath = path.join(bookDir, "output.json");
      if (fs.existsSync(outputPath)) {
        const outputData = JSON.parse(fs.readFileSync(outputPath, "utf8"));
        const downloadStatuses = outputData.downloadStatuses || [];

        tocItems = failedDocbookIds.map((docbookId) => {
          const item = downloadStatuses.find(
            (status: any) => status.docbookId === docbookId
          );
          return {
            docbookId: docbookId,
            title: item?.title || `Unknown Title (${docbookId})`,
            pageNum: item?.pageNum || 0,
          };
        });

        console.log("📖 Using page info from output.json");
      } else {
        // Fallback to metadata.json
        const metadataPath = path.join(bookDir, "metadata.json");
        if (fs.existsSync(metadataPath)) {
          const metadataData = JSON.parse(
            fs.readFileSync(metadataPath, "utf8")
          );
          const tableOfContents = metadataData.tableOfContents || [];

          tocItems = failedDocbookIds.map((docbookId) => {
            const item = tableOfContents.find(
              (toc: any) => toc.docbookId === docbookId
            );
            return {
              docbookId: docbookId,
              title: item?.title || `Unknown Title (${docbookId})`,
              pageNum: item?.pageNum || 0,
            };
          });

          console.log("📖 Using page info from metadata.json");
        } else {
          // Last resort: create fake data
          tocItems = failedDocbookIds.map((docbookId, index) => ({
            docbookId: docbookId,
            title: `Retry Page ${index + 1}`,
            pageNum: index + 1,
          }));

          console.log(
            "⚠️ No metadata files found, using fallback page numbers"
          );
        }
      }
    } catch (error) {
      console.error("❌ Error reading metadata files:", error);
      // Fallback to fake data
      tocItems = failedDocbookIds.map((docbookId, index) => ({
        docbookId: docbookId,
        title: `Retry Page ${index + 1}`,
        pageNum: index + 1,
      }));
    }

    // Use provided book ID or extract from directory path
    let bookNumber: string;
    if (bookId) {
      bookNumber = bookId;
      console.log("Using provided book ID:", bookNumber);
    } else {
      const bookDirName = bookDir.split(/[/\\]/).pop() || "";
      bookNumber = bookDirName.replace(/_/g, ".");
      console.log("Using inferred book ID from directory:", bookNumber);
    }

    // Download only the failed sections into the existing book directory
    await downloadAndFinish(page, tocItems, bookDir, bookNumber);
  } catch (error) {
    console.error("Failed to execute retry automation:", error);
    process.exit(1);
  } finally {
    if (browser) {
      await browser.close();
      console.log("Browser closed.");
    }
  }
}

// Main function
/** Find the reader link of the first book in "I miei libri". */
async function firstBookLink(page: Page): Promise<string> {
  console.log("Looking for the first book in My Books...");
  await page.goto("https://www.pandoracampus.it/pandora/mybooks", { waitUntil: "domcontentloaded" });
  const href = await page
    .waitForSelector("a.btn.read", { timeout: 15000 })
    .then((el) => el?.evaluate((a) => (a as HTMLAnchorElement).href))
    .catch(() => null);
  if (!href) {
    throw new Error('No books found in My Books (no "Leggi" button). Pass a book link instead: npm run dev -- <book-url>');
  }
  return href;
}

async function main(): Promise<void> {
  let browser: Browser | null = null;

  // Optional book link, e.g. https://www.pandoracampus.it/doi/10.978.8815/415073/_11_9
  // Flags: --format epub|pdf|both, --show, --force, --attempts N,
  //        --legacy (old reader-scraping mode, with --concurrency N)
  const bookUrl = positionalArgs()[0];
  if (bookUrl && !/^https?:\/\/[^/]*pandoracampus\.it\/doi\//.test(bookUrl)) {
    console.error(
      `Invalid book link: ${bookUrl}\n` +
        "Expected something like https://www.pandoracampus.it/doi/10.978.8815/415073/..."
    );
    process.exit(1);
  }
  const legacy = process.argv.includes("--legacy");
  const formats = formatsFromArgs();
  if (formats.includes("pdf")) pdfOptionsFromArgs(); // check --page-size before logging in

  try {
    // Login first
    const { browser: loginBrowser, page } = await loginToPandoraCampus();
    browser = loginBrowser;

    if (legacy) {
      // Old mode: open the reader for every table-of-contents entry
      await navigateToMyBooksAndRead(page, undefined, bookUrl);
      return;
    }

    const link = bookUrl || (await firstBookLink(page));
    const parsed = parseBookUrl(link);
    if (!parsed) throw new Error(`Could not read the book id from ${link}`);

    const started = Date.now();
    const { bookDir } = await downloadBook(page, parsed.doi, parsed.id, async () => {
      await performLogin(page);
      return page;
    });
    console.log(`Download finished in ${((Date.now() - started) / 60000).toFixed(1)} min`);

    await exportBook(loginBrowser, bookDir, formats);
  } catch (error) {
    console.error("Failed to execute automation:", error);
    process.exitCode = 1;
  } finally {
    if (browser) {
      await browser.close();
      console.log("Browser closed.");
    }
  }
}

// Run the main function only if this file is executed directly (not imported)
if (require.main === module) {
  main();
}
