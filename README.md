# Pandora Campus Downloader

A comprehensive automated system for downloading and processing books from Pandora Campus. This tool handles the complete workflow from login to organized PDF generation, including concurrent downloads, failure detection, retry mechanisms, and intelligent chapter merging.

## Features

- **Automated Login**: Seamless authentication with Pandora Campus
- **Concurrent Downloads**: Efficient batch downloading with configurable concurrency
- **Smart Chapter Detection**: Automatically identifies and organizes content by chapters
- **Failure Recovery**: Built-in retry mechanism for failed downloads
- **PDF Processing**: Merges individual pages into organized chapter PDFs
- **Progress Tracking**: Detailed logging and status reporting
- **File Organization**: Clean directory structure with metadata preservation

## Setup

1. **Install dependencies:**

   ```bash
   npm install
   ```

2. **Configure your credentials:**
   - Copy `src/config.example.ts` to `src/config.ts`
   - Edit `src/config.ts` and replace the placeholder values with your actual Pandora Campus credentials:
   ```typescript
   export const loginConfig: LoginConfig = {
     email: "your-actual-email@example.com",
     password: "your-actual-password",
   };
   ```

## Complete Workflow

Follow these steps to download and process a complete book:

### Step 1: Download the Book

```bash
npm run dev -- "https://www.pandoracampus.it/doi/10.979.1255/970408/_12_2127"
```

Pass the link you get when you open the book in the reader (it must include the
section id at the end). Without a link, the first book in "I miei libri" is used.

This will:

- Log in with a hidden Chrome window
- Fetch the book's table of contents and each section's text through the same
  JSON requests the online reader uses, one small request per section,
  following the "next section" chain (no reader page is opened per section,
  and no section is fetched twice)
- Save everything in `downloads/<book>/` (`book.json`, `units/`, `images/`)
- Build an **EPUB** (with the real table of contents and images) and a single
  **PDF** of the whole book (with bookmarks and page numbers)

**Options** (add them after the link):

| Flag | Default | What it does |
| --- | --- | --- |
| `--format epub,pdf,latex\|both\|all` | both | Which files to build (`both` = epub+pdf, `all` adds LaTeX) |
| `--no-compile` | off | With `latex`: write the `.tex` only, don't run a TeX compiler |
| `--page-size A4\|A5\|B5\|15x21cm\|150x210mm` | A4 | PDF page size, e.g. the printed book's own size |
| `--pdf-layout print\|flow` | print | `print`: one PDF page per printed page, breaking where the printed book does, with the text size adjusted to fit and the printed page number (also as PDF page label). `flow`: continuous text |
| `--show` | off | Show the Chrome window |
| `--attempts N` | 4 | Attempts per request before giving up (pauses of 2s, 4s, 8s...); logs in again if the session expired |
| `--force` | off | Download the book again from scratch |
| `--legacy` | off | Old mode: open the reader for every table-of-contents entry and print each one to PDF (see below) |

**Resuming:** if a run stops, run the same command again: it continues from the
last saved section.

**LaTeX:** `--format latex` writes `downloads/<book>/latex/<title>.tex`. All styling
lives in the preamble, one macro or environment per publisher class
(`\pcenfasi` for italics, `pcnota` for side notes, `pcriquadro` for the
"Dubbi grammaticali" boxes, `pctabella` for tables, `\pctitoletto`, ...), so
it can be restyled in one place. Each printed page is a `pcpagina`
environment with the printed number (set `\pcstampafalse` in the preamble
for flowing text); `--page-size` sets the paper. If `latexmk`, `lualatex`,
`xelatex` or `pdflatex` is installed the PDF is compiled too (LuaLaTeX is
preferred: it borrows missing phonetic symbols from other installed fonts).

**Rebuilding the EPUB/PDF** (no login needed, uses the saved files):

```bash
npm run export -- downloads/10_979_1255_970408 --format epub
```

**Output Structure:**

```
downloads/
└── 10_979_1255_970408/
    ├── book.json             # Title, table of contents, reading order, progress
    ├── units/                # One JSON per section, with its HTML
    ├── images/
    ├── Grammatica italiana.epub
    └── Grammatica italiana.pdf
```

### Legacy mode

`--legacy` keeps the previous behaviour (one PDF per table-of-contents entry,
then merged per chapter). It accepts `--concurrency N` (default 2) and is what
Steps 2 to 4 below refer to.

### Step 2 (legacy mode): Check Download Status

```bash
npm run check downloads/10_978_8815_415073
```

This will:

- Verify all expected pages were downloaded successfully
- Check file sizes to detect corrupted downloads
- Generate a detailed status report (`output.json`)
- List any failed or missing pages

**Example Output:**

```
✓ Download status check complete:
  - Success: 45/50 pages
  - Failed: 5/50 pages
  - Report saved: downloads/10_978_8815_415073/output.json

Failed pages:
  - Page 12: chapter2_section3 - "Advanced Topics"
  - Page 28: chapter4_intro - "Implementation Details"
```

