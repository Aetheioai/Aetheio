# Word Documents Skill

Write ONE `.py` script via `write_file` and run it via `run_command` (`python build_doc.py`). Never load chat-only skills (`charts_diagrams`, `math_diagrams`) for `.docx`, and use native editable Word equations (OMML) — never PNG math.

## 1. Pre-Installed & Pitfalls

Pre-installed (do NOT `pip install` or check): `python-docx`, `latex2mathml`, `mathml2omml`, `matplotlib`, `pillow`, `lxml`.

| Never | Always |
|---|---|
| `"\frac{a}{b}"` / `"\theta"` | Raw strings: `r"\frac{a}{b}"`, `r"$\theta=0.5$"` |
| `f'<m:oMath>{omml}</m:oMath>'` | `mathml2omml.convert(...)` returns `<m:oMath>` — wrap display as `<m:oMathPara {M_NS}>{omml}</m:oMathPara>`; inline injects `{M_NS}` into outer tag |
| `RGBColor('#1E3A5F')` / `w:fill="#F8FAFC"` | `RGBColor(0x1E,0x3A,0x5F)`; NO `#` in OOXML (`w:fill="F8FAFC"`) |
| `cell.add_paragraph(...)` on new cell | Write into `cell.paragraphs[0]` |
| Only `cell.width` | Set both `table.columns[c].width` and `cell.width` + `w:tblLayout w:type="fixed"` |
| `doc.add_paragraph("**bold** and $\\alpha$")` | Route prose/bullets/cells through `add_rich_runs(...)` |
| `plt.show()` / shared global `plt` | `fig, ax = plt.subplots(...)`, `fig.savefig(..., dpi=300, bbox_inches='tight', facecolor='white')`, `plt.close(fig)` |
| Word `TOC` fields | Contents summary table for reports `>= 3` pages |

## 2. Archetypes
- **Report/Proposal/Guide (`>=3 pp`):** Cover block + Contents table + `different_first_page_header_footer=True` + `Heading 1/2/3` (`keep_with_next`) + styled tables + callouts + 300 DPI charts.
- **Paper/Derivation:** `Georgia`/`Segoe UI`, `#1E293B` body (`10.5pt`, `1.15`), clean-ruled tables, native OMML, References.
- **Resume/Memo/One-Pager:** `0.65"` margins, header banner, no cover.

## 3. Helpers

```python
import re, zipfile, docx, latex2mathml.converter, mathml2omml
from lxml import etree
from docx.shared import Inches, Pt, RGBColor
from docx.enum.text import WD_ALIGN_PARAGRAPH, WD_LINE_SPACING
from docx.enum.table import WD_TABLE_ALIGNMENT, WD_ALIGN_VERTICAL
from docx.oxml import parse_xml
from docx.oxml.ns import nsdecls, qn

M_NS = 'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"'
INLINE_RE = re.compile(r'(\*\*[^*\n]+?\*\*|\*[^*\n]+?\*|`[^`\n]+?`|\$(?!\s)[^$\n]+?(?<!\s)\$)')

def _clean_latex(s):
    s = s.replace('\x0c', r'\f').replace('\x08', r'\b').replace('\x07', r'\a').strip()
    s = re.sub(r'\\begin\{aligned\*?\}|\\end\{aligned\*?\}', '', s.replace(r'\displaystyle', '').replace(r'\limits', ''))
    return s.replace('&=', '=').replace('&', ' ').strip()

def add_math(p, latex_str, display=True):
    lines = [ln.strip() for ln in re.split(r'\\\\', _clean_latex(latex_str)) if ln.strip()] or [latex_str]
    for i, line in enumerate(lines):
        if i: p = p._parent.add_paragraph()
        try:
            omml = mathml2omml.convert(latex2mathml.converter.convert(line))
            if '<m:groupChrPr>' in omml and '</m:groupChrPr>' not in omml:
                omml = re.sub(r'(<m:groupChrPr>[\s\S]*?)<\/m:groupChr>', r'\1</m:groupChrPr>', omml)
            if display:
                p.alignment = WD_ALIGN_PARAGRAPH.CENTER
                xml = f'<m:oMathPara {M_NS}>{omml}</m:oMathPara>'
            else:
                xml = omml.replace('<m:oMath>', f'<m:oMath {M_NS}>', 1)
            p._p.append(parse_xml(xml))
        except Exception:
            p.add_run(line).italic = True

