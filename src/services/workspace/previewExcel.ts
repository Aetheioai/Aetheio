/**
 * Reads an .xlsx workbook into a bounded, render-ready table preview.
 * Evaluates uncached formulas client-side (XlsxWriter/openpyxl store formulas
 * without cached results), resolves theme/indexed colors, and extracts
 * native Excel charts and embedded images per sheet.
 */
import {
  createWorkbookEvaluator,
  isErrorString,
  isFormulaErrorValue,
  parseA1Cell,
  type ExcelScalar,
  type FormulaSheetInput,
} from './excelFormulaEval';

const PREVIEW_MAX_ROWS = 300;
const PREVIEW_MAX_COLUMNS = 40;

export interface WorkbookPreviewChartSeries {
  name: string;
  categories: string[];
  values: number[];
}

export interface WorkbookPreviewChart {
  title: string;
  kind: 'bar' | 'horizontalBar' | 'line' | 'area' | 'pie' | 'doughnut' | 'scatter';
  series: WorkbookPreviewChartSeries[];
}

export interface WorkbookPreviewImage {
  name: string;
  dataUrl: string;
}

export interface WorkbookPreviewCell {
  text: string;
  formulaText?: string;
  formulaError?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  align?: 'left' | 'center' | 'right';
  vAlign?: 'top' | 'middle' | 'bottom';
  wrapText?: boolean;
  formula?: boolean;
  date?: boolean;
  numeric?: boolean;
  bgColor?: string;
  textColor?: string;
  borderTop?: string;
  borderBottom?: string;
  borderLeft?: string;
  borderRight?: string;
  colSpan?: number;
  rowSpan?: number;
  /** Covered by a merge anchored above or to the left: draw nothing. */
  covered?: boolean;
}

export interface WorkbookPreviewSheet {
  name: string;
  tabColor?: string;
  rows: WorkbookPreviewCell[][];
  truncated: boolean;
  hasFormulas: boolean;
  formulaErrors: Array<{ cell: string; error: string }>;
  columnWidths: number[];
  totalRows: number;
  totalColumns: number;
  /** Rows pinned by the workbook's own frozen pane (0 when not frozen). */
  frozenRows: number;
  /** Columns pinned by the workbook's own frozen pane (0 when not frozen). */
  frozenColumns: number;
  charts: WorkbookPreviewChart[];
  images: WorkbookPreviewImage[];
}

export interface WorkbookPreview {
  sheets: WorkbookPreviewSheet[];
}

const DEFAULT_COLUMN_WIDTH = 96;
const MIN_COLUMN_WIDTH = 64;
const MAX_COLUMN_WIDTH = 280;

const HAS_TIME_FMT_RE = /[hHsS]/;
const NUM_FMT_PLACEHOLDER_RE = /[0#?]/;
const NUM_FMT_DECIMALS_RE = /\.(0+)/;
const NUM_FMT_GROUPED_RE = /#,##|,#/;
const NUM_FMT_BRACKET_CURRENCY_RE = /\[\$([^\]-]+)\]/;
const NUM_FMT_SYMBOL_CURRENCY_RE = /[$\u20ac\u00a3\u00a5\u20b9]/;
const THOUSANDS_GROUP_RE = /\B(?=(\d{3})+(?!\d))/g;
const HEX6_RE = /^[0-9a-fA-F]{6}$/;
const CELL_REF_RE = /^\$?([A-Za-z]+)\$?(\d+)$/;
const TSV_BREAKS_RE = /[\t\r\n]+/g;

// Standard Office 2013+ theme palette (indices 0..11) for theme+tint resolution.
const OFFICE_THEME_COLORS = [
  '#FFFFFF', // 0 lt1
  '#000000', // 1 dk1
  '#E7E6E6', // 2 lt2
  '#44546A', // 3 dk2
  '#4472C4', // 4 accent1
  '#ED7D31', // 5 accent2
  '#A5A5A5', // 6 accent3
  '#FFC000', // 7 accent4
  '#5B9BD5', // 8 accent5
  '#70AD47', // 9 accent6
  '#0563C1', // 10 hlink
  '#954F72', // 11 folHlink
];

