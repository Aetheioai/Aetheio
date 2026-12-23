/**
 * imageSearchTypes.ts — the result shape every image provider maps to, plus
 * the shared model-facing formatter. Providers own their request, parsing and
 * URL validation; this module owns only what must be identical across them:
 * the block format the model reads and the embedding rules it follows.
 */

export interface ImageResult {
  title: string;
  /** Scaled image URL — the one the reply embeds. */
  thumbUrl: string;
  thumbWidth: number;
  thumbHeight: number;
  /** Full-resolution URL, for when the user asks for the original. */
  fullUrl: string;
  /** Source page — the attribution link. */
  pageUrl: string;
  /** "Author · License", plain text. */
  credit: string;
}

export interface ImageSearchOutcome {
  ok: boolean;
  query: string;
  results: ImageResult[];
  /** Model-facing text: either the results or a clear explanation. */
  output: string;
}

const MAX_IMAGE_OUTPUT_CHARS = 4500;

const IMAGE_EMBED_FOOTER =
  'Embed each chosen image as ![what the picture shows](exact embed URL); never invent or alter URLs. The alt text is what the reader sees if the image fails to load, so describe the subject. Two or more images alone in one paragraph render as a compact grid; an image alone in its own paragraph renders large. Add one credit line below each image or cluster (author · license, linked to its page URL).';

export interface ImageSearchOptions {
  signal?: AbortSignal;
}

export function formatImageResults(sourceLabel: string, query: string, results: ImageResult[]): string {
  const header = `Image results — ${sourceLabel} — query: "${query}" (${results.length} result${results.length === 1 ? '' : 's'})`;
  const lines: string[] = [header];
  let used = header.length + IMAGE_EMBED_FOOTER.length + 2;

  for (const r of results) {
    const block = ['', r.title, `   embed: ${r.thumbUrl}`, r.credit ? `   ${r.credit}` : '', r.pageUrl ? `   page: ${r.pageUrl}` : '']
      .filter((line, index) => index === 0 || line !== '')
      .join('\n');
    if (used + block.length > MAX_IMAGE_OUTPUT_CHARS) break;
    lines.push(block);
    used += block.length;
  }

  lines.push('', IMAGE_EMBED_FOOTER);
  return lines.join('\n');
}