def add_rich_runs(p, text, size=10.5, color=(30, 41, 59), font_name='Segoe UI'):
    for tok in INLINE_RE.split(str(text)):
        if not tok: continue
        if tok[0] == tok[-1] == '$':
            if re.fullmatch(r'[\d,]+(?:\.\d+)?', tok[1:-1]): r = p.add_run(tok)
            else: add_math(p, tok[1:-1], False); continue
        elif tok.startswith('**') and tok.endswith('**'): r = p.add_run(tok[2:-2]); r.bold = True
        elif tok[0] == tok[-1] == '*': r = p.add_run(tok[1:-1]); r.italic = True
        elif tok[0] == tok[-1] == '`': r = p.add_run(tok[1:-1]); r.font.name = 'Consolas'
        else: r = p.add_run(tok)
        if not (tok[0] == tok[-1] == '`'): r.font.name = font_name
        r.font.size, r.font.color.rgb = Pt(size), RGBColor(*color)

def configure_doc(doc, title, font_name='Segoe UI', margin_in=0.8):
    sec = doc.sections[0]
    sec.page_width, sec.page_height = Inches(8.5), Inches(11.0)
    sec.top_margin = sec.bottom_margin = sec.left_margin = sec.right_margin = Inches(margin_in)
    sec.different_first_page_header_footer = True
    n = doc.styles['Normal']; n.font.name, n.font.size, n.font.color.rgb = font_name, Pt(10.5), RGBColor(30, 41, 59)
    n.paragraph_format.line_spacing_rule, n.paragraph_format.line_spacing, n.paragraph_format.space_after = WD_LINE_SPACING.MULTIPLE, 1.15, Pt(6)
    for lvl, sz, col, sb in [('Heading 1', 15.5, (15, 76, 129), 14), ('Heading 2', 12.5, (30, 58, 95), 11), ('Heading 3', 11, (51, 65, 85), 8)]:
        st = doc.styles[lvl]; st.font.name, st.font.size, st.font.bold, st.font.color.rgb = font_name, Pt(sz), True, RGBColor(*col)
        st.paragraph_format.keep_with_next, st.paragraph_format.space_before, st.paragraph_format.space_after = True, Pt(sb), Pt(4)
    hp = sec.header.paragraphs[0]; hp.alignment = WD_ALIGN_PARAGRAPH.RIGHT
    hr = hp.add_run(title); hr.font.size, hr.font.color.rgb = Pt(8.5), RGBColor(100, 116, 139)
    fp = sec.footer.paragraphs[0]; fp.alignment = WD_ALIGN_PARAGRAPH.RIGHT
    for label, fld in [('Page ', 'PAGE'), (' of ', 'NUMPAGES')]:
        r = fp.add_run(label); r.font.size, r.font.color.rgb = Pt(8.5), RGBColor(100, 116, 139)
        rf = fp.add_run(); rf.font.size, rf.font.color.rgb = Pt(8.5), RGBColor(100, 116, 139)
        for xml in (f'<w:fldChar {nsdecls("w")} w:fldCharType="begin"/>', f'<w:instrText {nsdecls("w")} xml:space="preserve"> {fld} </w:instrText>', f'<w:fldChar {nsdecls("w")} w:fldCharType="separate"/>', f'<w:fldChar {nsdecls("w")} w:fldCharType="end"/>'):
            rf._r.append(parse_xml(xml))