// Common legacy BIFF/OOXML indexed palette entries (0..63). 64 is system foreground sentinel.
const INDEXED_COLORS: Record<number, string> = {
  0: '#000000', 1: '#FFFFFF', 2: '#FF0000', 3: '#00FF00', 4: '#0000FF', 5: '#FFFF00', 6: '#FF00FF', 7: '#00FFFF',
  8: '#000000', 9: '#FFFFFF', 10: '#FF0000', 11: '#00FF00', 12: '#0000FF', 13: '#FFFF00', 14: '#FF00FF', 15: '#00FFFF',
  16: '#800000', 17: '#008000', 18: '#000080', 19: '#808000', 20: '#800080', 21: '#008080', 22: '#C0C0C0', 23: '#808080',
  24: '#9999FF', 25: '#993366', 26: '#FFFFCC', 27: '#CCFFFF', 28: '#660066', 29: '#FF8080', 30: '#0066CC', 31: '#CCCCFF',
  32: '#000080', 33: '#FF00FF', 34: '#FFFF00', 35: '#00FFFF', 36: '#800080', 37: '#800000', 38: '#008080', 39: '#0000FF',
  40: '#00CCFF', 41: '#CCFFFF', 42: '#CCFFCC', 43: '#FFFF99', 44: '#99CCFF', 45: '#FF99CC', 46: '#CC99FF', 47: '#FFCC99',
  48: '#3366FF', 49: '#33CCCC', 50: '#99CC00', 51: '#FFCC00', 52: '#FF9900', 53: '#FF6600', 54: '#666699', 55: '#969696',
  56: '#003366', 57: '#339966', 58: '#003300', 59: '#333300', 60: '#993300', 61: '#993366', 62: '#333399', 63: '#333333',
};

function columnLetters(col1: number): string {
  let label = '';
  let value = Math.max(1, Math.floor(col1));
  while (value > 0) {
    const rem = (value - 1) % 26;
    label = String.fromCharCode(65 + rem) + label;
    value = Math.floor((value - 1) / 26);
  }
  return label;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function formatDateValue(value: Date, numFmt?: string): string {
  if (Number.isNaN(value.getTime())) return '';
  const iso = value.toISOString();
  const datePart = iso.slice(0, 10);
  const hasTime = HAS_TIME_FMT_RE.test(numFmt ?? '');
  const midnight = iso.slice(11, 16) === '00:00';
  if (!hasTime && midnight) return datePart;
  return `${datePart} ${pad(value.getUTCHours())}:${pad(value.getUTCMinutes())}`;
}

/**
 * `cell.text` in ExcelJS returns the stored value, not the formatted one, so
 * common number formats (currency, grouping, decimals, percent) are applied here.
 */
function formatNumberValue(value: number, numFmt?: string): string {
  if (!Number.isFinite(value)) return String(value);
  if (!numFmt || numFmt === 'General') {
    if (Number.isInteger(value)) return String(value);
    return String(Number(value.toPrecision(10)));
  }
  const sections = numFmt.split(';');
  const section =
    value < 0 && sections[1]
      ? sections[1]
      : value === 0 && sections[2]
        ? sections[2]
        : sections[0] ?? '';

  if (value === 0 && sections[2]) {
    const zeroLiteral = sections[2].replace(/"([^"]*)"/g, '$1').replace(/[_*]./g, '').trim();
    if (zeroLiteral && !NUM_FMT_PLACEHOLDER_RE.test(zeroLiteral)) {
      return zeroLiteral;
    }
  }

  if (!NUM_FMT_PLACEHOLDER_RE.test(section)) {
    return Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(10)));
  }

  const decimals = NUM_FMT_DECIMALS_RE.exec(section)?.[1].length ?? 0;
  const isPercent = section.includes('%');
  const scaled = isPercent ? value * 100 : value;
  const grouped = NUM_FMT_GROUPED_RE.test(section);
  const currency =
    NUM_FMT_BRACKET_CURRENCY_RE.exec(section)?.[1] ?? NUM_FMT_SYMBOL_CURRENCY_RE.exec(section)?.[0] ?? '';

  const fixed = Math.abs(scaled).toFixed(decimals);
  const withGrouping = grouped ? fixed.replace(THOUSANDS_GROUP_RE, ',') : fixed;
  const sign = scaled < 0 ? '-' : '';
  const accountingParens = value < 0 && sections[1]?.includes('(') && !sections[1]?.includes('-');
  if (accountingParens) {
    return `(${currency}${withGrouping}${isPercent ? '%' : ''})`;
  }
  return `${sign}${currency}${withGrouping}${isPercent ? '%' : ''}`;
}

function plainText(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (Array.isArray((value as { richText?: unknown }).richText)) {
    return (value as { richText: Array<{ text?: string }> }).richText
      .map((part) => part?.text ?? '')
      .join('');
  }
  const objectValue = value as { text?: unknown; error?: unknown };
  if (typeof objectValue.text === 'string') return objectValue.text;
  if (typeof objectValue.error === 'string') return objectValue.error;
  return String(value);
}

function displayText(value: unknown, numFmt?: string): string {
  if (value instanceof Date) return formatDateValue(value, numFmt);
  if (typeof value === 'number') return formatNumberValue(value, numFmt);
  return plainText(value);
}

