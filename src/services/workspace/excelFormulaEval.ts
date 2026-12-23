/**
 * Lightweight, cycle-safe Excel formula evaluator for workbook previews.
 *
 * Evaluates uncached formulas written by XlsxWriter/openpyxl so the preview and
 * text extractor display computed numbers and surface broken formulas.
 */

export type ExcelScalar = number | string | boolean | Date | null;

export class ExcelFormulaError {
  constructor(public readonly code: string) {}
  toString(): string {
    return this.code;
  }
}

export type EvalResult = ExcelScalar | ExcelFormulaError;

export interface FormulaSheetInput {
  name: string;
  maxRow: number;
  maxCol: number;
  getCell: (row1: number, col1: number) => { value: ExcelScalar; formula?: string } | undefined;
}

interface RangeRef {
  kind: 'range';
  sheet: string;
  startRow: number;
  startCol: number;
  endRow: number;
  endCol: number;
}

type EvalArg = EvalResult | RangeRef;

const MAX_RANGE_CELLS = 200_000;

const ERROR_CODES = new Set([
  '#DIV/0!',
  '#REF!',
  '#VALUE!',
  '#NAME?',
  '#N/A',
  '#NUM!',
  '#NULL!',
  '#CIRC!',
]);

export function isFormulaErrorValue(value: unknown): value is ExcelFormulaError {
  return value instanceof ExcelFormulaError;
}

export function isErrorString(value: unknown): boolean {
  return typeof value === 'string' && ERROR_CODES.has(value.trim().toUpperCase());
}

export function parseA1Cell(ref: string): { row: number; col: number } | null {
  const m = /^\$?([A-Za-z]{1,3})\$?(\d+)$/.exec(ref.trim());
  if (!m) return null;
  let col = 0;
  for (const ch of m[1].toUpperCase()) {
    col = col * 26 + (ch.charCodeAt(0) - 64);
  }
  const row = Number(m[2]);
  if (!Number.isFinite(row) || row < 1 || col < 1) return null;
  return { row, col };
}

function parseColOnly(ref: string): number | null {
  const m = /^\$?([A-Za-z]{1,3})$/.exec(ref.trim());
  if (!m) return null;
  let col = 0;
  for (const ch of m[1].toUpperCase()) {
    col = col * 26 + (ch.charCodeAt(0) - 64);
  }
  return col >= 1 ? col : null;
}

type Token =
  | { type: 'num'; value: number }
  | { type: 'str'; value: string }
  | { type: 'bool'; value: boolean }
  | { type: 'err'; value: string }
  | { type: 'ref'; value: string }
  | { type: 'ident'; value: string }
  | { type: 'op'; value: string }
  | { type: 'lparen' }
  | { type: 'rparen' }
  | { type: 'comma' }
  | { type: 'colon' };

function tokenize(formula: string): Token[] {
  const src = formula.startsWith('=') ? formula.slice(1).trim() : formula.trim();
  const tokens: Token[] = [];
  let i = 0;

  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    if (ch === '"') {
      let s = '';
      i += 1;
      while (i < src.length) {
        if (src[i] === '"') {
          if (src[i + 1] === '"') {
            s += '"';
            i += 2;
          } else {
            i += 1;
            break;
          }
        } else {
          s += src[i++];
        }
      }
      tokens.push({ type: 'str', value: s });
      continue;
    }

    if (ch === "'") {
      // Quoted sheet name, e.g. 'Sales Data'!A1 or 'Sales Data'!A1:B10
      let sheet = "'";
      i += 1;
      while (i < src.length) {
        if (src[i] === "'") {
          sheet += "'";
          i += 1;
          if (src[i] === "'") {
            sheet += "'";
            i += 1;
            continue;
          }
          break;
        }
        sheet += src[i++];
      }
      if (src[i] === '!') {
        i += 1;
        let rest = '';
        while (i < src.length && /[A-Za-z0-9_$:]/.test(src[i])) {
          rest += src[i++];
        }
        // Split range colon if captured inside rest
        const colonIdx = rest.indexOf(':');
        if (colonIdx !== -1) {
          tokens.push({ type: 'ref', value: `${sheet}!${rest.slice(0, colonIdx)}` });
          tokens.push({ type: 'colon' });
          tokens.push({ type: 'ref', value: rest.slice(colonIdx + 1) });
        } else {
          tokens.push({ type: 'ref', value: `${sheet}!${rest}` });
        }
        continue;
      }
      tokens.push({ type: 'err', value: '#REF!' });
      continue;
    }

    if (ch === '#') {
      const m = /^#[A-Z0-9/]+[!?]?/i.exec(src.slice(i));
      if (m) {
        tokens.push({ type: 'err', value: m[0].toUpperCase() });
        i += m[0].length;
        continue;
      }
    }

    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      const m = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(i));
      if (m) {
        tokens.push({ type: 'num', value: Number(m[0]) });
        i += m[0].length;
        continue;
      }
    }

    if (ch === '(') {
      tokens.push({ type: 'lparen' });
      i += 1;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'rparen' });
      i += 1;
      continue;
    }
    if (ch === ',') {
      tokens.push({ type: 'comma' });
      i += 1;
      continue;
    }
    if (ch === ':') {
      tokens.push({ type: 'colon' });
      i += 1;
      continue;
    }

    const two = src.slice(i, i + 2);
    if (two === '<>' || two === '<=' || two === '>=') {
      tokens.push({ type: 'op', value: two });
      i += 2;
      continue;
    }
    if ('+-*/^&=<>%'.includes(ch)) {
      tokens.push({ type: 'op', value: ch });
      i += 1;
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      const m = /^[A-Za-z0-9_.!$]+/.exec(src.slice(i));
      if (m) {
        const word = m[0];
        i += word.length;
        // Peek for '(' -> function identifier
        let peek = i;
        while (peek < src.length && /\s/.test(src[peek])) peek += 1;
        if (src[peek] === '(') {
          tokens.push({ type: 'ident', value: word.toUpperCase() });
        } else if (word.toUpperCase() === 'TRUE') {
          tokens.push({ type: 'bool', value: true });
        } else if (word.toUpperCase() === 'FALSE') {
          tokens.push({ type: 'bool', value: false });
        } else {
          tokens.push({ type: 'ref', value: word });
        }
        continue;
      }
    }

    throw new ExcelFormulaError('#VALUE!');
  }

  return tokens;
}

const EXCEL_EPOCH_MS = Date.UTC(1899, 11, 30);
const MS_PER_DAY = 86_400_000;

function toExcelSerial(d: Date): number {
  return (d.getTime() - EXCEL_EPOCH_MS) / MS_PER_DAY;
}

function fromExcelSerial(serial: number): Date {
  return new Date(Math.round(EXCEL_EPOCH_MS + serial * MS_PER_DAY));
}

