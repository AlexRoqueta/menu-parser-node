/**
 * Per-page PDF routing: pages with usable text go to the text model, all others
 * are rendered and read by the vision model. Every page that could not be read
 * is reported in `warnings`.
 */
import { mapSettled } from './concurrency.js';
import { maxPdfPages, pdfPageCount, renderPdfPagesToPng, RenderUnavailableError } from './pdfRender.js';
import { readPdfText } from './wineLlmParser.js';

/** Below this many non-space characters a page is treated as scanned/graphic. */
export const MIN_TEXT_CHARS = 150;
const PAGE_CONCURRENCY = 3;

/** A client error whose message is safe to return as-is. */
export class BadUploadError extends Error {
  readonly status = 400;
}

export type PdfAdapter<E> = {
  text(pages: string[], onFailure: (pageNumbers: number[], error: unknown) => void): Promise<E>;
  vision(png: Buffer, page: number, warnings: string[]): Promise<E>;
  merge(parts: E[]): E;
};

export type PdfInfo = { pages: string[]; pagesTotal: number; limit: number; warnings: string[] };

export async function readPdf(buffer: Buffer): Promise<PdfInfo> {
  const limit = maxPdfPages();
  let pages: string[] = [];
  let pagesTotal = 0;
  try {
    ({ pages, pagesTotal } = await readPdfText(buffer, limit));
  } catch {
    pagesTotal = (await pdfPageCount(buffer)) ?? 0;
  }
  if (pagesTotal < 1) {
    throw new BadUploadError('Could not read this PDF. It may be damaged or password-protected.');
  }
  const warnings =
    pagesTotal > limit
      ? [`This PDF has ${pagesTotal} pages; only the first ${limit} were processed.`]
      : [];
  return { pages: pages.slice(0, limit), pagesTotal, limit, warnings };
}

export const hasEnoughText = (text: string | undefined) =>
  (text ?? '').replace(/\s+/g, '').length >= MIN_TEXT_CHARS;

export function formatPages(numbers: number[]): string {
  const sorted = [...new Set(numbers)].sort((a, b) => a - b);
  return `${sorted.length > 1 ? 'Pages' : 'Page'} ${sorted.join(', ')}`;
}

export async function processPdf<E>(
  buffer: Buffer,
  info: PdfInfo,
  adapter: PdfAdapter<E>,
  options: { forceVision?: boolean } = {}
) {
  const count = Math.min(info.pagesTotal, info.limit);
  const all = Array.from({ length: count }, (_, i) => i + 1);
  const forceVision = options.forceVision || process.env.PDF_VISION_MODE === 'always';
  let visionPages = all.filter((n) => forceVision || !hasEnoughText(info.pages[n - 1]));
  const textPages = new Set(all.filter((n) => !visionPages.includes(n)));
  const warnings = [...info.warnings];
  const failed = new Set<number>();
  const parts: E[] = [];
  let firstError: unknown;
  let succeededVision = 0;

  const rendered = await mapSettled(visionPages, PAGE_CONCURRENCY, async (page) => {
    // Render one page at a time to keep memory bounded.
    const [png] = await renderPdfPagesToPng(buffer, { firstPage: page, lastPage: page });
    if (!png) throw new Error(`no image rendered for page ${page}`);
    return adapter.vision(png, page, warnings);
  });
  rendered.forEach((r, i) => {
    const page = visionPages[i];
    if (r.ok) {
      parts.push(r.value);
      succeededVision += 1;
      return;
    }
    // Without a renderer, fall back to whatever text the page has.
    if (r.error instanceof RenderUnavailableError && info.pages[page - 1]?.trim()) {
      textPages.add(page);
      return;
    }
    firstError ??= r.error;
    failed.add(page);
    console.error(`[pdf] vision page ${page} failed:`, r.error instanceof Error ? r.error.message : r.error);
  });

  if (textPages.size > 0) {
    const sparse = info.pages.map((t, i) => (textPages.has(i + 1) ? t : ''));
    if (sparse.some((t) => t.trim())) {
      try {
        parts.push(
          await adapter.text(sparse, (numbers, error) => {
            firstError ??= error;
            numbers.forEach((n) => failed.add(n));
          })
        );
      } catch (error) {
        firstError ??= error;
        textPages.forEach((n) => failed.add(n));
      }
    }
  }

  if (parts.length === 0) {
    throw firstError ?? new Error('No pages could be processed.');
  }
  if (failed.size > 0) {
    warnings.push(`${formatPages([...failed])} could not be read, so results may be incomplete.`);
  }
  return {
    extraction: adapter.merge(parts),
    warnings,
    pagesTotal: info.pagesTotal,
    pagesProcessed: count - failed.size,
    visionPageCount: succeededVision
  };
}
