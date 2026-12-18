/**
 * PDF text extraction for the Knowledge Base — server-only, in-process,
 * self-hosted (pdfjs-dist). The PDF bytes are only READ: the original file
 * is stored byte-for-byte elsewhere and is never rewritten.
 *
 * Text embedded exclusively inside images (screenshots) is NOT extracted —
 * there is no OCR. A PDF whose pages yield no text is recorded as EMPTY,
 * never as a success.
 */
import "server-only";

export type PdfExtractionStatus = "SUCCEEDED" | "EMPTY" | "FAILED";

export type PdfExtraction = {
  status: PdfExtractionStatus;
  pageCount: number;
  pages: Array<{ pageNumber: number; text: string }>;
  error: string | null;
  /** Characters of extracted text over all pages. */
  textLength: number;
};

/** Hard bound on pages processed per document — protects the server from pathological files. */
export const MAX_PDF_PAGES = 2000;

const PDF_MAGIC = Buffer.from("%PDF-");

/** A PDF starts with "%PDF-" within its first 1024 bytes (the spec allows leading junk). */
export function looksLikePdf(bytes: Buffer): boolean {
  const head = bytes.subarray(0, 1024);
  return head.indexOf(PDF_MAGIC) !== -1;
}

type PdfJs = typeof import("pdfjs-dist/legacy/build/pdf.mjs");
let pdfjsPromise: Promise<PdfJs> | null = null;
function loadPdfJs(): Promise<PdfJs> {
  if (!pdfjsPromise) pdfjsPromise = import("pdfjs-dist/legacy/build/pdf.mjs");
  return pdfjsPromise;
}

function cleanPageText(raw: string): string {
  return raw
    .normalize("NFC")
    // Control characters (other than newline/tab) never belong in indexed text.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim();
}

export async function extractPdfText(bytes: Buffer): Promise<PdfExtraction> {
  if (!looksLikePdf(bytes)) {
    return { status: "FAILED", pageCount: 0, pages: [], error: "Not a PDF file (missing %PDF- header).", textLength: 0 };
  }
  let doc: Awaited<ReturnType<PdfJs["getDocument"]>["promise"]> | null = null;
  try {
    const pdfjs = await loadPdfJs();
    // Copy: pdf.js transfers/detaches the buffer it is given.
    const data = new Uint8Array(bytes.byteLength);
    data.set(bytes);
    doc = await pdfjs.getDocument({
      data,
      isEvalSupported: false,
      disableFontFace: true,
      useSystemFonts: false,
      stopAtErrors: false,
      verbosity: 0,
    }).promise;
    const pageCount = doc.numPages;
    const pages: Array<{ pageNumber: number; text: string }> = [];
    let textLength = 0;
    const limit = Math.min(pageCount, MAX_PDF_PAGES);
    for (let n = 1; n <= limit; n++) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      let out = "";
      for (const item of content.items as Array<{ str?: string; hasEOL?: boolean }>) {
        if (typeof item.str !== "string") continue;
        out += item.str;
        out += item.hasEOL ? "\n" : "";
      }
      const text = cleanPageText(out);
      textLength += text.length;
      pages.push({ pageNumber: n, text });
      page.cleanup();
    }
    if (pageCount > MAX_PDF_PAGES) {
      return { status: "FAILED", pageCount, pages: [], error: `PDF has ${pageCount} pages (limit ${MAX_PDF_PAGES}).`, textLength: 0 };
    }
    // "Empty or corrupted" is never success: no letters/digits at all → EMPTY.
    const meaningful = pages.some((p) => /[\p{L}\p{N}]{2,}/u.test(p.text));
    if (!meaningful) return { status: "EMPTY", pageCount, pages, error: "No extractable text (the PDF may contain only images).", textLength };
    return { status: "SUCCEEDED", pageCount, pages, error: null, textLength };
  } catch (err) {
    return { status: "FAILED", pageCount: 0, pages: [], error: `PDF could not be parsed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 500), textLength: 0 };
  } finally {
    if (doc) await doc.destroy().catch(() => undefined);
  }
}
