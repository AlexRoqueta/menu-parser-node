import express, { type ErrorRequestHandler } from 'express';
import multer from 'multer';
import {
  filterMealDishes,
  filterParsedMenuToDishes,
  parseMenuText,
  toTableSommDishes as toDeterministicDishes
} from './menuParser.js';
import { parseWineText, toWineEntries, filterFoodNoise } from './wineParser.js';
import {
  extractWinesWithLlm,
  extractWinesFromImageUpload,
  mergeExtractions,
  toTableSommWines,
  WINE_LLM_PARSER_VERSION,
  WINE_LLM_PARSER_VERSION_VISION,
  type WineLlmExtraction
} from './wineLlmParser.js';
import {
  extractMenuWithLlm,
  extractMenuFromImageUpload,
  mergeMenuExtractions,
  toTableSommDishes as toLlmDishes,
  MENU_LLM_PARSER_VERSION,
  MENU_LLM_PARSER_VERSION_VISION,
  type MenuLlmExtraction
} from './menuLlmParser.js';
import { LlmError, resolveModel, resolveReasoningEffort, type LlmCallOptions } from './llmClient.js';
import {
  BadUploadError,
  formatPages,
  hasEnoughText,
  processPdf,
  readPdf,
  type PdfAdapter,
  type PdfInfo
} from './documentPipeline.js';
import { applyCors, parseLimiters, sniffUpload } from './security.js';

const DETERMINISTIC_VERSION = '1.0.0';
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
const ACCEPTED = ['application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/gif'];

type Extraction = MenuLlmExtraction | WineLlmExtraction;

/** What differs between the meal and wine endpoints. */
type Kind<E extends Extraction> = {
  modelEnvVar: string;
  textVersion: string;
  visionVersion: string;
  pdfAdapter(file: string, llm: LlmCallOptions): PdfAdapter<E>;
  image(file: string, buffer: Buffer, warnings: string[], llm: LlmCallOptions): Promise<E & { tileCount: number }>;
  shape(extraction: E): Record<string, unknown>;
  deterministic(text: string, file: string): Record<string, unknown>;
};

const tileWarning = (warnings: string[], page?: number) => (tile: number, total: number) => {
  warnings.push(
    `Section ${tile} of ${total} ${page ? `on page ${page}` : 'of the image'} could not be read, so results may be incomplete.`
  );
};

const byFirstPage = (a: { source_pages?: number[] }, b: { source_pages?: number[] }) =>
  (a.source_pages?.[0] ?? 0) - (b.source_pages?.[0] ?? 0);

const menuKind: Kind<MenuLlmExtraction> = {
  modelEnvVar: 'MENU_PARSER_MODEL',
  textVersion: MENU_LLM_PARSER_VERSION,
  visionVersion: MENU_LLM_PARSER_VERSION_VISION,
  pdfAdapter: (sourceFile, llm) => ({
    text: (pages, onFailure) => extractMenuWithLlm({ ...llm, sourceFile, pages, onFailure }),
    vision: async (imageBuffer, page, warnings) => {
      const e = await extractMenuFromImageUpload({
        ...llm,
        sourceFile,
        imageBuffer,
        onFailure: tileWarning(warnings, page)
      });
      e.meals.forEach((m) => (m.source_pages = [page]));
      return e;
    },
    merge: (parts) => {
      const merged = mergeMenuExtractions(parts, { sourceFile });
      merged.meals.sort(byFirstPage);
      return merged;
    }
  }),
  image: (sourceFile, imageBuffer, warnings, llm) =>
    extractMenuFromImageUpload({ ...llm, sourceFile, imageBuffer, onFailure: tileWarning(warnings) }),
  shape: (extraction) => {
    const dishes = toLlmDishes(extraction);
    return { extraction, rawDishes: extraction.dishes, dishes, count: dishes.length };
  },
  deterministic: (text, file) => {
    const parsed = parseMenuText(text, file);
    const dishes = filterMealDishes(toDeterministicDishes(parsed));
    return { parsed: filterParsedMenuToDishes(parsed, dishes), dishes, count: dishes.length };
  }
};

