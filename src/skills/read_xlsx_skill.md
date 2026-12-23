# Excel Workbooks Skill

Write ONE `.py` script via `write_file` and run it via `run_command` (`python build_workbook.py`). Never load chat-only skills (`charts_diagrams`, `math_diagrams`) for `.xlsx`.

## 1. Engine & Pitfalls

Pre-installed (do NOT `pip install` or check): `xlsxwriter`, `openpyxl`, `matplotlib`, `pillow`.
- **New workbooks:** `xlsxwriter.Workbook(out_path, {'nan_inf_to_errors': True})`.
- **Edit existing `.xlsx`:** `openpyxl.load_workbook(path, data_only=False)` (never save after `data_only=True` — strips formulas).

| Never | Always |
|---|---|
| Hardcoded `'=SUM(I2:I51)'` | Derive refs from 0-based constants via `xl_rowcol_to_cell(r,c)` & `xl_range(r1,c1,r2,c2)` |
| 1-based rows in `chart.add_series` | `add_series` is **0-based** `[sheet, first_row, first_col, last_row, last_col]` |
| `bg_color` without `font_color` | Pair every `bg_color` with explicit `font_color` (`#0F172A` light / `#FFFFFF` dark) |
| Unconditional `set_column` after `autofit()` | `ws.autofit()`, then bump only cols where `ws.col_info[c].width < min_chars * 7.5` |
| `XLOOKUP`, `FILTER`, `UNIQUE`, `SORT`, `LET`, `LAMBDA`, `SEQUENCE`, `XMATCH` | Classic only: `INDEX/MATCH`, `SUMIF(S)`, `COUNTIF(S)`, `AVERAGEIF(S)`, `SUMPRODUCT`, `IFERROR` |
| Unquoted spaced sheet names | `f"=SUM('{sheet}'!{rng})"` |
| Multi-series pie/doughnut or overlapping charts | Use column/bar/line for multi-series; anchor at `col = last_col + 2` or `row = TOTAL_ROW + 2` |
| `#RRGGBB` in `openpyxl` | `XlsxWriter`: `'#1E3A5F'`; `openpyxl`: `'1E3A5F'` (no `#`) and **1-based** `ws.cell(1,1)` |

## 2. Blueprint (`XlsxWriter`)

```python
import re, zipfile, xlsxwriter, openpyxl
from xlsxwriter.utility import xl_rowcol_to_cell, xl_range

wb = xlsxwriter.Workbook(out_path, {'nan_inf_to_errors': True})
base = {'valign': 'vcenter', 'border': 1, 'border_color': '#E2E8F0', 'font_color': '#0F172A'}
tot = {'bold': True, 'bg_color': '#E2E8F0', 'font_color': '#0F172A', 'valign': 'vcenter', 'top': 1, 'bottom': 6}
NF_INT, NF_MONEY, NF_PCT = '#,##0;(#,##0);"-"', '$#,##0.00;($#,##0.00);"-"', '0.0%'
F = {
    'title': wb.add_format({'bold': True, 'font_size': 14, 'font_color': '#0F172A'}),
    'hdr': wb.add_format({'bold': True, 'bg_color': '#1E3A5F', 'font_color': '#FFFFFF', 'align': 'center', 'valign': 'vcenter', 'text_wrap': True, 'border': 1, 'border_color': '#CBD5E1'}),
    'tot_lbl': wb.add_format(tot), 'tot_int': wb.add_format({**tot, 'num_format': NF_INT}),
    'tot_money': wb.add_format({**tot, 'num_format': NF_MONEY}), 'tot_pct': wb.add_format({**tot, 'num_format': NF_PCT}),
}
for i, bg in enumerate(('#FFFFFF', '#F8FAFC')):
    F[f'txt_{i}'] = wb.add_format({**base, 'bg_color': bg})
    F[f'int_{i}'] = wb.add_format({**base, 'bg_color': bg, 'num_format': NF_INT})
    F[f'money_{i}'] = wb.add_format({**base, 'bg_color': bg, 'num_format': NF_MONEY})
    F[f'pct_{i}'] = wb.add_format({**base, 'bg_color': bg, 'num_format': NF_PCT})
    F[f'date_{i}'] = wb.add_format({**base, 'bg_color': bg, 'num_format': 'yyyy-mm-dd', 'align': 'center'})

HEADER_ROW, DATA_START = 0, 1
DATA_END = DATA_START + len(rows) - 1
TOTAL_ROW = DATA_END + 1
# Formula: f"=SUM({xl_range(DATA_START, COL_REV, DATA_END, COL_REV)})"
# Cross-sheet: f"=SUMIFS('{DATA_TAB}'!{rev_rng}, '{DATA_TAB}'!{reg_rng}, {xl_rowcol_to_cell(r, 0)})"
# Chart (0-based): chart.add_series({'name': ['Summary', HDR, VAL], 'categories': ['Summary', START, CAT, END, CAT], 'values': ['Summary', START, VAL, END, VAL]})

def finalize_sheet(ws, last_row, last_col, min_widths=None):
    ws.freeze_panes(1, 0); ws.autofilter(0, 0, last_row, last_col); ws.set_row(0, 26)
    ws.set_landscape(); ws.fit_to_pages(1, 0); ws.repeat_rows(0); ws.autofit()
    for c, min_chars in (min_widths or {}).items():
        if (ws.col_info[c].width if c in ws.col_info else 0) < min_chars * 7.5:
            ws.set_column(c, c, min_chars)
```