function rawScalarFromCell(cell: any): { value: ExcelScalar; formula?: string; cachedResult?: unknown } {
  const raw = cell?.value;
  if (raw == null) return { value: null };
  if (raw instanceof Date || typeof raw === 'number' || typeof raw === 'boolean' || typeof raw === 'string') {
    return { value: raw };
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    if ('formula' in raw) {
      const f = typeof (raw as { formula?: unknown }).formula === 'string' ? (raw as { formula: string }).formula : '';
      const res = (raw as { result?: unknown }).result;
      return { value: null, formula: f, cachedResult: res };
    }
    if ('sharedFormula' in raw) {
      const res = (raw as { result?: unknown }).result;
      return {
        value:
          res instanceof Date || typeof res === 'number' || typeof res === 'boolean' || typeof res === 'string'
            ? res
            : null,
        cachedResult: res,
      };
    }
    if ('richText' in raw) {
      return { value: plainText(raw) };
    }
    if ('text' in raw) {
      return { value: plainText(raw) };
    }
    if ('error' in raw && typeof (raw as { error?: unknown }).error === 'string') {
      return { value: (raw as { error: string }).error };
    }
  }
  return { value: plainText(raw) };
}

function applyTint(hex: string, tint: number): string {
  if (!Number.isFinite(tint) || tint === 0) return hex;
  const r = Number.parseInt(hex.slice(1, 3), 16);
  const g = Number.parseInt(hex.slice(3, 5), 16);
  const b = Number.parseInt(hex.slice(5, 7), 16);
  const shift = (channel: number) => {
    const val = tint < 0 ? channel * (1 + tint) : channel + (255 - channel) * tint;
    return Math.max(0, Math.min(255, Math.round(val)))
      .toString(16)
      .padStart(2, '0')
      .toUpperCase();
  };
  return `#${shift(r)}${shift(g)}${shift(b)}`;
}

function colorToHex(colorObj: any): string | undefined {
  if (!colorObj || typeof colorObj !== 'object') return undefined;
  const argb = typeof colorObj.argb === 'string' ? colorObj.argb.trim() : '';
  if (argb) {
    const hex = argb.length === 8 ? argb.slice(2) : argb.length === 6 ? argb : '';
    if (HEX6_RE.test(hex)) return `#${hex.toUpperCase()}`;
  }
  if (typeof colorObj.theme === 'number' && OFFICE_THEME_COLORS[colorObj.theme]) {
    const base = OFFICE_THEME_COLORS[colorObj.theme];
    const tint = typeof colorObj.tint === 'number' ? colorObj.tint : 0;
    return applyTint(base, tint);
  }
  if (typeof colorObj.indexed === 'number' && INDEXED_COLORS[colorObj.indexed]) {
    return INDEXED_COLORS[colorObj.indexed];
  }
  return undefined;
}

function cellBorderCss(side: any): string | undefined {
  if (!side || !side.style || side.style === 'none') return undefined;
  let cssStyle = 'solid';
  let width = '1px';
  switch (side.style) {
    case 'thick': width = '2px'; break;
    case 'medium': width = '1.5px'; break;
    case 'double': width = '3px'; cssStyle = 'double'; break;
    case 'dashed': case 'mediumDashed': cssStyle = 'dashed'; break;
    case 'dotted': case 'hair': cssStyle = 'dotted'; break;
    default: width = '1px'; break;
  }
  const color = colorToHex(side.color) ?? 'var(--color-border-strong)';
  return `${width} ${cssStyle} ${color}`;
}

function cellAlign(cell: any): 'left' | 'center' | 'right' | undefined {
  const horizontal = cell?.alignment?.horizontal;
  return horizontal === 'left' || horizontal === 'center' || horizontal === 'right'
    ? horizontal
    : undefined;
}

function cellVAlign(cell: any): 'top' | 'middle' | 'bottom' | undefined {
  const vertical = cell?.alignment?.vertical;
  return vertical === 'top' || vertical === 'middle' || vertical === 'bottom'
    ? vertical
    : undefined;
}

function parseCellReference(reference: string): { row: number; col: number } | null {
  const match = CELL_REF_RE.exec(reference.trim());
  if (!match) return null;
  let col = 0;
  for (const character of match[1].toUpperCase()) {
    col = col * 26 + (character.charCodeAt(0) - 64);
  }
  return { row: Number(match[2]), col };
}

interface MergeRange {
  startRow: number;
  startCol: number;
  endRow: number;
  endCol: number;
}

function parseMergeRanges(merges: readonly string[] | undefined): MergeRange[] {
  const ranges: MergeRange[] = [];
  for (const merge of merges ?? []) {
    const [start, end] = String(merge).split(':');
    const from = parseCellReference(start ?? '');
    const to = parseCellReference(end ?? '');
    if (!from || !to) continue;
    ranges.push({
      startRow: Math.min(from.row, to.row),
      startCol: Math.min(from.col, to.col),
      endRow: Math.max(from.row, to.row),
      endCol: Math.max(from.col, to.col),
    });
  }
  return ranges;
}