const wineKind: Kind<WineLlmExtraction> = {
  modelEnvVar: 'WINE_PARSER_MODEL',
  textVersion: WINE_LLM_PARSER_VERSION,
  visionVersion: WINE_LLM_PARSER_VERSION_VISION,
  pdfAdapter: (sourceFile, llm) => ({
    text: (pages, onFailure) => extractWinesWithLlm({ ...llm, sourceFile, pages, onFailure }),
    vision: async (imageBuffer, page, warnings) => {
      const e = await extractWinesFromImageUpload({
        ...llm,
        sourceFile,
        imageBuffer,
        onFailure: tileWarning(warnings, page)
      });
      e.wines.forEach((w) => {
        w.page = page;
        w.source_pages = [page];
      });
      return e;
    },
    merge: (parts) => {
      const merged = mergeExtractions(parts, { sourceFile });
      merged.wines.sort(byFirstPage);
      return merged;
    }
  }),
  image: (sourceFile, imageBuffer, warnings, llm) =>
    extractWinesFromImageUpload({ ...llm, sourceFile, imageBuffer, onFailure: tileWarning(warnings) }),
  shape: (extraction) => {
    const wines = toTableSommWines(extraction);
    return { extraction, rawWines: extraction.wines, wines, count: wines.length };
  },
  deterministic: (text, file) => {
    const parsed = parseWineText(text, file);
    const wines = filterFoodNoise(toWineEntries(parsed));
    return { parsed, wines, count: wines.length };
  }
};

function publicMessage(error: unknown): string {
  return error instanceof LlmError || error instanceof BadUploadError
    ? error.message
    : 'The file could not be processed.';
}

function deterministicBody<E extends Extraction>(
  kind: Kind<E>,
  info: PdfInfo,
  file: string,
  engine: string
) {
  const warnings = [...info.warnings];
  const unread = info.pages.flatMap((t, i) => (hasEnoughText(t) ? [] : [i + 1]));
  const count = Math.min(info.pagesTotal, info.limit);
  for (let n = info.pages.length + 1; n <= count; n++) unread.push(n);
  if (unread.length > 0) {
    warnings.push(`${formatPages(unread)} had little or no readable text and may be missing from the results.`);
  }
  return {
    engine,
    ...kind.deterministic(info.pages.join('\n\n'), file),
    parserVersion: DETERMINISTIC_VERSION,
    acceptedInputType: 'pdf',
    pagesTotal: info.pagesTotal,
    pagesProcessed: count - unread.length,
    warnings
  };
}