- **`Summary` tab first:** KPI table + `SUMIFS`/`COUNTIFS`/`AVERAGEIFS` + 1–2 native charts clear of cells (`insert_chart(row, col, chart, {'x_scale': 1.2, 'y_scale': 1.15})`).
- **`Data` tab:** live row formulas (`=Units*Price`, `=IFERROR(Profit/Revenue,0)`), explicit `num_format`, `Totals` at `TOTAL_ROW`.
- **Multi-sheet models:** add `Review` tab (`=IF(ABS(A-B)<0.01,"OK","MISMATCH")`). Use `"Nirmala UI"` + row height `>=24` for Bangla/CJK.

## 3. Verify & Deliver

1. After `wb.close()`:
   ```python
   BANNED = re.compile(r'\b(XLOOKUP|FILTER|UNIQUE|SORT|LET|LAMBDA|SEQUENCE|XMATCH)\s*\(', re.I)
   BAD_ERR = ('#REF!', '#DIV/0!', '#VALUE!', '#NAME?', '#N/A', '#NUM!')
   chk = openpyxl.load_workbook(out_path, data_only=False); formulas = 0
   for s in chk.sheetnames:
       sws = chk[s]; assert sws.max_row >= 2 and sws.max_column >= 1, f'Empty sheet: {s}'
       for row in sws.iter_rows(values_only=True):
           for v in row:
               if isinstance(v, str) and v.startswith('='):
                   formulas += 1
                   assert not BANNED.search(v), f'Banned 365 fn in {s}: {v}'
                   assert not any(e in v for e in BAD_ERR), f'Error literal in {s}: {v}'
                   assert v.count('(') == v.count(')'), f'Unbalanced parens in {s}: {v}'
   with zipfile.ZipFile(out_path) as zf:
       charts = [n for n in zf.namelist() if n.startswith('xl/charts/chart')]
   assert formulas > 0, 'No live formulas!'
   print(f'VERIFIED {out_path}: sheets={chk.sheetnames}, formulas={formulas}, charts={len(charts)}')
   ```
   Cross-check formula totals against raw Python totals.
2. Do **not** call `read_file("out.xlsx")` (it rejects binary files); rely on the in-script check above and optionally `preview_file("out.xlsx")`.
3. Deliver with `[filename.xlsx](workspace://path/to/filename.xlsx)`.