function toNumber(v: EvalResult): number | ExcelFormulaError {
  if (v instanceof ExcelFormulaError) return v;
  if (v === null || v === '') return 0;
  if (typeof v === 'number') return Number.isFinite(v) ? v : new ExcelFormulaError('#NUM!');
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof Date) return toExcelSerial(v);
  if (typeof v === 'string') {
    if (isErrorString(v)) return new ExcelFormulaError(v.toUpperCase());
    const trimmed = v.trim();
    if (!trimmed) return 0;
    const cleaned = trimmed.replace(/[$,]/g, '');
    const n = Number(cleaned);
    if (Number.isFinite(n)) return n;
    return new ExcelFormulaError('#VALUE!');
  }
  return new ExcelFormulaError('#VALUE!');
}

function toStrictNumber(v: EvalResult): number | null {
  if (v instanceof ExcelFormulaError) return null;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (v instanceof Date) return toExcelSerial(v);
  return null;
}

function toStringVal(v: EvalResult): string | ExcelFormulaError {
  if (v instanceof ExcelFormulaError) return v;
  if (v === null) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  return String(v);
}

function toBool(v: EvalResult): boolean | ExcelFormulaError {
  if (v instanceof ExcelFormulaError) return v;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (v === null || v === '') return false;
  if (typeof v === 'string') {
    const up = v.trim().toUpperCase();
    if (up === 'TRUE') return true;
    if (up === 'FALSE') return false;
  }
  return new ExcelFormulaError('#VALUE!');
}

function compareValues(a: EvalResult, b: EvalResult): number | ExcelFormulaError {
  if (a instanceof ExcelFormulaError) return a;
  if (b instanceof ExcelFormulaError) return b;
  const na = a === null ? 0 : a instanceof Date ? toExcelSerial(a) : typeof a === 'boolean' ? (a ? 1 : 0) : a;
  const nb = b === null ? 0 : b instanceof Date ? toExcelSerial(b) : typeof b === 'boolean' ? (b ? 1 : 0) : b;

  if (typeof na === 'number' && typeof nb === 'number') {
    return na < nb ? -1 : na > nb ? 1 : 0;
  }
  if (typeof na === 'string' && typeof nb === 'string') {
    const la = na.toLowerCase();
    const lb = nb.toLowerCase();
    return la < lb ? -1 : la > lb ? 1 : 0;
  }
  // Excel ordering: numbers < strings < booleans
  const rank = (x: unknown) => (typeof x === 'number' ? 0 : typeof x === 'string' ? 1 : 2);
  if (rank(a ?? 0) !== rank(b ?? 0)) {
    return rank(a ?? 0) - rank(b ?? 0);
  }
  return 0;
}

function wildcardToRegex(pattern: string): RegExp {
  let rx = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '~' && i + 1 < pattern.length) {
      rx += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    } else if (ch === '*') {
      rx += '.*';
    } else if (ch === '?') {
      rx += '.';
    } else {
      rx += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  rx += '$';
  return new RegExp(rx, 'i');
}

function matchesCriteria(cellVal: EvalResult, rawCriteria: EvalResult): boolean {
  if (cellVal instanceof ExcelFormulaError) {
    return rawCriteria instanceof ExcelFormulaError
      ? cellVal.code === rawCriteria.code
      : typeof rawCriteria === 'string' && cellVal.code === rawCriteria.toUpperCase();
  }
  if (rawCriteria === null || rawCriteria === '') {
    return cellVal === null || cellVal === '';
  }
  if (typeof rawCriteria === 'number' || typeof rawCriteria === 'boolean' || rawCriteria instanceof Date) {
    return compareValues(cellVal, rawCriteria) === 0;
  }
  const critStr = String(rawCriteria);
  const opMatch = /^(<>|<=|>=|<|>|=)(.*)$/.exec(critStr);
  if (opMatch) {
    const op = opMatch[1];
    const rhsRaw = opMatch[2];
    const rhsNum = rhsRaw !== '' && Number.isFinite(Number(rhsRaw)) ? Number(rhsRaw) : rhsRaw;
    if (op === '=' && rhsRaw === '') return cellVal === null || cellVal === '';
    if (op === '<>' && rhsRaw === '') return cellVal !== null && cellVal !== '';
    const cmp = compareValues(cellVal, rhsNum);
    if (cmp instanceof ExcelFormulaError) return false;
    switch (op) {
      case '=': return cmp === 0;
      case '<>': return cmp !== 0;
      case '<': return cmp < 0;
      case '<=': return cmp <= 0;
      case '>': return cmp > 0;
      case '>=': return cmp >= 0;
    }
  }
  if (critStr.includes('*') || critStr.includes('?')) {
    const str = cellVal === null ? '' : String(cellVal);
    return wildcardToRegex(critStr).test(str);
  }
  const numCrit = critStr.trim() !== '' && Number.isFinite(Number(critStr)) ? Number(critStr) : critStr;
  return compareValues(cellVal, numCrit) === 0;
}

function isRangeRef(x: unknown): x is RangeRef {
  return Boolean(x && typeof x === 'object' && (x as RangeRef).kind === 'range');
}