### Step 3 (legacy mode): Retry Failed Downloads (Repeat as Needed)

```bash
npm run retry downloads/10_978_8815_415073
```

Or using the book DOI:

```bash
npm run retry doi/10.978.8815/415073
```

Or with both directory and DOI (recommended):

```bash
npx ts-node .\src\retry.ts .\downloads\10_978_8815_366603\ doi/10.978.8815/366603/
```

This will:

- Identify failed downloads from the previous check
- Re-authenticate with Pandora Campus
- Download only the missing/failed pages
- Preserve existing successful downloads

**Repeat this step until all pages are successfully downloaded.**

### Step 4 (legacy mode): Merge into Organized Chapters

```bash
npm run merge downloads/10_978_8815_415073
```

This will:

- Analyze the table of contents to identify chapter boundaries
- Merge individual page PDFs into complete chapter documents
- Create organized output in the `processed/` subdirectory
- Generate descriptive filenames based on chapter titles

**Final Output Structure:**

```
downloads/10_978_8815_415073/
├── processed/                           # Organized chapter PDFs
│   ├── premessa.pdf                    # Introduction/Preface
│   ├── chapter_01_introduction.pdf     # Chapter 1
│   ├── chapter_02_methodology.pdf      # Chapter 2
│   └── chapter_XX_conclusion.pdf       # Final chapter
├── metadata.json                       # Original metadata
├── output.json                         # Download status report
└── page_XXX_*.pdf                     # Individual pages (kept for reference)
```

## Available Scripts

- `npm run dev` - Start the main download process
- `npm run export <directory>` - Rebuild the EPUB/PDF from a downloaded book
- `npm run check <directory>` - Verify download completeness
- `npm run retry <directory-or-doi>` - Retry failed downloads
- `npm run merge <directory>` - Merge pages into chapters
- `npm run cleanup <directory>` - Clean up temporary files
- `npm run build` - Build the TypeScript project
- `npm run start` - Run the built JavaScript

## Advanced Usage

### Retry with Specific DOI Format

```bash
npm run retry doi/10.978.8815/415073
npm run retry downloads/10_978_8815_415073 doi/10.978.8815/415073
npx ts-node .\src\retry.ts .\downloads\10_978_8815_366603\ doi/10.978.8815/366603/
```

### Check Multiple Books

```bash
npm run check downloads/book1
npm run check downloads/book2
```

### Batch Processing

```bash
# Download
npm run dev

# Check and retry until complete
npm run check downloads/10_978_8815_415073
npm run retry downloads/10_978_8815_415073
npm run check downloads/10_978_8815_415073  # Verify again

# Final processing
npm run merge downloads/10_978_8815_415073
```

## File Structure Explained

### Metadata Files

- **`metadata.json`**: Contains book information, total pages, and table of contents
- **`output.json`**: Generated by check command, contains download status for each page

### PDF Files

- **Individual Pages**: `page_XXX_docbookid.pdf` - Original downloaded pages
- **Merged Chapters**: Located in `processed/` directory with descriptive names

### Directory Naming

- Book directories use DOI format with dots/slashes replaced by underscores
- Example: `doi/10.978.8815/415073` becomes `10_978_8815_415073`

## Troubleshooting

### Common Issues

**Login Failures:**

- Verify credentials in `src/config.ts`
- Check if Pandora Campus website structure has changed
- Ensure stable internet connection

**Download Failures:**

- Run `npm run check` to identify specific failed pages
- Use `npm run retry` to re-download failed pages
- Check available disk space

**PDF Processing Issues:**

- Ensure all individual PDFs downloaded successfully before merging
- Check that `pdf-lib` dependency is properly installed
- Verify file permissions in the downloads directory

**Browser Issues:**

- The browser is hidden by default; pass `--show` to watch it while debugging
- If the PC is slow or sections time out, lower `--concurrency` to 1
- Update Puppeteer if compatibility issues occur

### Error Recovery

1. **Partial Downloads**: Use the retry mechanism to complete missing pages
2. **Corrupted Files**: Delete corrupted PDFs and retry specific pages
3. **Network Issues**: The tool includes automatic retries and timeout handling
4. **Chapter Detection**: Manually verify chapter boundaries in `metadata.json` if merging seems incorrect

## Security Notes

- The `src/config.ts` file is excluded from git to protect your credentials
- Never commit your actual login credentials to version control
- Use the provided `config.example.ts` as a template
- Credentials are only used for authentication and are not stored or transmitted elsewhere

## Requirements

- **Node.js** (v16 or higher recommended)
- **npm** or **yarn**
- **Valid Pandora Campus account** with book access
- **Sufficient disk space** for PDF storage (books can be 50-200MB each)
- **Stable internet connection** for downloading

## Technical Details

- **Concurrent Downloads**: Uses batched concurrent processing (10 pages per batch by default)
- **Error Handling**: Comprehensive error catching and reporting at each step
- **PDF Quality**: Preserves original formatting and styling from Pandora Campus
- **Memory Management**: Efficient handling of large books with hundreds of pages