def add_styled_table(doc, headers, rows, col_widths_in, numeric_cols=()):
    tbl = doc.add_table(rows=1 + len(rows), cols=len(headers)); tbl.alignment, tbl.autofit = WD_TABLE_ALIGNMENT.CENTER, False
    pr = tbl._tbl.tblPr
    pr.append(parse_xml(f'<w:tblLayout {nsdecls("w")} w:type="fixed"/>'))
    pr.append(parse_xml(f'<w:tblBorders {nsdecls("w")}><w:top w:val="single" w:sz="8" w:color="1E3A5F"/><w:bottom w:val="single" w:sz="8" w:color="1E3A5F"/><w:insideH w:val="single" w:sz="4" w:color="CBD5E1"/><w:left w:val="none"/><w:right w:val="none"/><w:insideV w:val="none"/></w:tblBorders>'))
    for c, w in enumerate(col_widths_in): tbl.columns[c].width = Inches(w)
    for r, vals in enumerate([headers] + list(rows)):
        row = tbl.rows[r]; trPr = row._tr.get_or_add_trPr(); trPr.append(parse_xml(f'<w:cantSplit {nsdecls("w")}/>'))
        if r == 0: trPr.append(parse_xml(f'<w:tblHeader {nsdecls("w")}/>'))
        for c, val in enumerate(vals):
            cell = row.cells[c]; cell.width, cell.vertical_alignment = Inches(col_widths_in[c]), WD_ALIGN_VERTICAL.CENTER
            tcPr = cell._tc.get_or_add_tcPr()
            tcPr.append(parse_xml(f'<w:tcMar {nsdecls("w")}><w:top w:w="90" w:type="dxa"/><w:bottom w:w="90" w:type="dxa"/><w:left w:w="130" w:type="dxa"/><w:right w:w="130" w:type="dxa"/></w:tcMar>'))
            fill = '1E3A5F' if r == 0 else ('F8FAFC' if r % 2 else 'FFFFFF')
            tcPr.append(parse_xml(f'<w:shd {nsdecls("w")} w:val="clear" w:color="auto" w:fill="{fill}"/>'))
            p = cell.paragraphs[0]; p.paragraph_format.space_before = p.paragraph_format.space_after = Pt(0)
            if c in numeric_cols: p.alignment = WD_ALIGN_PARAGRAPH.RIGHT
            if r == 0:
                run = p.add_run(str(val)); run.bold, run.font.size, run.font.color.rgb = True, Pt(9.5), RGBColor(255, 255, 255)
            else: add_rich_runs(p, str(val), size=9.5)
    return tbl

def add_callout(doc, title, body, accent='0F4C81', fill='F1F5F9'):
    p = doc.add_paragraph(); pf = p.paragraph_format
    pf.keep_together, pf.left_indent, pf.right_indent, pf.space_before, pf.space_after = True, Inches(0.15), Inches(0.15), Pt(6), Pt(8)
    pr = p._p.get_or_add_pPr()
    pr.append(parse_xml(f'<w:pBdr {nsdecls("w")}><w:left w:val="single" w:sz="24" w:space="10" w:color="{accent}"/></w:pBdr>'))
    pr.append(parse_xml(f'<w:shd {nsdecls("w")} w:val="clear" w:color="auto" w:fill="{fill}"/>'))
    rt = p.add_run(f'{title}: '); rt.bold, rt.font.size, rt.font.color.rgb = True, Pt(10), RGBColor(15, 76, 129)
    add_rich_runs(p, body, size=10)
```

- **Bangla/Indic:** Set `w:ascii`, `w:hAnsi`, `w:cs` on `rFonts` to `"Nirmala UI"`; keep table row heights auto.
- **Lists/Figures:** Use `'List Bullet'` / `'List Number'` + `add_rich_runs`. Center figures (`width=Inches(6.0)`, `keep_with_next=True`) + italic caption (`8.5pt`).

## 4. Verify & Deliver

1. After `doc.save(out_path)`:
   ```python
   with zipfile.ZipFile(out_path) as zf:
       for name in zf.namelist():
           if name.endswith('.xml'): etree.fromstring(zf.read(name))
       assert '<m:oMath><m:oMath' not in zf.read('word/document.xml').decode('utf-8'), 'Double-nested oMath!'
   chk = docx.Document(out_path); assert chk.paragraphs
   plain = '\n'.join(p.text for p in chk.paragraphs)
   for bad in ('**', '## ', '```', r'\frac', r'\sqrt'): assert bad not in plain, f'Leak: {bad}'
   print(f'VERIFIED {out_path}: {len(chk.paragraphs)} paragraphs, {len(chk.tables)} tables')
   ```
2. Do **not** call `read_file("out.docx")` (it rejects binary files); rely on the in-script check above and optionally `preview_file("out.docx")`.
3. Deliver with `[filename.docx](workspace://path/to/filename.docx)`.