function columnWidthPixels(worksheet: any, columnIndex: number, rows: WorkbookPreviewCell[][]): number {
  let explicit = 0;
  try {
    const width = worksheet.getColumn(columnIndex)?.width;
    if (typeof width === 'number' && Number.isFinite(width) && width > 0) {
      explicit = Math.round(width * 7.2 + 8);
    }
  } catch {
    // Ignore missing column metadata.
  }
  let maxChars = 0;
  for (let r = 0; r < Math.min(rows.length, 60); r++) {
    const cell = rows[r]?.[columnIndex - 1];
    if (!cell || cell.covered || (cell.colSpan && cell.colSpan > 1)) continue;
    const firstLine = cell.text.split('\n')[0] ?? '';
    if (firstLine.length > maxChars) maxChars = firstLine.length;
  }
  const contentEstimate = maxChars > 0 ? Math.round(maxChars * 7.6 + 22) : DEFAULT_COLUMN_WIDTH;
  const chosen = explicit > 0 ? Math.max(explicit, Math.min(contentEstimate, 160)) : contentEstimate;
  return Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, chosen));
}

function frozenSplits(worksheet: any): { rows: number; cols: number } {
  const view = Array.isArray(worksheet?.views) ? worksheet.views[0] : undefined;
  if (!view || view.state !== 'frozen') return { rows: 0, cols: 0 };
  const ySplit = Number(view.ySplit);
  const xSplit = Number(view.xSplit);
  return {
    rows: Number.isFinite(ySplit) && ySplit > 0 ? Math.floor(ySplit) : 0,
    cols: Number.isFinite(xSplit) && xSplit > 0 ? Math.floor(xSplit) : 0,
  };
}

/**
 * Drops drawing parts when ExcelJS crashes on malformed/missing drawing XML so
 * cell data still recovers cleanly.
 */
async function stripDrawings(bytes: Uint8Array): Promise<Uint8Array | null> {
  try {
    const { unzipSync, zipSync, strFromU8, strToU8 } = await import('fflate');
    const files = unzipSync(bytes);
    let changed = false;

    for (const name of Object.keys(files)) {
      if (name.startsWith('xl/drawings/')) {
        delete files[name];
        changed = true;
        continue;
      }
      if (/^xl\/worksheets\/[^/]+\.xml$/.test(name)) {
        const xml = strFromU8(files[name]);
        const next = xml
          .replace(/<drawing\b[^>]*\/>/g, '')
          .replace(/<drawing\b[^>]*>[\s\S]*?<\/drawing>/g, '');
        if (next !== xml) {
          files[name] = strToU8(next);
          changed = true;
        }
        continue;
      }
      if (/^xl\/worksheets\/_rels\/[^/]+\.rels$/.test(name)) {
        const xml = strFromU8(files[name]);
        const next = xml.replace(/<Relationship\b[^>]*\/drawing"[^>]*\/>/g, '');
        if (next !== xml) {
          files[name] = strToU8(next);
          changed = true;
        }
      }
    }

    return changed ? zipSync(files) : null;
  } catch {
    return null;
  }
}

function resolveZipTarget(baseDir: string, target: string): string {
  const clean = target.replace(/\\/g, '/');
  if (clean.startsWith('/')) return clean.slice(1);
  const parts = baseDir ? baseDir.split('/').filter(Boolean) : [];
  for (const seg of clean.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
}

function parseRelsMap(relsXml: string, baseDir: string): Map<string, { type: string; target: string }> {
  const map = new Map<string, { type: string; target: string }>();
  const relRe = /<Relationship\b([^>]+?)\/?>/g;
  let m: RegExpExecArray | null;
  while ((m = relRe.exec(relsXml)) !== null) {
    const attrs = m[1];
    const id = /\bId="([^"]+)"/.exec(attrs)?.[1];
    const target = /\bTarget="([^"]+)"/.exec(attrs)?.[1];
    const type = /\bType="([^"]+)"/.exec(attrs)?.[1] ?? '';
    if (id && target) {
      map.set(id, { type, target: resolveZipTarget(baseDir, target) });
    }
  }
  return map;
}

