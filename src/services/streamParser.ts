import { stripToolCallsFromText } from '../utils/stripToolCalls';

interface SourceLink {
  title: string;
  url: string;
}

/**
 * Extracts a human-friendly, informative title for a citation link rather than generic hostnames like "doi.org".
 */
export function formatCleanSourceTitle(url: string, rawTitle?: string, contextLine?: string): string {
  // If we have a context line with a quoted paper title, e.g. "Attention Is All You Need"
  if (contextLine) {
    const quoteMatch = contextLine.match(/["“]([^"”]{4,150})["”]/);
    if (quoteMatch) {
      const paperTitle = quoteMatch[1].trim();
      // Look for primary author or year, e.g. Vaswani et al. (2017)
      const authorMatch = contextLine.match(/^[\d.\s*#-]*([A-Z][a-zA-Z\s\-]+?)(?:,|;|\s+et\s+al|\s*\(\d{4}\))/);
      const yearMatch = contextLine.match(/\b(19\d\d|20\d\d)\b/);
      if (authorMatch && yearMatch) {
        const firstAuthor = authorMatch[1].trim().split(/\s+/)[0];
        return `${paperTitle} (${firstAuthor} et al., ${yearMatch[1]})`;
      }
      return paperTitle;
    }
  }

  if (rawTitle && rawTitle.trim() && !/^(https?:\/\/|\d+$|doi\.org$|link$|source|citation)/i.test(rawTitle.trim())) {
    return rawTitle.trim();
  }

  try {
    const u = new URL(url);
    if (u.hostname.includes('doi.org')) {
      const path = u.pathname.replace(/^\//, '');
      if (path.toLowerCase().includes('arxiv.')) {
        return `arXiv: ${path.replace(/^.*arxiv\./i, '')}`;
      }
      return `DOI: ${path}`;
    }
    if (u.hostname.includes('arxiv.org')) {
      const path = u.pathname.replace(/^\/(?:abs|pdf)\//, '').replace(/\.pdf$/, '');
      return `arXiv: ${path}`;
    }
    if (u.hostname.includes('openalex.org')) {
      const path = u.pathname.replace(/^\/(?:works\/)?/, '');
      return `OpenAlex: ${path}`;
    }
    const host = u.hostname.replace(/^www\./, '');
    return host.charAt(0).toUpperCase() + host.slice(1);
  } catch {
    return url;
  }
}

function maskCodeRegions(text: string, includeInline: boolean): string {
  // Preserve string lengths so regex match indices map directly back to `text`.
  const mask = (m: string) => m.replace(/[^\n]/g, ' ');
  const withoutFences = text.replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, mask);
  return includeInline ? withoutFences.replace(/`[^`\n]+`/g, mask) : withoutFences;
}

function trimTrailingUrlPunct(raw: string): string {
  let url = raw.replace(/[.,;:]+$/, '');
  while (url.endsWith(')')) {
    const opens = (url.match(/\(/g) || []).length;
    const closes = (url.match(/\)/g) || []).length;
    if (closes <= opens) break;
    url = url.slice(0, -1).replace(/[.,;:]+$/, '');
  }
  return url;
}

function extractLinks(content: string, sources: SourceLink[]): void {
  if (!content) return;

  const masked = maskCodeRegions(content, true);
  const blocks = masked.split(/(?:\n\s*\n|\n(?=\d+[\.\)]|\s*[-*•]\s+))/);
  for (const block of blocks) {
    const trimmedBlock = block.trim();
    if (!trimmedBlock) continue;

    const linkRegex = /\[([^\]]+)\]\((https?:\/\/[^\s)]+(?:\([^\s)]*\)[^\s)]*)*)\)/g;
    let linkMatch;
    while ((linkMatch = linkRegex.exec(trimmedBlock)) !== null) {
      const rawTitle = linkMatch[1].trim();
      const url = trimTrailingUrlPunct(linkMatch[2].trim());
      if (url && !sources.some(s => s.url === url)) {
        const title = formatCleanSourceTitle(url, rawTitle, trimmedBlock);
        sources.push({ title, url });
      }
    }

    const urlRegex = /(https?:\/\/[^\s\],\"\*]+(?:\([^\s)]*\))?)/g;
    let urlMatch;
    while ((urlMatch = urlRegex.exec(trimmedBlock)) !== null) {
      const url = trimTrailingUrlPunct(urlMatch[1].trim());
      if (url && !sources.some(s => s.url === url)) {
        const title = formatCleanSourceTitle(url, undefined, trimmedBlock);
        sources.push({ title, url });
      }
    }
  }
}

export function extractAndStripSourcesList(text: string): { text: string; sources: SourceLink[] } {
  if (!text) return { text: '', sources: [] };

  const sources: SourceLink[] = [];
  let cleanedText = text;
  const masked = maskCodeRegions(text, false);

  const sentinelRegex = /(?:^|\n+)(?:[ \t]*[#*_\-]*\s*SOURCES_LIST\s*[:\- \t*#]*)\n*([\s\S]*)$/i;
  const sentinelMatch = masked.match(sentinelRegex);

  if (sentinelMatch && sentinelMatch.index !== undefined) {
    const listContent = text.slice(sentinelMatch.index + sentinelMatch[0].length - sentinelMatch[1].length);
    cleanedText = text.slice(0, sentinelMatch.index).trim();
    extractLinks(listContent, sources);
  } else {
    const footerRegex = /(?:\n+)(?:#{1,6}\s*|\*{1,2}|_{1,2})?(?:References|Bibliography|Works Cited|Citations|Sources|Source List|Sources Used)(?:\*{1,2}|_{1,2})?\s*[:\- \t*#]*\n+([\s\S]*)$/i;
    const footerMatch = masked.match(footerRegex);

    if (footerMatch && footerMatch.index !== undefined) {
      const contentStart = footerMatch.index + footerMatch[0].length - footerMatch[1].length;
      const candidateContent = text.slice(contentStart).trim();
      const lines = candidateContent.split('\n').map(l => l.trim()).filter(Boolean);

      const hasHeadings = lines.some(line => /^#{1,6}\s+\S+/.test(line));
      const hasCodeBlocks = candidateContent.includes('```') || candidateContent.includes('~~~');
      const allLinesLookLikeList = lines.length > 0 && lines.every(line =>
        /^[-*•]\s+/.test(line) ||
        /^\d+[\.\)]\s+/.test(line) ||
        /^\[.+\]\(https?:\/\/[^\s)]+\)/.test(line) ||
        /^https?:\/\/\S+/.test(line) ||
        /\b(?:19|20)\d\d\b|et\s+al\./i.test(line)
      );
      const containsUrls = /https?:\/\/\S+/.test(candidateContent);

      if (!hasHeadings && !hasCodeBlocks && allLinesLookLikeList && containsUrls) {
        cleanedText = text.slice(0, footerMatch.index).trim();
        extractLinks(candidateContent, sources);
      }
    }
  }

  extractLinks(cleanedText, sources);

  cleanedText = stripToolCallsFromText(cleanedText);
  return { text: cleanedText, sources: sources.slice(0, 15) };
}
