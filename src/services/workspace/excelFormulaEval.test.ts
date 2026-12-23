import { describe, expect, it } from 'vitest';
import {
  createWorkbookEvaluator,
  ExcelFormulaError,
  type FormulaSheetInput,
} from './excelFormulaEval';

function gridSheet(name: string, rows: Array<Array<string | number | boolean | null>>): FormulaSheetInput {
  return {
    name,
    maxRow: rows.length,
    maxCol: rows.reduce((m, r) => Math.max(m, r.length), 0),
    getCell(row1, col1) {
      const raw = rows[row1 - 1]?.[col1 - 1] ?? null;
      if (typeof raw === 'string' && raw.startsWith('=')) {
        return { value: null, formula: raw.slice(1) };
      }
      return { value: raw };
    },
  };
}

describe('excelFormulaEval', () => {
  it('evaluates arithmetic, SUM, AVERAGE, IFERROR, and cross-sheet SUMIFS', () => {
    const tx = gridSheet('Sales Data', [
      ['Region', 'Units', 'Price', 'Revenue'],
      ['North', 4, 10, '=B2*C2'],
      ['South', 6, 15, '=B3*C3'],
      ['North', 2, 25, '=B4*C4'],
      ['Total', '=SUM(B2:B4)', '', '=SUM(D2:D4)'],
    ]);
    const summary = gridSheet('Summary', [
      ['North Rev', "=SUMIFS('Sales Data'!D2:D4, 'Sales Data'!A2:A4, \"North\")"],
      ['Avg Units', "=AVERAGE('Sales Data'!B2:B4)"],
      ['Safe Div', '=IFERROR(10/0, 0)'],
      ['Lookup', "=INDEX('Sales Data'!C2:C4, MATCH(\"South\", 'Sales Data'!A2:A4, 0))"],
    ]);

    const ev = createWorkbookEvaluator([tx, summary]);
    expect(ev.evaluateCell('Sales Data', 2, 4)).toBe(40);
    expect(ev.evaluateCell('Sales Data', 5, 2)).toBe(12);
    expect(ev.evaluateCell('Sales Data', 5, 4)).toBe(180);
    expect(ev.evaluateCell('Summary', 1, 2)).toBe(90);
    expect(ev.evaluateCell('Summary', 2, 2)).toBe(4);
    expect(ev.evaluateCell('Summary', 3, 2)).toBe(0);
    expect(ev.evaluateCell('Summary', 4, 2)).toBe(15);
  });

  it('detects circular references, division by zero, and unknown functions', () => {
    const sheet = gridSheet('Sheet1', [
      ['=B1', '=A1'],
      ['=1/0', '=XLOOKUP(1, A1:A2, B1:B2)'],
    ]);
    const ev = createWorkbookEvaluator([sheet]);
    expect(ev.evaluateCell('Sheet1', 1, 1)).toEqual(new ExcelFormulaError('#CIRC!'));
    expect(ev.evaluateCell('Sheet1', 2, 1)).toEqual(new ExcelFormulaError('#DIV/0!'));
    expect(ev.evaluateCell('Sheet1', 2, 2)).toEqual(new ExcelFormulaError('#NAME?'));
  });

  it('evaluates MIN/MAX over large ranges without call-stack overflow and caps oversized ranges', () => {
    const largeSheet: FormulaSheetInput = {
      name: 'Large',
      maxRow: 100_000,
      maxCol: 3,
      getCell(row1, col1) {
        if (col1 === 1 && row1 <= 100_000) {
          return { value: row1 };
        }
        if (row1 === 1 && col1 === 2) {
          return { value: null, formula: 'MIN(A1:A100000)' };
        }
        if (row1 === 2 && col1 === 2) {
          return { value: null, formula: 'MAX(A1:A100000)' };
        }
        if (row1 === 3 && col1 === 2) {
          return { value: null, formula: 'SUM(A1:Z100000)' };
        }
        return { value: null };
      },
    };
    const ev = createWorkbookEvaluator([largeSheet]);
    expect(ev.evaluateCell('Large', 1, 2)).toBe(1);
    expect(ev.evaluateCell('Large', 2, 2)).toBe(100_000);
    expect(ev.evaluateCell('Large', 3, 2)).toEqual(new ExcelFormulaError('#NUM!'));
  });
});