function decodeBasicXml(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function extractFormulaRangeValues(
  formulaRef: string,
  evaluator: ReturnType<typeof createWorkbookEvaluator>,
  defaultSheet: string
): Array<string | number | null> {
  const trimmed = formulaRef.trim();
  if (!trimmed) return [];
  let sheet = defaultSheet;
  let rangePart = trimmed;
  const bang = trimmed.indexOf('!');
  if (bang !== -1) {
    sheet = trimmed.slice(0, bang).trim();
    if (sheet.startsWith("'") && sheet.endsWith("'")) {
      sheet = sheet.slice(1, -1).replace(/''/g, "'");
    }
    rangePart = trimmed.slice(bang + 1).trim();
  }
  const [startStr, endStr] = rangePart.split(':');
  const start = parseA1Cell(startStr ?? '');
  const end = endStr ? parseA1Cell(endStr) : start;
  if (!start || !end) return [];
  const raw = evaluator.evaluateRange(
    sheet,
    Math.min(start.row, end.row),
    Math.min(start.col, end.col),
    Math.max(start.row, end.row),
    Math.max(start.col, end.col)
  );
  return raw.map((v) => {
    if (v === null || isFormulaErrorValue(v)) return null;
    if (typeof v === 'number') return v;
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    return String(v);
  });
}

function extractCacheValues(blockXml: string): string[] {
  const pts: Array<{ idx: number; val: string }> = [];
  const ptRe = /<c:pt\b[^>]*idx="(\d+)"[^>]*>[\s\S]*?<c:v>([\s\S]*?)<\/c:v>[\s\S]*?<\/c:pt>/g;
  let m: RegExpExecArray | null;
  while ((m = ptRe.exec(blockXml)) !== null) {
    pts.push({ idx: Number(m[1]), val: decodeBasicXml(m[2]) });
  }
  pts.sort((a, b) => a.idx - b.idx);
  return pts.map((p) => p.val);
}

function parseChartXml(
  chartXml: string,
  evaluator: ReturnType<typeof createWorkbookEvaluator>,
  fallbackSheet: string
): WorkbookPreviewChart | null {
  const titleMatch = /<c:title>[\s\S]*?<\/c:title>/.exec(chartXml);
  const titleTexts = titleMatch
    ? [...titleMatch[0].matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((m) => decodeBasicXml(m[1]))
    : [];
  const title = titleTexts.join('').trim() || 'Chart';

  let kind: WorkbookPreviewChart['kind'] = 'bar';
  if (/<c:barChart\b/.test(chartXml)) {
    const dir = /<c:barDir\b[^>]*val="([^"]+)"/.exec(chartXml)?.[1];
    kind = dir === 'bar' ? 'horizontalBar' : 'bar';
  } else if (/<c:lineChart\b/.test(chartXml)) {
    kind = 'line';
  } else if (/<c:areaChart\b/.test(chartXml)) {
    kind = 'area';
  } else if (/<c:pieChart\b/.test(chartXml)) {
    kind = 'pie';
  } else if (/<c:doughnutChart\b/.test(chartXml)) {
    kind = 'doughnut';
  } else if (/<c:scatterChart\b/.test(chartXml)) {
    kind = 'scatter';
  }

  const series: WorkbookPreviewChartSeries[] = [];
  const serRe = /<c:ser\b[\s\S]*?<\/c:ser>/g;
  let serMatch: RegExpExecArray | null;
  let seriesIdx = 1;
  while ((serMatch = serRe.exec(chartXml)) !== null) {
    const serXml = serMatch[0];
    const txBlock = /<c:tx>[\s\S]*?<\/c:tx>/.exec(serXml)?.[0] ?? '';
    const txRef = /<c:f>([\s\S]*?)<\/c:f>/.exec(txBlock)?.[1];
    const txLit = /<c:v>([\s\S]*?)<\/c:v>/.exec(txBlock)?.[1];
    let name = txLit ? decodeBasicXml(txLit).trim() : '';
    if (!name && txRef) {
      const vals = extractFormulaRangeValues(txRef, evaluator, fallbackSheet);
      if (vals[0] != null) name = String(vals[0]);
    }
    if (!name) name = `Series ${seriesIdx}`;

    const catBlock = /<c:cat>[\s\S]*?<\/c:cat>|<c:xVal>[\s\S]*?<\/c:xVal>/.exec(serXml)?.[0] ?? '';
    const catRef = /<c:f>([\s\S]*?)<\/c:f>/.exec(catBlock)?.[1];
    let categories = catRef
      ? extractFormulaRangeValues(catRef, evaluator, fallbackSheet).map((v) => (v == null ? '' : String(v)))
      : [];
    if (categories.length === 0) {
      categories = extractCacheValues(catBlock);
    }

    const valBlock = /<c:val>[\s\S]*?<\/c:val>|<c:yVal>[\s\S]*?<\/c:yVal>/.exec(serXml)?.[0] ?? '';
    const valRef = /<c:f>([\s\S]*?)<\/c:f>/.exec(valBlock)?.[1];
    let values = valRef
      ? extractFormulaRangeValues(valRef, evaluator, fallbackSheet).map((v) => {
          const n = typeof v === 'number' ? v : Number(v);
          return Number.isFinite(n) ? n : 0;
        })
      : [];
    if (values.length === 0) {
      values = extractCacheValues(valBlock).map((v) => {
        const n = Number(v);
        return Number.isFinite(n) ? n : 0;
      });
    }

    if (categories.length === 0 && values.length > 0) {
      categories = values.map((_, idx) => String(idx + 1));
    }

    if (values.length > 0) {
      series.push({ name, categories, values });
    }
    seriesIdx += 1;
  }

  return series.length > 0 ? { title, kind, series } : null;
}

