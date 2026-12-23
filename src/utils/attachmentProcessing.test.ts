import { describe, expect, it } from 'vitest';
import {
  extractDocxDetails,
  extractDocxText,
  assemblePdfPageText,
  TEXT_ATTACHMENT_MAX_CHARS,
} from './attachmentProcessing';

describe('assemblePdfPageText', () => {
  it('restores the word break pdf.js leaves out', () => {
    // Real PDFs often carry no space characters: the gap lives in the glyph
    // positions, so joining runs verbatim gave "Thecrystalfield".
    expect(
      assemblePdfPageText([{ str: 'The' }, { str: 'crystal' }, { str: 'field' }])
    ).toBe('The crystal field');
  });

  it('keeps punctuation and closing brackets attached to the word before them', () => {
    expect(assemblePdfPageText([{ str: 'theory' }, { str: '.' }, { str: 'Next' }])).toBe('theory. Next');
    expect(assemblePdfPageText([{ str: 'value' }, { str: ')' }])).toBe('value)');
  });

  it('does not double a space the PDF already contains', () => {
    expect(assemblePdfPageText([{ str: 'The ' }, { str: 'end' }])).toBe('The end');
  });

  it('breaks lines on hasEOL and ignores non-text items', () => {
    expect(
      assemblePdfPageText([
        { str: 'Line one' },
        { str: 'continues', hasEOL: true },
        { str: 'Line two' },
        { str: undefined },
      ])
    ).toBe('Line one continues\nLine two');
  });
});

/** A minimal stored-entry DOCX, so the parser runs without an inflater. */
function storedDocx(documentXml: string): ArrayBuffer {
  const name = new TextEncoder().encode('word/document.xml');
  const data = new TextEncoder().encode(documentXml);
  const local = new Uint8Array(30 + name.length + data.length);
  const lv = new DataView(local.buffer);
  lv.setUint32(0, 0x04034b50, true);
  lv.setUint16(8, 0, true); // stored, no compression
  lv.setUint32(18, data.length, true);
  lv.setUint32(22, data.length, true);
  lv.setUint16(26, name.length, true);
  local.set(name, 30);
  local.set(data, 30 + name.length);

  const central = new Uint8Array(46 + name.length);
  const cv = new DataView(central.buffer);
  cv.setUint32(0, 0x02014b50, true);
  cv.setUint16(10, 0, true);
  cv.setUint32(20, data.length, true);
  cv.setUint32(24, data.length, true);
  cv.setUint16(28, name.length, true);
  cv.setUint32(42, 0, true); // local header offset
  central.set(name, 46);

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, 1, true);
  ev.setUint16(10, 1, true);
  ev.setUint32(12, central.length, true);
  ev.setUint32(16, local.length, true);

  const out = new Uint8Array(local.length + central.length + eocd.length);
  out.set(local, 0);
  out.set(central, local.length);
  out.set(eocd, local.length + central.length);
  return out.buffer;
}

describe('extractDocxText', () => {
  function withWindowStub<T>(run: () => Promise<T>): Promise<T> {
    // The parser only requires DecompressionStream to exist; stored entries
    // never construct it.
    const original = (globalThis as any).window;
    (globalThis as any).window = { DecompressionStream: function DecompressionStream() {} };
    return run().finally(() => {
      (globalThis as any).window = original;
    });
  }

  const wrap = (paragraph: string) =>
    `<w:document><w:body><w:p><w:r><w:t>${paragraph}</w:t></w:r></w:p></w:body></w:document>`;

  it('reads the document text', async () => {
    await withWindowStub(async () => {
      await expect(extractDocxText(storedDocx(wrap('Quarterly report')))).resolves.toBe('Quarterly report');
    });
  });

  it('caps long text at the shared character budget with a marker', async () => {
    await withWindowStub(async () => {
      const text = await extractDocxText(storedDocx(wrap('x'.repeat(TEXT_ATTACHMENT_MAX_CHARS + 5_000))));
      expect(text.length).toBeLessThan(TEXT_ATTACHMENT_MAX_CHARS + 200);
      expect(text).toContain('[Truncated:');
    });
  });

  it('decodes XML entities, formats tables, and detects raw Markdown/LaTeX leaks', async () => {
    await withWindowStub(async () => {
      const xml =
        '<w:document><w:body>' +
        '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>R&amp;D Summary</w:t></w:r></w:p>' +
        '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Metric</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Value</w:t></w:r></w:p></w:tc></w:tr>' +
        '<w:tr><w:tc><w:p><w:r><w:t>Revenue</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>$100</w:t></w:r></w:p></w:tc></w:tr></w:tbl>' +
        '<w:p><w:r><w:t>Unrendered **bold** text</w:t></w:r></w:p>' +
        '</w:body></w:document>';
      const details = await extractDocxDetails(storedDocx(xml));
      expect(details.text).toContain('# R&D Summary');
      expect(details.text).toContain('| Metric | Value |');
      expect(details.text).toContain('| Revenue | $100 |');
      expect(details.tables).toBe(1);
      expect(details.leaks).toContain('raw **bold**');
    });
  });
});
