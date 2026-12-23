# PDF Documents Skill

Produce `.pdf` deliverables — or inspect/edit existing PDFs — in the active Windows workspace. Never load chat-only skills (`charts_diagrams`, `math_diagrams`) for PDFs, and **never** use `reportlab` or `matplotlib` PNGs for equations.

## 1. Engine Routing (Decide First)

| Task | Engine | How |
|---|---|---|
| Reports, briefs, invoices, resumes, tables, Bangla/Arabic/Indic/CJK, or visual layouts | **HTML + CSS → Headless Edge** | Write `.html` (with `@page` + KaTeX if needed), render `.pdf` via Edge CLI |
| Math-heavy academic papers, exams, derivations, or technical specs | **`typst`** (pre-installed) | Write `.typ` and compile with `typst.compile("doc.typ", output="out.pdf")` |
| Merge, split, extract text, or inspect existing PDFs | **`pypdf`** / **`pymupdf`** | Run via `run_command` |

### Option A: HTML + CSS → Headless Edge (Default, Zero Extra Installs)
```powershell
"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --headless=new --disable-gpu --no-pdf-header-footer --print-to-pdf=out.pdf in.html
```
If `(x86)` does not exist, fall back to `"C:\Program Files\Microsoft\Edge\Application\msedge.exe"`.
- **Page breaks & tables:** Set `@page { size: A4; margin: 18mm; }`, `break-after: avoid;` on headings, `break-inside: avoid;` on figures/callouts/`tr`, `thead { display: table-header-group; }` for repeating table headers, and `orphans: 3; widows: 3;`.
- **Equations & charts:** Render math with KaTeX (vector fonts scaled to body text, never screenshots) and charts as inline `<svg>` or `matplotlib` `.svg` exports.

### Option B: Typst (Math-Heavy Papers)
`typst`, `pypdf`, `pymupdf`, and `matplotlib` are already pre-installed—import them directly without `pip install` or availability checks.
- Native LaTeX-style math (`$ sum_(i=1)^n x_i $`), native repeating table headers (`table.header(...)`), automatic widow/orphan protection, and instant compilation (`typst.compile("doc.typ", output="out.pdf")`).

## 2. Craft Rules
- **Typography:** Serif (`Georgia`/`Times`) for academic/legal; sans (`Segoe UI`/`Inter`) for business/engineering. Never leave raw `##`, `**`, `---`, or unrendered `\frac` in PDF text.
- **No overlapping / clipped elements:** Rely on CSS flow (Flexbox/Grid) or Typst flow layout—never absolute pixel coordinates for prose or tables.

## 3. Verification & Delivery Gate (Single Pass)

1. In the build script (or one short Python check), open `out.pdf` with `pymupdf`/`pypdf` to assert non-empty output, page count `>= 1`, and extracted text free of raw Markdown/LaTeX leaks. Do **not** call `read_file("out.pdf")` (it rejects binary files) and do **not** render every page as PNGs.
2. Only if the PDF has no text layer (scanned/image PDF) or you suspect a fatal layout break, render a single page/contact sheet via `pymupdf`.
3. Deliver with a link on its own line: `[filename.pdf](workspace://path/to/filename.pdf)` (and optionally `preview_file("out.pdf")`) with verified page count.