const IMAGE_EXT_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
};

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function extractWorkbookMedia(
  bytes: Uint8Array,
  evaluator: ReturnType<typeof createWorkbookEvaluator>,
  sheetNames: string[]
): Promise<Map<string, { charts: WorkbookPreviewChart[]; images: WorkbookPreviewImage[] }>> {
  const result = new Map<string, { charts: WorkbookPreviewChart[]; images: WorkbookPreviewImage[] }>();
  try {
    const { unzipSync, strFromU8 } = await import('fflate');
    const files = unzipSync(bytes);
    const wbXmlBytes = files['xl/workbook.xml'];
    const wbRelsBytes = files['xl/_rels/workbook.xml.rels'];
    if (!wbXmlBytes || !wbRelsBytes) return result;

    const wbXml = strFromU8(wbXmlBytes);
    const wbRels = parseRelsMap(strFromU8(wbRelsBytes), 'xl');

    const sheetRe = /<sheet\b([^>]+?)\/?>/g;
    let sm: RegExpExecArray | null;
    while ((sm = sheetRe.exec(wbXml)) !== null) {
      const attrs = sm[1];
      const nameRaw = /\bname="([^"]+)"/.exec(attrs)?.[1];
      const rId = /\br:id="([^"]+)"/.exec(attrs)?.[1];
      if (!nameRaw || !rId) continue;
      const sheetName = decodeBasicXml(nameRaw);
      const sheetRel = wbRels.get(rId);
      if (!sheetRel) continue;

      const sheetFile = sheetRel.target;
      const sheetBase = sheetFile.split('/').slice(0, -1).join('/');
      const sheetFileName = sheetFile.split('/').pop() ?? '';
      const sheetRelsPath = `${sheetBase}/_rels/${sheetFileName}.rels`;
      const sheetRelsBytes = files[sheetRelsPath];
      if (!sheetRelsBytes) continue;

      const sheetRels = parseRelsMap(strFromU8(sheetRelsBytes), sheetBase);
      const charts: WorkbookPreviewChart[] = [];
      const images: WorkbookPreviewImage[] = [];

      for (const rel of sheetRels.values()) {
        if (!rel.type.endsWith('/drawing')) continue;
        const drawingPath = rel.target;
        const drawingBase = drawingPath.split('/').slice(0, -1).join('/');
        const drawingName = drawingPath.split('/').pop() ?? '';
        const drawingRelsBytes = files[`${drawingBase}/_rels/${drawingName}.rels`];
        if (!drawingRelsBytes) continue;

        const drawingRels = parseRelsMap(strFromU8(drawingRelsBytes), drawingBase);
        for (const dRel of drawingRels.values()) {
          if (dRel.type.endsWith('/chart') && files[dRel.target]) {
            const chart = parseChartXml(strFromU8(files[dRel.target]), evaluator, sheetName || sheetNames[0] || '');
            if (chart) charts.push(chart);
          } else if (dRel.type.endsWith('/image') && files[dRel.target]) {
            const mediaBytes = files[dRel.target];
            if (mediaBytes.byteLength <= 5_000_000) {
              const ext = dRel.target.split('.').pop()?.toLowerCase() ?? 'png';
              const mime = IMAGE_EXT_MIME[ext] ?? 'image/png';
              images.push({
                name: dRel.target.split('/').pop() ?? 'image',
                dataUrl: `data:${mime};base64,${uint8ToBase64(mediaBytes)}`,
              });
            }
          }
        }
      }

      if (charts.length > 0 || images.length > 0) {
        result.set(sheetName, { charts, images });
      }
    }
  } catch {
    // Non-fatal: cell grid still renders even if chart XML is malformed.
  }
  return result;
}

