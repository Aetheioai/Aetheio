/**
 * Shared browser-side file helpers for the chat attachment pipeline.
 */

/**
 * Shared cap for DOCX / plain-text extraction. A whole book pasted into one
 * attachment would otherwise consume the model's entire context window; the
 * same 60k budget the PDF path uses keeps the turn readable.
 */
export const TEXT_ATTACHMENT_MAX_CHARS = 60_000;

/**
 * Caps extracted text and leaves a visible marker, so the model knows the
 * document continues instead of silently answering from a cut-off copy.
 */
export function capExtractedText(
    text: string,
    maxChars = TEXT_ATTACHMENT_MAX_CHARS
): { text: string; truncated: boolean } {
    if (text.length <= maxChars) return { text, truncated: false };
    return {
        text: `${text.slice(0, maxChars)}\n\n[Truncated: the first ${maxChars.toLocaleString()} of ${text.length.toLocaleString()} characters are shown.]`,
        truncated: true,
    };
}

function decodeXmlEntities(text: string): string {
    if (!text.includes('&')) return text;
    return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (full, entity: string) => {
        switch (entity) {
            case 'amp': return '&';
            case 'lt': return '<';
            case 'gt': return '>';
            case 'quot': return '"';
            case 'apos': return "'";
            default: {
                const code = entity.startsWith('#x')
                    ? Number.parseInt(entity.slice(2), 16)
                    : Number.parseInt(entity.slice(1), 10);
                if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return full;
                try {
                    return String.fromCodePoint(code);
                } catch {
                    return full;
                }
            }
        }
    });
}

function extractInlineWordText(fragment: string): string {
    const raw = fragment
        .replace(/<w:tab\b[^>]*\/>/g, '\t')
        .replace(/<w:br\b[^>]*\/>/g, '\n')
        .replace(/<w:cr\b[^>]*\/>/g, '\n')
        .replace(/<(?:w|m):t(?:\s[^>]*)?>([\s\S]*?)<\/(?:w|m):t>/g, '$1')
        .replace(/<[^>]+>/g, '');
    return decodeXmlEntities(raw);
}

function formatWordParagraph(pXml: string): string {
    const inner = extractInlineWordText(pXml).trim();
    if (!inner) return '';
    const styleMatch = /<w:pStyle\b[^>]*w:val=["']([^"']+)["']/i.exec(pXml);
    const style = styleMatch?.[1] ?? '';
    if (/^(?:Title|Heading1)$/i.test(style)) return `# ${inner}`;
    if (/^Heading2$/i.test(style)) return `## ${inner}`;
    if (/^Heading3$/i.test(style)) return `### ${inner}`;
    const isList = /<w:numPr\b/i.test(pXml);
    return isList ? `- ${inner}` : inner;
}

function formatWordXml(xml: string): string {
    const blocks: string[] = [];
    // Walk top-level tables and standalone paragraphs in document order so table
    // cells render as pipe-delimited rows instead of concatenated words.
    const tokenRe = /<w:tbl\b[\s\S]*?<\/w:tbl>|<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>|<w:p\/>/g;
    let match: RegExpExecArray | null;
    while ((match = tokenRe.exec(xml)) !== null) {
        const chunk = match[0];
        if (chunk.startsWith('<w:tbl')) {
            const rows: string[] = [];
            const trRe = /<w:tr\b[\s\S]*?<\/w:tr>/g;
            let trMatch: RegExpExecArray | null;
            while ((trMatch = trRe.exec(chunk)) !== null) {
                const cells: string[] = [];
                const tcRe = /<w:tc\b[\s\S]*?<\/w:tc>/g;
                let tcMatch: RegExpExecArray | null;
                while ((tcMatch = tcRe.exec(trMatch[0])) !== null) {
                    const cellParts: string[] = [];
                    const pRe = /<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g;
                    let pMatch: RegExpExecArray | null;
                    while ((pMatch = pRe.exec(tcMatch[0])) !== null) {
                        const text = extractInlineWordText(pMatch[0]).replace(/\s+/g, ' ').trim();
                        if (text) cellParts.push(text);
                    }
                    cells.push(cellParts.join(' '));
                }
                if (cells.some(Boolean)) {
                    rows.push(`| ${cells.join(' | ')} |`);
                }
            }
            if (rows.length > 0) blocks.push(rows.join('\n'));
        } else {
            const formatted = formatWordParagraph(chunk);
            if (formatted) blocks.push(formatted);
        }
    }
    if (blocks.length > 0) return blocks.join('\n\n').trim();
    return extractInlineWordText(xml).replace(/\n{3,}/g, '\n\n').trim();
}