export function createApp(deps: { llm?: LlmCallOptions } = {}) {
  const llm = deps.llm ?? {};
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 10, parts: 11 }
  });
  const app = express();
  applyCors(app);
  app.use(express.json({ limit: '1mb' }));
  const limiters = parseLimiters();
  const llmEnabled = () => Boolean(llm.apiKey ?? process.env.OPENAI_API_KEY);

  const describe = <E extends Extraction>(kind: Kind<E>) => ({
    llmVersion: kind.textVersion,
    visionVersion: kind.visionVersion,
    llmEnabled: llmEnabled(),
    llmModel: resolveModel(kind.modelEnvVar),
    reasoningEffort: resolveReasoningEffort(kind.modelEnvVar)
  });
  const status = () => ({
    ok: true,
    service: 'tablesomm-menu-parser-api',
    acceptedFileTypes: ACCEPTED,
    wineParser: describe(wineKind),
    menuParser: describe(menuKind)
  });
  app.get('/', (_req, res) => {
    res.json({
      ...status(),
      endpoints: [
        'GET /health',
        'POST /parse-menu (multipart, field=file)',
        'POST /parse-wine-list (multipart, field=file)'
      ]
    });
  });
  app.get('/health', (_req, res) => {
    res.json(status());
  });

  function route<E extends Extraction>(path: string, kind: Kind<E>) {
    app.post(path, ...limiters, upload.single('file'), async (req, res) => {
      try {
        const file = req.file;
        if (!file) {
          return res.status(400).json({ error: 'Missing file upload. Use form field name "file".' });
        }
        const type = sniffUpload(file.buffer);
        if (!type) {
          return res.status(400).json({
            error: 'Unsupported file. Please upload a PDF, PNG, JPEG, WebP or GIF (HEIC and TIFF are not supported).'
          });
        }
        const name = file.originalname.replace(/[\x00-\x1f]+/g, ' ').slice(0, 120);
        const deterministicOnly = req.query.engine === 'deterministic';
        const useLlm = llmEnabled() && !deterministicOnly;
        const model = resolveModel(kind.modelEnvVar, llm.model);

        if (type !== 'pdf') {
          if (!useLlm) {
            return res.status(deterministicOnly ? 400 : 503).json({
              error: 'Reading images requires AI extraction, which is not available for this request.'
            });
          }
          const warnings: string[] = [];
          const extraction = await kind.image(name, file.buffer, warnings, llm);
          return res.json({
            engine: 'llm-vision',
            ...kind.shape(extraction),
            parserVersion: kind.visionVersion,
            model,
            acceptedInputType: 'image',
            tileCount: extraction.tileCount,
            pagesTotal: 1,
            pagesProcessed: 1,
            warnings
          });
        }

        const info = await readPdf(file.buffer);
        if (!useLlm) {
          const body = deterministicBody(
            kind,
            info,
            name,
            deterministicOnly ? 'deterministic' : 'deterministic-no-key'
          );
          return res.json({
            ...body,
            ...(llmEnabled()
              ? {}
              : { notice: 'OPENAI_API_KEY is not set. Configure it on the server to enable AI extraction.' })
          });
        }

        try {
          const result = await processPdf(file.buffer, info, kind.pdfAdapter(name, llm), {
            forceVision: req.query.engine === 'vision'
          });
          const vision = result.visionPageCount > 0;
          return res.json({
            engine: vision ? 'llm-vision' : 'llm',
            ...kind.shape(result.extraction),
            parserVersion: vision ? kind.visionVersion : kind.textVersion,
            model,
            acceptedInputType: 'pdf',
            ...(vision ? { renderedPageCount: result.visionPageCount } : {}),
            pagesTotal: result.pagesTotal,
            pagesProcessed: result.pagesProcessed,
            warnings: result.warnings
          });
        } catch (error) {
          console.error(`[${path}] AI extraction failed:`, error instanceof Error ? error.message : error);
          // The regex parser only helps when the PDF has real text.
          if (!info.pages.some(hasEnoughText)) throw error;
          const body = deterministicBody(kind, info, name, 'deterministic-fallback');
          body.warnings.unshift(
            'AI extraction failed, so a basic text parser was used. Results are likely incomplete or inaccurate.'
          );
          return res.json({ ...body, llmError: publicMessage(error) });
        }
      } catch (error) {
        console.error(`[${path}] failed:`, error instanceof Error ? error.message : error);
        const code = error instanceof BadUploadError ? 400 : error instanceof LlmError ? 502 : 500;
        return res.status(code).json({ error: publicMessage(error) });
      }
    });
  }
  route('/parse-menu', menuKind);
  route('/parse-wine-list', wineKind);

  const onError: ErrorRequestHandler = (error, _req, res, _next) => {
    if (error instanceof multer.MulterError) {
      const tooBig = error.code === 'LIMIT_FILE_SIZE';
      res.status(tooBig ? 413 : 400).json({
        error: tooBig
          ? 'File is too large (15 MB maximum).'
          : 'Invalid upload. Send one file in the "file" field.'
      });
      return;
    }
    console.error('[http]', error instanceof Error ? error.message : error);
    const code = Number((error as { status?: number })?.status);
    res.status(code >= 400 && code < 500 ? code : 400).json({ error: 'Invalid request.' });
  };
  app.use(onError);
  return app;
}