export async function parseWorkbookPreview(
  bytes: Uint8Array,
  limits: { maxRows?: number; maxColumns?: number; includeMedia?: boolean } = {}
): Promise<WorkbookPreview> {
  const maxRows = Math.max(1, limits.maxRows ?? PREVIEW_MAX_ROWS);
  const maxColumns = Math.max(1, limits.maxColumns ?? PREVIEW_MAX_COLUMNS);

  const imported: any = await import('exceljs');
  const ExcelJS = imported?.default ?? imported;
  const WorkbookCtor = ExcelJS?.Workbook ?? imported?.Workbook;
  if (typeof WorkbookCtor !== 'function') {
    throw new Error('The spreadsheet engine could not be loaded.');
  }

  let workbook = new WorkbookCtor();
  const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  try {
    await workbook.xlsx.load(arrayBuffer);
  } catch (error) {
    const stripped = await stripDrawings(bytes);
    if (!stripped) throw error;
    workbook = new WorkbookCtor();
    await workbook.xlsx.load(
      stripped.buffer.slice(stripped.byteOffset, stripped.byteOffset + stripped.byteLength)
    );
  }

  // Build formula evaluator inputs across all sheets so cross-sheet formulas resolve.
  const evalInputs: FormulaSheetInput[] = workbook.worksheets.map((ws: any) => ({
    name: String(ws.name ?? 'Sheet'),
    maxRow: Number(ws.actualRowCount) || 0,
    maxCol: Number(ws.actualColumnCount) || 0,
    getCell(row1: number, col1: number) {
      if (row1 < 1 || col1 < 1) return undefined;
      const cell = ws.getRow(row1)?.getCell(col1);
      if (!cell) return undefined;
      const raw = rawScalarFromCell(cell);
      if (raw.formula) {
        if (
          raw.cachedResult !== undefined &&
          raw.cachedResult !== null &&
          raw.cachedResult !== '' &&
          typeof raw.cachedResult !== 'object'
        ) {
          return { value: raw.cachedResult as ExcelScalar };
        }
        return { value: null, formula: raw.formula };
      }
      return { value: raw.value };
    },
  }));

  const evaluator = createWorkbookEvaluator(evalInputs);
  const sheetNames = workbook.worksheets.map((ws: any) => String(ws.name ?? 'Sheet'));
  const mediaBySheet =
    limits.includeMedia !== false
      ? await extractWorkbookMedia(bytes, evaluator, sheetNames)
      : new Map<string, { charts: WorkbookPreviewChart[]; images: WorkbookPreviewImage[] }>();

  const yieldToMain = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  let sliceStart = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const sheets: WorkbookPreviewSheet[] = [];
  for (const worksheet of workbook.worksheets as any[]) {
    const sheetName = String(worksheet.name ?? 'Sheet');
    const totalRows = Number(worksheet.actualRowCount) || 0;
    const totalColumns = Number(worksheet.actualColumnCount) || 0;
    const rowCount = Math.min(totalRows, maxRows);
    const columnCount = Math.min(totalColumns, maxColumns);
    const rows: WorkbookPreviewCell[][] = [];
    const formulaErrors: Array<{ cell: string; error: string }> = [];
    let hasFormulas = false;

    for (let rowIndex = 1; rowIndex <= rowCount; rowIndex++) {
      if (rowIndex % 25 === 0) {
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        if (now - sliceStart >= 12) {
          await yieldToMain();
          sliceStart = typeof performance !== 'undefined' ? performance.now() : Date.now();
        }
      }
      const row = worksheet.getRow(rowIndex);
      const cells: WorkbookPreviewCell[] = [];
      for (let columnIndex = 1; columnIndex <= columnCount; columnIndex++) {
        const cell = row.getCell(columnIndex);
        const rawInfo = rawScalarFromCell(cell);
        const numFmt = typeof cell?.numFmt === 'string' ? cell.numFmt : undefined;
        const isFormula = Boolean(rawInfo.formula || (cell?.value && typeof cell.value === 'object' && 'sharedFormula' in cell.value));
        if (isFormula) hasFormulas = true;

        let text = '';
        let numeric = false;
        let date = false;
        let formulaError: string | undefined;
        const formulaText = rawInfo.formula ? `=${rawInfo.formula}` : undefined;

        if (rawInfo.formula) {
          const cached = rawInfo.cachedResult;
          if (cached !== undefined && cached !== null && cached !== '') {
            if (typeof cached === 'object' && 'error' in (cached as Record<string, unknown>)) {
              formulaError = String((cached as { error: unknown }).error);
              text = formulaError;
            } else {
              text = displayText(cached, numFmt);
              numeric = typeof cached === 'number';
              date = cached instanceof Date;
              if (isErrorString(text)) formulaError = text;
            }
          } else {
            const evaluated = evaluator.evaluateCell(sheetName, rowIndex, columnIndex);
            if (isFormulaErrorValue(evaluated)) {
              formulaError = evaluated.code;
              text = evaluated.code;
            } else {
              text = displayText(evaluated, numFmt);
              numeric = typeof evaluated === 'number';
              date = evaluated instanceof Date;
            }
          }
        } else {
          const val = rawInfo.value;
          text = displayText(val, numFmt);
          numeric = typeof val === 'number';
          date = val instanceof Date;
          if (isErrorString(text)) formulaError = text;
        }

        if (formulaError) {
          formulaErrors.push({
            cell: `${columnLetters(columnIndex)}${rowIndex}`,
            error: formulaError,
          });
        }

        const align = cellAlign(cell);
        const vAlign = cellVAlign(cell);
        const bgColor =
          cell?.fill?.type === 'pattern' && cell?.fill?.pattern !== 'none'
            ? colorToHex(cell.fill.fgColor) ?? colorToHex(cell.fill.bgColor)
            : undefined;
        let textColor = colorToHex(cell?.font?.color);
        // Excel defaults font color to #000000 when unspecified/automatic.
        // Drop bare #000000 when there is no explicit cell fill so dark mode remains legible.
        if (!bgColor && textColor === '#000000' && !cell?.font?.color?.argb && !cell?.font?.color?.theme) {
          textColor = undefined;
        }
        const borderTop = cellBorderCss(cell?.border?.top);
        const borderBottom = cellBorderCss(cell?.border?.bottom);
        const borderLeft = cellBorderCss(cell?.border?.left);
        const borderRight = cellBorderCss(cell?.border?.right);
        const wrapText = cell?.alignment?.wrapText === true;

        cells.push({
          text,
          ...(formulaText ? { formulaText } : {}),
          ...(formulaError ? { formulaError } : {}),
          ...(cell?.font?.bold === true ? { bold: true } : {}),
          ...(cell?.font?.italic === true ? { italic: true } : {}),
          ...(cell?.font?.underline ? { underline: true } : {}),
          ...(cell?.font?.strike ? { strike: true } : {}),
          ...(align ? { align } : {}),
          ...(vAlign ? { vAlign } : {}),
          ...(wrapText ? { wrapText } : {}),
          ...(isFormula ? { formula: true } : {}),
          ...(date ? { date: true } : {}),
          ...(numeric ? { numeric: true } : {}),
          ...(bgColor ? { bgColor } : {}),
          ...(textColor ? { textColor } : {}),
          ...(borderTop ? { borderTop } : {}),
          ...(borderBottom ? { borderBottom } : {}),
          ...(borderLeft ? { borderLeft } : {}),
          ...(borderRight ? { borderRight } : {}),
        });
      }
      rows.push(cells);
    }

    for (const range of parseMergeRanges(worksheet?.model?.merges)) {
      const startRow = Math.max(1, range.startRow);
      const startCol = Math.max(1, range.startCol);
      if (range.startRow > rowCount || range.startCol > columnCount) continue;
      const endRow = Math.min(range.endRow, rowCount);
      const endCol = Math.min(range.endCol, columnCount);
      const anchor = rows[startRow - 1]?.[startCol - 1];
      if (!anchor) continue;
      const rowSpan = endRow - startRow + 1;
      const colSpan = endCol - startCol + 1;
      if (rowSpan > 1) anchor.rowSpan = rowSpan;
      if (colSpan > 1) anchor.colSpan = colSpan;
      for (let row = startRow; row <= endRow; row++) {
        for (let col = startCol; col <= endCol; col++) {
          if (row === startRow && col === startCol) continue;
          const covered = rows[row - 1]?.[col - 1];
          if (covered) covered.covered = true;
        }
      }
    }

    const tabColor = colorToHex(worksheet?.properties?.tabColor);
    const splits = frozenSplits(worksheet);
    const media = mediaBySheet.get(sheetName);
    sheets.push({
      name: sheetName,
      ...(tabColor ? { tabColor } : {}),
      rows,
      truncated: totalRows > rowCount || totalColumns > columnCount,
      hasFormulas,
      formulaErrors,
      columnWidths: Array.from({ length: columnCount }, (_, index) =>
        columnWidthPixels(worksheet, index + 1, rows)
      ),
      totalRows,
      totalColumns,
      frozenRows: Math.min(splits.rows, rowCount),
      frozenColumns: Math.min(splits.cols, columnCount),
      charts: media?.charts ?? [],
      images: media?.images ?? [],
    });
  }

  return { sheets };
}