export function createWorkbookEvaluator(sheets: readonly FormulaSheetInput[]) {
  const sheetByLower = new Map<string, FormulaSheetInput>();
  for (const s of sheets) {
    sheetByLower.set(s.name.toLowerCase(), s);
  }

  const cache = new Map<string, EvalResult>();
  const visiting = new Set<string>();

  function resolveSheet(name: string): FormulaSheetInput | null {
    return sheetByLower.get(name.toLowerCase()) ?? null;
  }

  function evalCell(sheetName: string, row1: number, col1: number): EvalResult {
    const sheet = resolveSheet(sheetName);
    if (!sheet) return new ExcelFormulaError('#REF!');
    const key = `${sheet.name}\0${row1}\0${col1}`;
    if (cache.has(key)) return cache.get(key)!;
    if (visiting.has(key)) return new ExcelFormulaError('#CIRC!');

    const cell = sheet.getCell(row1, col1);
    if (!cell) {
      cache.set(key, null);
      return null;
    }
    if (!cell.formula) {
      const val = cell.value ?? null;
      if (typeof val === 'string' && isErrorString(val)) {
        const err = new ExcelFormulaError(val.toUpperCase());
        cache.set(key, err);
        return err;
      }
      cache.set(key, val);
      return val;
    }

    visiting.add(key);
    let result: EvalResult;
    try {
      const tokens = tokenize(cell.formula);
      result = evalTokens(tokens, sheet.name);
    } catch (e) {
      result = e instanceof ExcelFormulaError ? e : new ExcelFormulaError('#VALUE!');
    } finally {
      visiting.delete(key);
    }
    cache.set(key, result);
    return result;
  }

  function parseRefString(
    raw: string,
    currentSheet: string
  ): { sheet: string; cell?: { row: number; col: number }; colOnly?: number; rowOnly?: number } | null {
    let sheetName = currentSheet;
    let coord = raw;
    const bang = raw.indexOf('!');
    if (bang !== -1) {
      sheetName = raw.slice(0, bang).trim();
      if (sheetName.startsWith("'") && sheetName.endsWith("'")) {
        sheetName = sheetName.slice(1, -1).replace(/''/g, "'");
      }
      coord = raw.slice(bang + 1).trim();
    }
    const a1 = parseA1Cell(coord);
    if (a1) return { sheet: sheetName, cell: a1 };
    const colOnly = parseColOnly(coord);
    if (colOnly !== null) return { sheet: sheetName, colOnly };
    const rowMatch = /^\$?(\d+)$/.exec(coord);
    if (rowMatch) return { sheet: sheetName, rowOnly: Number(rowMatch[1]) };
    return null;
  }

  function capRange(range: RangeRef): RangeRef | ExcelFormulaError {
    const cellCount = (range.endRow - range.startRow + 1) * (range.endCol - range.startCol + 1);
    if (cellCount > MAX_RANGE_CELLS) {
      return new ExcelFormulaError('#NUM!');
    }
    return range;
  }

  function buildRange(leftRaw: string, rightRaw: string, currentSheet: string): RangeRef | ExcelFormulaError {
    const left = parseRefString(leftRaw, currentSheet);
    const right = parseRefString(rightRaw, left?.sheet ?? currentSheet);
    if (!left || !right) return new ExcelFormulaError('#REF!');
    const targetSheet = resolveSheet(left.sheet);
    if (!targetSheet) return new ExcelFormulaError('#REF!');

    if (left.cell && right.cell) {
      return capRange({
        kind: 'range',
        sheet: targetSheet.name,
        startRow: Math.min(left.cell.row, right.cell.row),
        startCol: Math.min(left.cell.col, right.cell.col),
        endRow: Math.max(left.cell.row, right.cell.row),
        endCol: Math.max(left.cell.col, right.cell.col),
      });
    }
    if (left.colOnly !== undefined && right.colOnly !== undefined) {
      return capRange({
        kind: 'range',
        sheet: targetSheet.name,
        startRow: 1,
        startCol: Math.min(left.colOnly, right.colOnly),
        endRow: Math.max(1, targetSheet.maxRow),
        endCol: Math.max(left.colOnly, right.colOnly),
      });
    }
    if (left.rowOnly !== undefined && right.rowOnly !== undefined) {
      return capRange({
        kind: 'range',
        sheet: targetSheet.name,
        startRow: Math.min(left.rowOnly, right.rowOnly),
        startCol: 1,
        endRow: Math.max(left.rowOnly, right.rowOnly),
        endCol: Math.max(1, targetSheet.maxCol),
      });
    }
    return new ExcelFormulaError('#REF!');
  }

  function flattenNumeric(args: readonly EvalArg[]): { nums: number[]; error?: ExcelFormulaError } {
    const nums: number[] = [];
    for (const arg of args) {
      if (isRangeRef(arg)) {
        for (let r = arg.startRow; r <= arg.endRow; r++) {
          for (let c = arg.startCol; c <= arg.endCol; c++) {
            const v = evalCell(arg.sheet, r, c);
            if (v instanceof ExcelFormulaError) return { nums, error: v };
            const n = toStrictNumber(v);
            if (n !== null) nums.push(n);
          }
        }
      } else {
        if (arg instanceof ExcelFormulaError) return { nums, error: arg };
        const n = toNumber(arg);
        if (n instanceof ExcelFormulaError) return { nums, error: n };
        nums.push(n);
      }
    }
    return { nums };
  }

  function flattenScalars(args: readonly EvalArg[]): EvalResult[] {
    const out: EvalResult[] = [];
    for (const arg of args) {
      if (isRangeRef(arg)) {
        for (let r = arg.startRow; r <= arg.endRow; r++) {
          for (let c = arg.startCol; c <= arg.endCol; c++) {
            out.push(evalCell(arg.sheet, r, c));
          }
        }
      } else {
        out.push(arg);
      }
    }
    return out;
  }

  function asMatrix(arg: EvalArg): EvalResult[][] {
    if (isRangeRef(arg)) {
      const matrix: EvalResult[][] = [];
      for (let r = arg.startRow; r <= arg.endRow; r++) {
        const row: EvalResult[] = [];
        for (let c = arg.startCol; c <= arg.endCol; c++) {
          row.push(evalCell(arg.sheet, r, c));
        }
        matrix.push(row);
      }
      return matrix;
    }
    return [[arg]];
  }

  function toScalar(arg: EvalArg | undefined): EvalResult {
    if (arg === undefined) return null;
    if (isRangeRef(arg)) {
      return evalCell(arg.sheet, arg.startRow, arg.startCol);
    }
    return arg;
  }

  function callFunction(name: string, args: EvalArg[], currentSheet: string): EvalArg {
    const scalarArgs = () => args.map(toScalar);

    switch (name) {
      case 'SUM': {
        const { nums, error } = flattenNumeric(args);
        if (error) return error;
        return nums.reduce((a, b) => a + b, 0);
      }
      case 'AVERAGE': {
        const { nums, error } = flattenNumeric(args);
        if (error) return error;
        if (nums.length === 0) return new ExcelFormulaError('#DIV/0!');
        return nums.reduce((a, b) => a + b, 0) / nums.length;
      }
      case 'AVERAGEA': {
        const vals = flattenScalars(args);
        let sum = 0;
        let count = 0;
        for (const v of vals) {
          if (v instanceof ExcelFormulaError) return v;
          if (v === null) continue;
          if (typeof v === 'number') { sum += v; count++; }
          else if (typeof v === 'boolean') { sum += v ? 1 : 0; count++; }
          else if (typeof v === 'string') { count++; }
        }
        if (count === 0) return new ExcelFormulaError('#DIV/0!');
        return sum / count;
      }
      case 'MIN': {
        const { nums, error } = flattenNumeric(args);
        if (error) return error;
        if (nums.length === 0) return 0;
        let min = nums[0];
        for (let i = 1; i < nums.length; i++) {
          if (nums[i] < min) min = nums[i];
        }
        return min;
      }
      case 'MAX': {
        const { nums, error } = flattenNumeric(args);
        if (error) return error;
        if (nums.length === 0) return 0;
        let max = nums[0];
        for (let i = 1; i < nums.length; i++) {
          if (nums[i] > max) max = nums[i];
        }
        return max;
      }
      case 'MEDIAN': {
        const { nums, error } = flattenNumeric(args);
        if (error) return error;
        if (nums.length === 0) return new ExcelFormulaError('#NUM!');
        nums.sort((a, b) => a - b);
        const mid = Math.floor(nums.length / 2);
        return nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
      }
      case 'PRODUCT': {
        const { nums, error } = flattenNumeric(args);
        if (error) return error;
        return nums.length === 0 ? 0 : nums.reduce((a, b) => a * b, 1);
      }
      case 'COUNT': {
        let count = 0;
        for (const arg of args) {
          if (isRangeRef(arg)) {
            for (let r = arg.startRow; r <= arg.endRow; r++) {
              for (let c = arg.startCol; c <= arg.endCol; c++) {
                const v = evalCell(arg.sheet, r, c);
                if (typeof v === 'number' || v instanceof Date) count++;
              }
            }
          } else if (typeof arg === 'number' || arg instanceof Date) {
            count++;
          }
        }
        return count;
      }
      case 'COUNTA': {
        let count = 0;
        for (const v of flattenScalars(args)) {
          if (v !== null && v !== '') count++;
        }
        return count;
      }
      case 'COUNTBLANK': {
        let count = 0;
        for (const v of flattenScalars(args)) {
          if (v === null || v === '') count++;
        }
        return count;
      }
      case 'STDEV':
      case 'STDEV.S':
      case 'STDEV.P':
      case 'VAR':
      case 'VAR.S':
      case 'VAR.P': {
        const { nums, error } = flattenNumeric(args);
        if (error) return error;
        const isPop = name.endsWith('.P');
        if (nums.length < (isPop ? 1 : 2)) return new ExcelFormulaError('#DIV/0!');
        const mean = nums.reduce((a, b) => a + b, 0) / nums.length;
        const ss = nums.reduce((acc, x) => acc + (x - mean) ** 2, 0);
        const variance = ss / (isPop ? nums.length : nums.length - 1);
        return name.startsWith('VAR') ? variance : Math.sqrt(variance);
      }
      case 'SUMPRODUCT': {
        if (args.length === 0) return new ExcelFormulaError('#VALUE!');
        const matrices = args.map(asMatrix);
        const rows = matrices[0].length;
        const cols = matrices[0][0]?.length ?? 0;
        for (const m of matrices) {
          if (m.length !== rows || (m[0]?.length ?? 0) !== cols) {
            return new ExcelFormulaError('#VALUE!');
          }
        }
        let sum = 0;
        for (let r = 0; r < rows; r++) {
          for (let c = 0; c < cols; c++) {
            let prod = 1;
            for (const m of matrices) {
              const v = m[r][c];
              if (v instanceof ExcelFormulaError) return v;
              const n = typeof v === 'number' ? v : typeof v === 'boolean' ? (v ? 1 : 0) : 0;
              prod *= n;
            }
            sum += prod;
          }
        }
        return sum;
      }
      case 'IF': {
        const cond = toBool(toScalar(args[0]));
        if (cond instanceof ExcelFormulaError) return cond;
        if (cond) return args[1] !== undefined ? toScalar(args[1]) : true;
        return args[2] !== undefined ? toScalar(args[2]) : false;
      }
      case 'IFS': {
        for (let i = 0; i + 1 < args.length; i += 2) {
          const cond = toBool(toScalar(args[i]));
          if (cond instanceof ExcelFormulaError) return cond;
          if (cond) return toScalar(args[i + 1]);
        }
        return new ExcelFormulaError('#N/A');
      }
      case 'IFERROR': {
        const val = toScalar(args[0]);
        return val instanceof ExcelFormulaError ? toScalar(args[1]) : val;
      }
      case 'IFNA': {
        const val = toScalar(args[0]);
        return val instanceof ExcelFormulaError && val.code === '#N/A' ? toScalar(args[1]) : val;
      }
      case 'AND': {
        for (const v of flattenScalars(args)) {
          if (v === null) continue;
          const b = toBool(v);
          if (b instanceof ExcelFormulaError) return b;
          if (!b) return false;
        }
        return true;
      }
      case 'OR': {
        for (const v of flattenScalars(args)) {
          if (v === null) continue;
          const b = toBool(v);
          if (b instanceof ExcelFormulaError) return b;
          if (b) return true;
        }
        return false;
      }
      case 'XOR': {
        let parity = false;
        for (const v of flattenScalars(args)) {
          if (v === null) continue;
          const b = toBool(v);
          if (b instanceof ExcelFormulaError) return b;
          if (b) parity = !parity;
        }
        return parity;
      }
      case 'NOT': {
        const b = toBool(toScalar(args[0]));
        return b instanceof ExcelFormulaError ? b : !b;
      }
      case 'ISBLANK': return toScalar(args[0]) === null || toScalar(args[0]) === '';
      case 'ISNUMBER': {
        const v = toScalar(args[0]);
        return typeof v === 'number' || v instanceof Date;
      }
      case 'ISTEXT': return typeof toScalar(args[0]) === 'string';
      case 'ISERROR': return toScalar(args[0]) instanceof ExcelFormulaError;
      case 'ISNA': {
        const v = toScalar(args[0]);
        return v instanceof ExcelFormulaError && v.code === '#N/A';
      }
      case 'COUNTIF': {
        const range = args[0];
        const crit = toScalar(args[1]);
        if (!isRangeRef(range)) return matchesCriteria(toScalar(range), crit) ? 1 : 0;
        let count = 0;
        for (let r = range.startRow; r <= range.endRow; r++) {
          for (let c = range.startCol; c <= range.endCol; c++) {
            if (matchesCriteria(evalCell(range.sheet, r, c), crit)) count++;
          }
        }
        return count;
      }
      case 'SUMIF':
      case 'AVERAGEIF': {
        const critRange = args[0];
        const crit = toScalar(args[1]);
        const sumRange = args[2] ?? critRange;
        if (!isRangeRef(critRange) || !isRangeRef(sumRange)) {
          return new ExcelFormulaError('#VALUE!');
        }
        const rows = critRange.endRow - critRange.startRow + 1;
        const cols = critRange.endCol - critRange.startCol + 1;
        let sum = 0;
        let count = 0;
        for (let dr = 0; dr < rows; dr++) {
          for (let dc = 0; dc < cols; dc++) {
            const cv = evalCell(critRange.sheet, critRange.startRow + dr, critRange.startCol + dc);
            if (!matchesCriteria(cv, crit)) continue;
            const sv = evalCell(sumRange.sheet, sumRange.startRow + dr, sumRange.startCol + dc);
            if (sv instanceof ExcelFormulaError) return sv;
            const n = toStrictNumber(sv);
            if (n !== null) {
              sum += n;
              count++;
            }
          }
        }
        if (name === 'AVERAGEIF') return count === 0 ? new ExcelFormulaError('#DIV/0!') : sum / count;
        return sum;
      }
      case 'COUNTIFS':
      case 'SUMIFS':
      case 'AVERAGEIFS': {
        const hasTarget = name !== 'COUNTIFS';
        const targetRange = hasTarget ? args[0] : undefined;
        const startIdx = hasTarget ? 1 : 0;
        if (hasTarget && !isRangeRef(targetRange)) return new ExcelFormulaError('#VALUE!');
        const pairs: Array<{ range: RangeRef; crit: EvalResult }> = [];
        for (let i = startIdx; i + 1 < args.length; i += 2) {
          const rng = args[i];
          if (!isRangeRef(rng)) return new ExcelFormulaError('#VALUE!');
          pairs.push({ range: rng, crit: toScalar(args[i + 1]) });
        }
        if (pairs.length === 0) return new ExcelFormulaError('#VALUE!');
        const base = targetRange && isRangeRef(targetRange) ? targetRange : pairs[0].range;
        const rows = base.endRow - base.startRow + 1;
        const cols = base.endCol - base.startCol + 1;
        for (const p of pairs) {
          if (p.range.endRow - p.range.startRow + 1 !== rows || p.range.endCol - p.range.startCol + 1 !== cols) {
            return new ExcelFormulaError('#VALUE!');
          }
        }
        let sum = 0;
        let count = 0;
        for (let dr = 0; dr < rows; dr++) {
          for (let dc = 0; dc < cols; dc++) {
            let ok = true;
            for (const p of pairs) {
              const cv = evalCell(p.range.sheet, p.range.startRow + dr, p.range.startCol + dc);
              if (!matchesCriteria(cv, p.crit)) {
                ok = false;
                break;
              }
            }
            if (!ok) continue;
            if (!hasTarget) {
              count++;
            } else if (isRangeRef(targetRange)) {
              const sv = evalCell(targetRange.sheet, targetRange.startRow + dr, targetRange.startCol + dc);
              if (sv instanceof ExcelFormulaError) return sv;
              const n = toStrictNumber(sv);
              if (n !== null) {
                sum += n;
                count++;
              }
            }
          }
        }
        if (name === 'COUNTIFS') return count;
        if (name === 'AVERAGEIFS') return count === 0 ? new ExcelFormulaError('#DIV/0!') : sum / count;
        return sum;
      }
      case 'ABS': {
        const n = toNumber(toScalar(args[0]));
        return n instanceof ExcelFormulaError ? n : Math.abs(n);
      }
      case 'ROUND':
      case 'ROUNDUP':
      case 'ROUNDDOWN': {
        const [n, d] = scalarArgs().map(toNumber);
        if (n instanceof ExcelFormulaError) return n;
        if (d instanceof ExcelFormulaError) return d;
        const digits = Math.trunc(d);
        const factor = 10 ** digits;
        if (!Number.isFinite(factor) || factor === 0) return 0;
        if (name === 'ROUND') {
          return Math.sign(n) * Math.round(Math.abs(n) * factor) / factor;
        }
        if (name === 'ROUNDUP') {
          return Math.sign(n) * Math.ceil(Math.abs(n) * factor) / factor;
        }
        return Math.sign(n) * Math.floor(Math.abs(n) * factor) / factor;
      }
      case 'INT': {
        const n = toNumber(toScalar(args[0]));
        return n instanceof ExcelFormulaError ? n : Math.floor(n);
      }
      case 'TRUNC': {
        const n = toNumber(toScalar(args[0]));
        return n instanceof ExcelFormulaError ? n : Math.trunc(n);
      }
      case 'SIGN': {
        const n = toNumber(toScalar(args[0]));
        return n instanceof ExcelFormulaError ? n : Math.sign(n);
      }
      case 'MOD': {
        const [a, b] = scalarArgs().map(toNumber);
        if (a instanceof ExcelFormulaError) return a;
        if (b instanceof ExcelFormulaError) return b;
        if (b === 0) return new ExcelFormulaError('#DIV/0!');
        return a - b * Math.floor(a / b);
      }
      case 'POWER': {
        const [a, b] = scalarArgs().map(toNumber);
        if (a instanceof ExcelFormulaError) return a;
        if (b instanceof ExcelFormulaError) return b;
        const r = a ** b;
        return Number.isFinite(r) ? r : new ExcelFormulaError('#NUM!');
      }
      case 'SQRT': {
        const n = toNumber(toScalar(args[0]));
        if (n instanceof ExcelFormulaError) return n;
        return n < 0 ? new ExcelFormulaError('#NUM!') : Math.sqrt(n);
      }
      case 'EXP': {
        const n = toNumber(toScalar(args[0]));
        return n instanceof ExcelFormulaError ? n : Math.exp(n);
      }
      case 'LN': {
        const n = toNumber(toScalar(args[0]));
        if (n instanceof ExcelFormulaError) return n;
        return n <= 0 ? new ExcelFormulaError('#NUM!') : Math.log(n);
      }
      case 'LOG10': {
        const n = toNumber(toScalar(args[0]));
        if (n instanceof ExcelFormulaError) return n;
        return n <= 0 ? new ExcelFormulaError('#NUM!') : Math.log10(n);
      }
      case 'LOG': {
        const n = toNumber(toScalar(args[0]));
        const base = args[1] !== undefined ? toNumber(toScalar(args[1])) : 10;
        if (n instanceof ExcelFormulaError) return n;
        if (base instanceof ExcelFormulaError) return base;
        if (n <= 0 || base <= 0 || base === 1) return new ExcelFormulaError('#NUM!');
        return Math.log(n) / Math.log(base);
      }
      case 'CEILING': {
        const n = toNumber(toScalar(args[0]));
        const sig = args[1] !== undefined ? toNumber(toScalar(args[1])) : 1;
        if (n instanceof ExcelFormulaError) return n;
        if (sig instanceof ExcelFormulaError) return sig;
        if (sig === 0) return 0;
        return Math.ceil(n / sig) * sig;
      }
      case 'FLOOR': {
        const n = toNumber(toScalar(args[0]));
        const sig = args[1] !== undefined ? toNumber(toScalar(args[1])) : 1;
        if (n instanceof ExcelFormulaError) return n;
        if (sig instanceof ExcelFormulaError) return sig;
        if (sig === 0) return new ExcelFormulaError('#DIV/0!');
        return Math.floor(n / sig) * sig;
      }
      case 'INDEX': {
        const mat = asMatrix(args[0]);
        const rowArg = toNumber(toScalar(args[1]));
        const colArg = args[2] !== undefined ? toNumber(toScalar(args[2])) : 1;
        if (rowArg instanceof ExcelFormulaError) return rowArg;
        if (colArg instanceof ExcelFormulaError) return colArg;
        const r = Math.trunc(rowArg);
        const c = Math.trunc(colArg);
        if (r === 0 && mat.length === 1) {
          return mat[0][c - 1] ?? new ExcelFormulaError('#REF!');
        }
        if (c === 0 && (mat[0]?.length ?? 0) === 1) {
          return mat[r - 1]?.[0] ?? new ExcelFormulaError('#REF!');
        }
        if (r < 1 || c < 1 || r > mat.length || c > (mat[0]?.length ?? 0)) {
          return new ExcelFormulaError('#REF!');
        }
        return mat[r - 1][c - 1];
      }
      case 'MATCH': {
        const lookup = toScalar(args[0]);
        if (lookup instanceof ExcelFormulaError) return lookup;
        const vec = flattenScalars([args[1]]);
        const matchType = args[2] !== undefined ? toNumber(toScalar(args[2])) : 1;
        if (matchType instanceof ExcelFormulaError) return matchType;
        if (matchType === 0) {
          const isWild = typeof lookup === 'string' && (lookup.includes('*') || lookup.includes('?'));
          const rx = isWild ? wildcardToRegex(lookup) : null;
          for (let i = 0; i < vec.length; i++) {
            const v = vec[i];
            if (rx && typeof v === 'string' && rx.test(v)) return i + 1;
            if (!rx && compareValues(v, lookup) === 0) return i + 1;
          }
          return new ExcelFormulaError('#N/A');
        }
        let bestIdx = -1;
        for (let i = 0; i < vec.length; i++) {
          const cmp = compareValues(vec[i], lookup);
          if (cmp instanceof ExcelFormulaError) continue;
          if (matchType > 0 && cmp <= 0) bestIdx = i;
          else if (matchType < 0 && cmp >= 0) bestIdx = i;
          else break;
        }
        return bestIdx >= 0 ? bestIdx + 1 : new ExcelFormulaError('#N/A');
      }
      case 'VLOOKUP': {
        const lookup = toScalar(args[0]);
        if (lookup instanceof ExcelFormulaError) return lookup;
        const mat = asMatrix(args[1]);
        const colIdx = toNumber(toScalar(args[2]));
        if (colIdx instanceof ExcelFormulaError) return colIdx;
        const c = Math.trunc(colIdx);
        if (c < 1 || c > (mat[0]?.length ?? 0)) return new ExcelFormulaError('#REF!');
        const approx = args[3] !== undefined ? toBool(toScalar(args[3])) : true;
        if (approx instanceof ExcelFormulaError) return approx;
        if (!approx) {
          for (const row of mat) {
            if (compareValues(row[0], lookup) === 0) return row[c - 1];
          }
          return new ExcelFormulaError('#N/A');
        }
        let bestRow: EvalResult[] | null = null;
        for (const row of mat) {
          const cmp = compareValues(row[0], lookup);
          if (cmp instanceof ExcelFormulaError) continue;
          if (cmp <= 0) bestRow = row;
          else break;
        }
        return bestRow ? bestRow[c - 1] : new ExcelFormulaError('#N/A');
      }
      case 'HLOOKUP': {
        const lookup = toScalar(args[0]);
        if (lookup instanceof ExcelFormulaError) return lookup;
        const mat = asMatrix(args[1]);
        const rowIdx = toNumber(toScalar(args[2]));
        if (rowIdx instanceof ExcelFormulaError) return rowIdx;
        const r = Math.trunc(rowIdx);
        if (r < 1 || r > mat.length) return new ExcelFormulaError('#REF!');
        const approx = args[3] !== undefined ? toBool(toScalar(args[3])) : true;
        if (approx instanceof ExcelFormulaError) return approx;
        const header = mat[0] ?? [];
        if (!approx) {
          const idx = header.findIndex((cell) => compareValues(cell, lookup) === 0);
          return idx >= 0 ? mat[r - 1][idx] : new ExcelFormulaError('#N/A');
        }
        let bestCol = -1;
        for (let c = 0; c < header.length; c++) {
          const cmp = compareValues(header[c], lookup);
          if (cmp instanceof ExcelFormulaError) continue;
          if (cmp <= 0) bestCol = c;
          else break;
        }
        return bestCol >= 0 ? mat[r - 1][bestCol] : new ExcelFormulaError('#N/A');
      }
      case 'CHOOSE': {
        const idx = toNumber(toScalar(args[0]));
        if (idx instanceof ExcelFormulaError) return idx;
        const n = Math.trunc(idx);
        if (n < 1 || n >= args.length) return new ExcelFormulaError('#VALUE!');
        return toScalar(args[n]);
      }
      case 'ROWS': {
        if (isRangeRef(args[0])) return args[0].endRow - args[0].startRow + 1;
        return 1;
      }
      case 'COLUMNS': {
        if (isRangeRef(args[0])) return args[0].endCol - args[0].startCol + 1;
        return 1;
      }
      case 'ROW': {
        if (args[0] === undefined) return 1;
        if (isRangeRef(args[0])) return args[0].startRow;
        return 1;
      }
      case 'COLUMN': {
        if (args[0] === undefined) return 1;
        if (isRangeRef(args[0])) return args[0].startCol;
        return 1;
      }
      case 'CONCAT':
      case 'CONCATENATE': {
        const parts: string[] = [];
        for (const v of flattenScalars(args)) {
          const s = toStringVal(v);
          if (s instanceof ExcelFormulaError) return s;
          parts.push(s);
        }
        return parts.join('');
      }
      case 'TEXTJOIN': {
        const delim = toStringVal(toScalar(args[0]));
        const ignoreEmpty = toBool(toScalar(args[1]));
        if (delim instanceof ExcelFormulaError) return delim;
        if (ignoreEmpty instanceof ExcelFormulaError) return ignoreEmpty;
        const parts: string[] = [];
        for (const v of flattenScalars(args.slice(2))) {
          const s = toStringVal(v);
          if (s instanceof ExcelFormulaError) return s;
          if (ignoreEmpty && s === '') continue;
          parts.push(s);
        }
        return parts.join(delim);
      }
      case 'LEFT': {
        const s = toStringVal(toScalar(args[0]));
        if (s instanceof ExcelFormulaError) return s;
        const n = args[1] !== undefined ? toNumber(toScalar(args[1])) : 1;
        if (n instanceof ExcelFormulaError) return n;
        return s.slice(0, Math.max(0, Math.trunc(n)));
      }
      case 'RIGHT': {
        const s = toStringVal(toScalar(args[0]));
        if (s instanceof ExcelFormulaError) return s;
        const n = args[1] !== undefined ? toNumber(toScalar(args[1])) : 1;
        if (n instanceof ExcelFormulaError) return n;
        const len = Math.max(0, Math.trunc(n));
        return len === 0 ? '' : s.slice(-len);
      }
      case 'MID': {
        const s = toStringVal(toScalar(args[0]));
        const start = toNumber(toScalar(args[1]));
        const len = toNumber(toScalar(args[2]));
        if (s instanceof ExcelFormulaError) return s;
        if (start instanceof ExcelFormulaError) return start;
        if (len instanceof ExcelFormulaError) return len;
        if (start < 1 || len < 0) return new ExcelFormulaError('#VALUE!');
        return s.slice(Math.trunc(start) - 1, Math.trunc(start) - 1 + Math.trunc(len));
      }
      case 'LEN': {
        const s = toStringVal(toScalar(args[0]));
        return s instanceof ExcelFormulaError ? s : s.length;
      }
      case 'TRIM': {
        const s = toStringVal(toScalar(args[0]));
        return s instanceof ExcelFormulaError ? s : s.trim().replace(/\s+/g, ' ');
      }
      case 'UPPER': {
        const s = toStringVal(toScalar(args[0]));
        return s instanceof ExcelFormulaError ? s : s.toUpperCase();
      }
      case 'LOWER': {
        const s = toStringVal(toScalar(args[0]));
        return s instanceof ExcelFormulaError ? s : s.toLowerCase();
      }
      case 'PROPER': {
        const s = toStringVal(toScalar(args[0]));
        return s instanceof ExcelFormulaError
          ? s
          : s.replace(/\w\S*/g, (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
      }
      case 'FIND':
      case 'SEARCH': {
        const needle = toStringVal(toScalar(args[0]));
        const hay = toStringVal(toScalar(args[1]));
        const start = args[2] !== undefined ? toNumber(toScalar(args[2])) : 1;
        if (needle instanceof ExcelFormulaError) return needle;
        if (hay instanceof ExcelFormulaError) return hay;
        if (start instanceof ExcelFormulaError) return start;
        if (start < 1) return new ExcelFormulaError('#VALUE!');
        const idx = name === 'FIND'
          ? hay.indexOf(needle, Math.trunc(start) - 1)
          : hay.toLowerCase().indexOf(needle.toLowerCase(), Math.trunc(start) - 1);
        return idx >= 0 ? idx + 1 : new ExcelFormulaError('#VALUE!');
      }
      case 'SUBSTITUTE': {
        const text = toStringVal(toScalar(args[0]));
        const oldStr = toStringVal(toScalar(args[1]));
        const newStr = toStringVal(toScalar(args[2]));
        if (text instanceof ExcelFormulaError) return text;
        if (oldStr instanceof ExcelFormulaError) return oldStr;
        if (newStr instanceof ExcelFormulaError) return newStr;
        if (!oldStr) return text;
        if (args[3] === undefined) return text.split(oldStr).join(newStr);
        const inst = toNumber(toScalar(args[3]));
        if (inst instanceof ExcelFormulaError) return inst;
        const target = Math.trunc(inst);
        if (target < 1) return new ExcelFormulaError('#VALUE!');
        let count = 0;
        let out = '';
        let pos = 0;
        while (true) {
          const hit = text.indexOf(oldStr, pos);
          if (hit === -1) {
            out += text.slice(pos);
            break;
          }
          count++;
          if (count === target) {
            out += text.slice(pos, hit) + newStr + text.slice(hit + oldStr.length);
            break;
          }
          out += text.slice(pos, hit + oldStr.length);
          pos = hit + oldStr.length;
        }
        return out;
      }
      case 'VALUE': {
        const n = toNumber(toScalar(args[0]));
        return n;
      }
      case 'TEXT': {
        const val = toScalar(args[0]);
        const fmt = toStringVal(toScalar(args[1]));
        if (val instanceof ExcelFormulaError) return val;
        if (fmt instanceof ExcelFormulaError) return fmt;
        if (val instanceof Date) return val.toISOString().slice(0, 10);
        if (typeof val === 'number') {
          if (fmt.includes('%')) return `${(val * 100).toFixed(1)}%`;
          return String(val);
        }
        return String(val ?? '');
      }
      case 'TODAY': {
        const now = new Date();
        return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
      }
      case 'NOW': return new Date();
      case 'DATE': {
        const [y, m, d] = scalarArgs().map(toNumber);
        if (y instanceof ExcelFormulaError) return y;
        if (m instanceof ExcelFormulaError) return m;
        if (d instanceof ExcelFormulaError) return d;
        return new Date(Date.UTC(Math.trunc(y), Math.trunc(m) - 1, Math.trunc(d)));
      }
      case 'YEAR':
      case 'MONTH':
      case 'DAY': {
        const v = toScalar(args[0]);
        if (v instanceof ExcelFormulaError) return v;
        const dt = v instanceof Date ? v : typeof v === 'number' ? fromExcelSerial(v) : new Date(String(v));
        if (Number.isNaN(dt.getTime())) return new ExcelFormulaError('#VALUE!');
        if (name === 'YEAR') return dt.getUTCFullYear();
        if (name === 'MONTH') return dt.getUTCMonth() + 1;
        return dt.getUTCDate();
      }
      case 'EOMONTH':
      case 'EDATE': {
        const v = toScalar(args[0]);
        const months = toNumber(toScalar(args[1]));
        if (v instanceof ExcelFormulaError) return v;
        if (months instanceof ExcelFormulaError) return months;
        const dt = v instanceof Date ? v : typeof v === 'number' ? fromExcelSerial(v) : new Date(String(v));
        if (Number.isNaN(dt.getTime())) return new ExcelFormulaError('#VALUE!');
        const m = Math.trunc(months);
        if (name === 'EOMONTH') {
          return new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + m + 1, 0));
        }
        return new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + m, dt.getUTCDate()));
      }
      case 'PMT': {
        const rate = toNumber(toScalar(args[0]));
        const nper = toNumber(toScalar(args[1]));
        const pv = toNumber(toScalar(args[2]));
        const fv = args[3] !== undefined ? toNumber(toScalar(args[3])) : 0;
        const type = args[4] !== undefined ? toNumber(toScalar(args[4])) : 0;
        if (rate instanceof ExcelFormulaError) return rate;
        if (nper instanceof ExcelFormulaError) return nper;
        if (pv instanceof ExcelFormulaError) return pv;
        if (fv instanceof ExcelFormulaError) return fv;
        if (type instanceof ExcelFormulaError) return type;
        if (nper === 0) return new ExcelFormulaError('#NUM!');
        if (rate === 0) return -(pv + fv) / nper;
        const pvif = (1 + rate) ** nper;
        const pmt = (rate / (pvif - 1)) * -(pv * pvif + fv);
        return type !== 0 ? pmt / (1 + rate) : pmt;
      }
      case 'FV': {
        const rate = toNumber(toScalar(args[0]));
        const nper = toNumber(toScalar(args[1]));
        const pmt = toNumber(toScalar(args[2]));
        const pv = args[3] !== undefined ? toNumber(toScalar(args[3])) : 0;
        const type = args[4] !== undefined ? toNumber(toScalar(args[4])) : 0;
        if (rate instanceof ExcelFormulaError) return rate;
        if (nper instanceof ExcelFormulaError) return nper;
        if (pmt instanceof ExcelFormulaError) return pmt;
        if (pv instanceof ExcelFormulaError) return pv;
        if (type instanceof ExcelFormulaError) return type;
        if (rate === 0) return -(pv + pmt * nper);
        const factor = (1 + rate) ** nper;
        return -(pv * factor + pmt * (1 + rate * (type ? 1 : 0)) * ((factor - 1) / rate));
      }
      case 'PV': {
        const rate = toNumber(toScalar(args[0]));
        const nper = toNumber(toScalar(args[1]));
        const pmt = toNumber(toScalar(args[2]));
        const fv = args[3] !== undefined ? toNumber(toScalar(args[3])) : 0;
        const type = args[4] !== undefined ? toNumber(toScalar(args[4])) : 0;
        if (rate instanceof ExcelFormulaError) return rate;
        if (nper instanceof ExcelFormulaError) return nper;
        if (pmt instanceof ExcelFormulaError) return pmt;
        if (fv instanceof ExcelFormulaError) return fv;
        if (type instanceof ExcelFormulaError) return type;
        if (rate === 0) return -(fv + pmt * nper);
        const factor = (1 + rate) ** nper;
        return -(fv + pmt * (1 + rate * (type ? 1 : 0)) * ((factor - 1) / rate)) / factor;
      }
      case 'NPV': {
        const rate = toNumber(toScalar(args[0]));
        if (rate instanceof ExcelFormulaError) return rate;
        if (rate <= -1) return new ExcelFormulaError('#DIV/0!');
        const { nums, error } = flattenNumeric(args.slice(1));
        if (error) return error;
        let npv = 0;
        for (let i = 0; i < nums.length; i++) {
          npv += nums[i] / (1 + rate) ** (i + 1);
        }
        return npv;
      }
      case 'IRR': {
        const { nums, error } = flattenNumeric([args[0]]);
        if (error) return error;
        let guess = args[1] !== undefined ? toNumber(toScalar(args[1])) : 0.1;
        if (guess instanceof ExcelFormulaError) return guess;
        for (let iter = 0; iter < 50; iter++) {
          let f = 0;
          let df = 0;
          for (let i = 0; i < nums.length; i++) {
            const denom = (1 + guess) ** i;
            if (denom === 0) break;
            f += nums[i] / denom;
            if (i > 0) df -= (i * nums[i]) / ((1 + guess) ** (i + 1));
          }
          if (Math.abs(f) < 1e-7) return guess;
          if (df === 0) break;
          guess -= f / df;
          if (!Number.isFinite(guess) || guess <= -1) return new ExcelFormulaError('#NUM!');
        }
        return new ExcelFormulaError('#NUM!');
      }
      default: {
        // Keep currentSheet referenced so unused param lint stays clean if future functions use it.
        void currentSheet;
        return new ExcelFormulaError('#NAME?');
      }
    }
  }

  function evalTokens(tokens: Token[], currentSheet: string): EvalResult {
    let pos = 0;

    const peek = () => tokens[pos];
    const consume = () => tokens[pos++];

    function parseCmp(): EvalArg {
      let left = parseConcat();
      while (peek()?.type === 'op' && ['=', '<>', '<', '<=', '>', '>='].includes((peek() as { value: string }).value)) {
        const op = (consume() as { value: string }).value;
        const right = parseConcat();
        const a = toScalar(left);
        const b = toScalar(right);
        const cmp = compareValues(a, b);
        if (cmp instanceof ExcelFormulaError) {
          left = cmp;
        } else {
          switch (op) {
            case '=': left = cmp === 0; break;
            case '<>': left = cmp !== 0; break;
            case '<': left = cmp < 0; break;
            case '<=': left = cmp <= 0; break;
            case '>': left = cmp > 0; break;
            case '>=': left = cmp >= 0; break;
          }
        }
      }
      return left;
    }

    function parseConcat(): EvalArg {
      let left = parseAdd();
      while (peek()?.type === 'op' && (peek() as { value: string }).value === '&') {
        consume();
        const right = parseAdd();
        const a = toStringVal(toScalar(left));
        const b = toStringVal(toScalar(right));
        left = a instanceof ExcelFormulaError ? a : b instanceof ExcelFormulaError ? b : `${a}${b}`;
      }
      return left;
    }

    function parseAdd(): EvalArg {
      let left = parseMul();
      while (peek()?.type === 'op' && ((peek() as { value: string }).value === '+' || (peek() as { value: string }).value === '-')) {
        const op = (consume() as { value: string }).value;
        const right = parseMul();
        const a = toNumber(toScalar(left));
        const b = toNumber(toScalar(right));
        if (a instanceof ExcelFormulaError) left = a;
        else if (b instanceof ExcelFormulaError) left = b;
        else left = op === '+' ? a + b : a - b;
      }
      return left;
    }

    function parseMul(): EvalArg {
      let left = parsePow();
      while (peek()?.type === 'op' && ((peek() as { value: string }).value === '*' || (peek() as { value: string }).value === '/')) {
        const op = (consume() as { value: string }).value;
        const right = parsePow();
        const a = toNumber(toScalar(left));
        const b = toNumber(toScalar(right));
        if (a instanceof ExcelFormulaError) left = a;
        else if (b instanceof ExcelFormulaError) left = b;
        else if (op === '*') left = a * b;
        else left = b === 0 ? new ExcelFormulaError('#DIV/0!') : a / b;
      }
      return left;
    }

    function parsePow(): EvalArg {
      let left = parseUnary();
      while (peek()?.type === 'op' && (peek() as { value: string }).value === '^') {
        consume();
        const right = parseUnary();
        const a = toNumber(toScalar(left));
        const b = toNumber(toScalar(right));
        if (a instanceof ExcelFormulaError) left = a;
        else if (b instanceof ExcelFormulaError) left = b;
        else {
          const res = a ** b;
          left = Number.isFinite(res) ? res : new ExcelFormulaError('#NUM!');
        }
      }
      return left;
    }

    function parseUnary(): EvalArg {
      if (peek()?.type === 'op' && ((peek() as { value: string }).value === '+' || (peek() as { value: string }).value === '-')) {
        const op = (consume() as { value: string }).value;
        const inner = parseUnary();
        if (op === '+') return toNumber(toScalar(inner));
        const n = toNumber(toScalar(inner));
        return n instanceof ExcelFormulaError ? n : -n;
      }
      return parsePostfix();
    }

    function parsePostfix(): EvalArg {
      let val = parsePrimary();
      while (peek()?.type === 'op' && (peek() as { value: string }).value === '%') {
        consume();
        const n = toNumber(toScalar(val));
        val = n instanceof ExcelFormulaError ? n : n / 100;
      }
      return val;
    }

    function parsePrimary(): EvalArg {
      const tok = peek();
      if (!tok) return new ExcelFormulaError('#VALUE!');

      if (tok.type === 'num') { consume(); return tok.value; }
      if (tok.type === 'str') { consume(); return tok.value; }
      if (tok.type === 'bool') { consume(); return tok.value; }
      if (tok.type === 'err') { consume(); return new ExcelFormulaError(tok.value); }

      if (tok.type === 'lparen') {
        consume();
        const inner = parseCmp();
        if (peek()?.type === 'rparen') consume();
        return inner;
      }

      if (tok.type === 'ident') {
        consume();
        if (peek()?.type !== 'lparen') return new ExcelFormulaError('#NAME?');
        consume(); // '('
        const args: EvalArg[] = [];
        if (peek()?.type !== 'rparen') {
          while (true) {
            if (peek()?.type === 'comma') {
              args.push(null);
            } else {
              args.push(parseCmp());
            }
            if (peek()?.type === 'comma') {
              consume();
              continue;
            }
            break;
          }
        }
        if (peek()?.type === 'rparen') consume();
        return callFunction(tok.value, args, currentSheet);
      }

      if (tok.type === 'ref') {
        consume();
        if (peek()?.type === 'colon') {
          consume();
          const next = peek();
          if (next?.type !== 'ref') return new ExcelFormulaError('#REF!');
          consume();
          return buildRange(tok.value, next.value, currentSheet);
        }
        const parsed = parseRefString(tok.value, currentSheet);
        if (!parsed?.cell) return new ExcelFormulaError('#NAME?');
        return evalCell(parsed.sheet, parsed.cell.row, parsed.cell.col);
      }

      return new ExcelFormulaError('#VALUE!');
    }

    if (tokens.length === 0) return '';
    return toScalar(parseCmp());
  }

  return {
    evaluateCell: evalCell,
    evaluateRange(sheetName: string, startRow: number, startCol: number, endRow: number, endCol: number): EvalResult[] {
      const out: EvalResult[] = [];
      for (let r = startRow; r <= endRow; r++) {
        for (let c = startCol; c <= endCol; c++) {
          out.push(evalCell(sheetName, r, c));
        }
      }
      return out;
    },
  };
}