interface DocxZipEntry {
    name: string;
    dataOffset: number;
    compSize: number;
    method: number;
}

function listDocxEntries(buffer: ArrayBuffer): DocxZipEntry[] {
    const bytes = new Uint8Array(buffer);
    if (bytes.length < 22) return [];
    const dv = new DataView(buffer);

    let eocd = -1;
    const scanStart = Math.max(0, bytes.length - 65557);
    for (let i = bytes.length - 22; i >= scanStart; i--) {
        if (dv.getUint32(i, true) === 0x06054b50) {
            eocd = i;
            break;
        }
    }
    if (eocd === -1) return [];
    const cdOffset = dv.getUint32(eocd + 16, true);
    const cdSize = dv.getUint32(eocd + 12, true);
    const cdEnd = cdOffset + cdSize;
    if (cdEnd > bytes.length) return [];

    const entries: DocxZipEntry[] = [];
    let off = cdOffset;
    while (off + 46 <= cdEnd) {
        if (dv.getUint32(off, true) !== 0x02014b50) break;
        const method = dv.getUint16(off + 10, true);
        const compSize = dv.getUint32(off + 20, true);
        const nameLen = dv.getUint16(off + 28, true);
        const extraLen = dv.getUint16(off + 30, true);
        const commentLen = dv.getUint16(off + 32, true);
        const localOffset = dv.getUint32(off + 42, true);
        const name = new TextDecoder().decode(bytes.subarray(off + 46, off + 46 + nameLen));
        if (localOffset + 30 <= bytes.length) {
            const localNameLen = dv.getUint16(localOffset + 26, true);
            const localExtraLen = dv.getUint16(localOffset + 28, true);
            entries.push({
                name,
                dataOffset: localOffset + 30 + localNameLen + localExtraLen,
                compSize,
                method,
            });
        }
        off += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
}

async function readDocxXmlEntry(
    bytes: Uint8Array,
    entry: DocxZipEntry,
    Decomp: typeof DecompressionStream
): Promise<string> {
    if (entry.dataOffset + entry.compSize > bytes.length) return '';
    const compressed = bytes.subarray(entry.dataOffset, entry.dataOffset + entry.compSize);
    if (entry.method === 0) return new TextDecoder().decode(compressed);
    if (entry.method === 8) {
        const ds = new Decomp('deflate-raw');
        const stream = new Blob([compressed]).stream().pipeThrough(ds);
        return await new Response(stream).text();
    }
    return '';
}

export interface DocxExtractionDetails {
    text: string;
    truncated: boolean;
    paragraphs: number;
    tables: number;
    equations: number;
    images: number;
    leaks: string[];
}

const DOCX_LEAK_PATTERNS: Array<{ label: string; re: RegExp }> = [
    { label: 'raw **bold**', re: /\*\*[^*\n]{2,60}\*\*/ },
    { label: 'raw ## heading', re: /(?:^|\n)#{1,4}\s+\S/ },
    { label: 'raw LaTeX command', re: /\\(?:frac|sqrt|sum|int|alpha|beta|gamma|Delta|theta|begin|end)\b/ },
    { label: 'raw code fence', re: /```/ },
];

export async function extractDocxDetails(buffer: ArrayBuffer): Promise<DocxExtractionDetails> {
    const empty: DocxExtractionDetails = {
        text: '',
        truncated: false,
        paragraphs: 0,
        tables: 0,
        equations: 0,
        images: 0,
        leaks: [],
    };
    try {
        const Decomp =
            (typeof window !== 'undefined' ? (window as { DecompressionStream?: typeof DecompressionStream }).DecompressionStream : undefined) ??
            globalThis.DecompressionStream;
        if (typeof Decomp !== 'function') return empty;
        const bytes = new Uint8Array(buffer);
        const entries = listDocxEntries(buffer);
        const docEntry = entries.find((e) => e.name === 'word/document.xml');
        if (!docEntry) return empty;

        const docXml = await readDocxXmlEntry(bytes, docEntry, Decomp);
        if (!docXml) return empty;

        const bodyText = formatWordXml(docXml);
        const headerEntries = entries
            .filter((e) => /^word\/(?:header|footer|footnotes|endnotes)\d*\.xml$/i.test(e.name))
            .sort((a, b) => a.name.localeCompare(b.name));
        const extraSections: string[] = [];
        for (const extra of headerEntries) {
            const extraXml = await readDocxXmlEntry(bytes, extra, Decomp).catch(() => '');
            const formatted = extraXml ? formatWordXml(extraXml) : '';
            if (formatted) {
                const label = extra.name.replace(/^word\//, '').replace(/\.xml$/i, '');
                extraSections.push(`[${label}] ${formatted.replace(/\n+/g, ' ')}`);
            }
        }

        const paragraphs = (docXml.match(/<w:p(?:\s[^>]*)?>/g) ?? []).length;
        const tables = (docXml.match(/<w:tbl\b/g) ?? []).length;
        const equations = (docXml.match(/<m:oMath\b/g) ?? []).length;
        const images = entries.filter((e) => /^word\/media\//i.test(e.name)).length;

        // Scan only <w:t> runs (never <m:t> OMML math) for unrendered Markdown/LaTeX leaks.
        const plainRuns = (docXml.match(/<w:t(?:\s[^>]*)?>[\s\S]*?<\/w:t>/g) ?? [])
            .map((tag) => decodeXmlEntities(tag.replace(/<[^>]+>/g, '')))
            .join('\n');
        const leaks = DOCX_LEAK_PATTERNS
            .filter((p) => p.re.test(plainRuns))
            .map((p) => p.label);

        const combined = extraSections.length > 0 && bodyText
            ? `${bodyText}\n\n${extraSections.join('\n')}`
            : bodyText;
        const capped = capExtractedText(combined);
        return {
            text: capped.text,
            truncated: capped.truncated,
            paragraphs,
            tables,
            equations,
            images,
            leaks,
        };
    } catch (_) {
        return empty;
    }
}

/**
 * Extracts readable text from a .docx file entirely in the browser.
 *
 * Uses the ZIP central directory (End-of-Central-Directory record) rather than
 * walking local headers, so archives written with data descriptors (where the
 * local header omits sizes) still resolve correctly.
 */
export async function extractDocxText(buffer: ArrayBuffer): Promise<string> {
    return (await extractDocxDetails(buffer)).text;
}

/**
 * Downscales an image (data URL) to at most maxWidth × maxHeight and re-encodes
 * as JPEG. Keeps chat uploads under provider payload limits instead of
 * shipping full-size base64 that frequently trips 413 errors.
 */
export function resizeImage(
    dataUrl: string,
    maxWidth: number,
    maxHeight: number,
    quality: number
): Promise<{ dataUrl: string; width: number; height: number }> {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.src = dataUrl;
        img.onload = () => {
            const canvas = document.createElement('canvas');
            let width = img.width;
            let height = img.height;

            if (width > height) {
                if (width > maxWidth) {
                    height *= maxWidth / width;
                    width = maxWidth;
                }
            } else {
                if (height > maxHeight) {
                    width *= maxHeight / height;
                    height = maxHeight;
                }
            }

            width = Math.round(width);
            height = Math.round(height);

            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            if (!ctx) {
                reject(new Error('Failed to get canvas context'));
                return;
            }
            ctx.drawImage(img, 0, 0, width, height);
            resolve({
                dataUrl: canvas.toDataURL('image/jpeg', quality),
                width,
                height,
            });
        };
        img.onerror = () => reject(new Error('Failed to load image for resizing'));
    });
}

const PDF_TEXT_MAX_CHARS = 60_000;
const PDF_TEXT_MAX_PAGES = 80;

const TRAILING_WS_RE = /\s$/;
const LEADING_WS_RE = /^\s/;
const LEADING_PUNCT_RE = /^[.,;:!?%)\]}]/;
const TRAILING_SPACE_BEFORE_NL_RE = /[ \t]+\n/g;

interface PdfTextResult {
  text: string;
  pageCount: number;
  hasTextLayer: boolean;
  truncated: boolean;
}

/**
 * Restores word breaks between pdf.js text runs that rely on positioning
 * rather than explicit space characters, while keeping punctuation attached.
 */
export function assemblePdfPageText(items: ReadonlyArray<{ str?: string; hasEOL?: boolean }>): string {
  let out = '';
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    const str = typeof item?.str === 'string' ? item.str : '';
    out += str;
    if (item?.hasEOL) {
      out += '\n';
      continue;
    }
    const nextStr = typeof items[index + 1]?.str === 'string' ? items[index + 1].str : '';
    if (
      str &&
      nextStr &&
      !TRAILING_WS_RE.test(str) &&
      !LEADING_WS_RE.test(nextStr) &&
      !LEADING_PUNCT_RE.test(nextStr)
    ) {
      out += ' ';
    }
  }
  return out;
}

/**
 * Extracts the text layer of a PDF in the browser, page by page.
 *
 * Every provider gets this as plain text, which is the only representation all
 * of them understand: `input_file` parts are a Responses-API shape that
 * OpenAI-compatible chat endpoints reject, so a PDF used to reach them as
 * unusable base64. Anthropic still gets the native document instead (see
 * gemini/request.ts), because it reads layout and tables better than flattened
 * text does.
 *
 * Returns an empty result rather than throwing: an unreadable PDF must not cost
 * the user the attachment, and the caller can still send the bytes.
 */
export async function extractPdfText(
  buffer: ArrayBuffer,
  options: { maxChars?: number; maxPages?: number } = {}
): Promise<PdfTextResult> {
  const maxChars = options.maxChars ?? PDF_TEXT_MAX_CHARS;
  const maxPages = options.maxPages ?? PDF_TEXT_MAX_PAGES;
  const empty: PdfTextResult = { text: '', pageCount: 0, hasTextLayer: false, truncated: false };

  let doc: any = null;
  try {
    // Loaded on demand: pdf.js and its worker are ~1 MB and only matter once a
    // PDF is actually attached.
    const pdfjs: any = await import('pdfjs-dist');
    if (typeof document !== 'undefined') {
      try {
        const { resolvePdfWorkerSrc } = await import('./pdfWorker');
        const workerSrc = await resolvePdfWorkerSrc();
        // An empty source means "use pdf.js's own default"; assigning '' would
        // make it resolve a worker relative to the bundle and fail.
        if (workerSrc) pdfjs.GlobalWorkerOptions.workerSrc = workerSrc;
      } catch {
        // No worker asset (tests, offline hosts): pdf.js falls back to its
        // main-thread parser, which is slower but still extracts text.
      }
    }

    // pdf.js may transfer the buffer to its worker; hand it a private copy.
    doc = await pdfjs.getDocument({ data: new Uint8Array(buffer).slice() }).promise;
    const pageCount: number = doc.numPages || 0;
    if (pageCount === 0) return empty;

    const pages: string[] = [];
    let used = 0;
    let truncated = false;
    const lastPage = Math.min(pageCount, maxPages);

    for (let pageNumber = 1; pageNumber <= lastPage; pageNumber++) {
      const page = await doc.getPage(pageNumber);
      const content = await page.getTextContent();
      const pageText = assemblePdfPageText(content?.items ?? []).replace(TRAILING_SPACE_BEFORE_NL_RE, '\n').trim();
      if (!pageText) continue;
      const block = `[Page ${pageNumber}]\n${pageText}`;
      if (used + block.length > maxChars) {
        pages.push(block.slice(0, Math.max(0, maxChars - used)));
        truncated = true;
        break;
      }
      pages.push(block);
      used += block.length + 2;
    }

    if (!truncated && pageCount > lastPage) truncated = true;
    const text = pages.join('\n\n').trim();
    return {
      text,
      pageCount,
      hasTextLayer: text.length > 0,
      truncated: truncated && text.length > 0,
    };
  } catch (error) {
    console.warn('[pdf] text extraction failed:', error);
    return empty;
  } finally {
    // Frees the worker's document; a failure here must not mask the result.
    try {
      await doc?.destroy?.();
    } catch {
      /* already torn down */
    }
  }
}