const WORKBOOK_TEXT_MAX_CHARS = 60_000;
const WORKBOOK_TEXT_MAX_ROWS = 200;

interface WorkbookTextResult {
  text: string;
  sheetCount: number;
  truncated: boolean;
}

/** Flattens a workbook into sheet-by-sheet TSV so a model can read it. */
export async function extractWorkbookText(
  bytes: Uint8Array,
  options: { maxChars?: number; maxRows?: number; maxColumns?: number } = {}
): Promise<WorkbookTextResult> {
  const maxChars = Math.max(500, options.maxChars ?? WORKBOOK_TEXT_MAX_CHARS);
  const preview = await parseWorkbookPreview(bytes, {
    maxRows: options.maxRows ?? WORKBOOK_TEXT_MAX_ROWS,
    maxColumns: options.maxColumns ?? PREVIEW_MAX_COLUMNS,
    includeMedia: false,
  });

  const blocks: string[] = [];
  let used = 0;
  let truncated = false;

  sheetLoop: for (const sheet of preview.sheets) {
    let block = `## ${sheet.name} (${sheet.totalRows} row${sheet.totalRows === 1 ? '' : 's'} × ${sheet.totalColumns} column${sheet.totalColumns === 1 ? '' : 's'})`;
    for (const row of sheet.rows) {
      const cells = row.map((cell) => cell.text.replace(TSV_BREAKS_RE, ' '));
      while (cells.length > 0 && !cells[cells.length - 1]) cells.pop();
      if (cells.length === 0) continue;
      const line = `\n${cells.join('\t')}`;
      if (used + block.length + line.length > maxChars) {
        blocks.push(block);
        truncated = true;
        break sheetLoop;
      }
      block += line;
    }
    if (sheet.formulaErrors.length > 0) {
      const errSummary = sheet.formulaErrors
        .slice(0, 8)
        .map((e) => `${e.cell}=${e.error}`)
        .join(', ');
      block += `\n[Formula errors on ${sheet.name}: ${errSummary}]`;
    }
    blocks.push(block);
    used += block.length + 1;
    if (sheet.truncated) truncated = true;
  }

  const body = blocks.join('\n\n').trim();
  if (!body) return { text: '', sheetCount: preview.sheets.length, truncated };

  const header = `[Excel workbook, ${preview.sheets.length} sheet${preview.sheets.length === 1 ? '' : 's'}` +
    `${truncated ? ', truncated' : ''}]`;
  return { text: `${header}\n${body}`, sheetCount: preview.sheets.length, truncated };
}
