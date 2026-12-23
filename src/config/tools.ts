export const MAX_ACTIVE_SKILLS = 5;
export const MAX_DEFAULT_SKILLS = 5;

export const DEFAULT_INITIAL_SKILLS: SkillId[] = [
  'charts_diagrams',
  'math_diagrams',
];

type SkillCategory = 'all' | 'code_data' | 'documents';

export type ToggleableToolId =
  | 'charts_diagrams'
  | 'math_diagrams'
  | 'pdf_docs'
  | 'word_docs'
  | 'excel_docs';

type SkillId = ToggleableToolId;


export interface ToggleableToolMeta {
  id: ToggleableToolId;
  label: string;
  description: string;
  detailedDescription?: string;
  /** One-line trigger shown in the skill catalog so the model can decide when to load this skill. */
  whenToUse: string;
  category: SkillCategory;
  /** Skill file to advertise via read_skill when enabled */
  skillFile?: string;
  /** Lucide icon name for UI mapping */
  icon: string;
}

export const TOGGLEABLE_TOOLS: ToggleableToolMeta[] = [
  {
    id: 'charts_diagrams',
    label: 'Diagrams & Charts',
    description: 'Inline data charts & Mermaid diagrams in chat',
    detailedDescription: 'Chat-only data-chart and diagram engine — line, bar, stacked, pie, donut, scatter, radar, histogram, box plot, heatmap, candlestick — plus Mermaid architecture, sequence, ER, state and mindmap diagrams. Strictly for inline ```chart and ```mermaid chat blocks. NEVER load for PDF, Word (.docx), or Excel (.xlsx) file generation — use document skills (pdf_docs, word_docs, excel_docs) which generate and embed file-based charts via Python.',
    category: 'code_data',
    skillFile: 'read_charts_diagrams_skill.md',
    whenToUse: 'Inline ```chart or ```mermaid in chat (never for PDF/Word/Excel files).',
    icon: 'Workflow',
  },
  {
    id: 'math_diagrams',
    label: 'Math Diagrams',
    description: 'Function plots & geometry figures in chat',
    detailedDescription: 'Chat-only live function plots y = f(x) (with draggable parameter sliders, derivative overlays, root/intersection markers) and true-to-scale geometry figures. Strictly for inline ```chart chat blocks — NOT for math in PDF or Word document files (use pdf_docs or word_docs for document math).',
    category: 'code_data',
    skillFile: 'read_math_diagrams_skill.md',
    whenToUse: 'Inline function plot y=f(x) or geometry figure in chat (not PDF/Word files).',
    icon: 'TrendingUp',
  },

  {
    id: 'pdf_docs',
    label: 'PDF Documents',
    description: 'Generate & edit PDFs — reports, papers, invoices, posters',
    detailedDescription: 'Creates publication-grade PDF deliverables via `run_command` using HTML/CSS + KaTeX/SVG rendered with headless Edge (`--print-to-pdf`) or native Typst (pre-installed) for math-heavy papers, and `pypdf`/`pymupdf` for inspecting, merging, or splitting existing PDFs.',
    category: 'documents',
    skillFile: 'read_pdf_skill.md',
    whenToUse: 'Creating or editing a .pdf deliverable (reports, papers, posters, resumes).',
    icon: 'FileType',
  },
  {
    id: 'word_docs',
    label: 'Word Documents',
    description: 'Create & edit .docx — reports, papers, resumes, letters',
    detailedDescription: 'Creates publication-grade .docx deliverables via `.py` scripts (`write_file` + `run_command`) using `python-docx`, `latex2mathml` + `mathml2omml` (native editable Word equations), fixed-layout styled tables, and `matplotlib` 300 DPI charts.',
    category: 'documents',
    skillFile: 'read_docx_skill.md',
    whenToUse: 'Creating or editing a Word .docx deliverable (reports, papers, memos, resumes).',
    icon: 'FileText',
  },
  {
    id: 'excel_docs',
    label: 'Excel Workbooks',
    description: 'Create & edit .xlsx — datasets, budgets, models, dashboards',
    detailedDescription: 'Builds formula-driven .xlsx workbooks via `.py` scripts (`write_file` + `run_command`) using `XlsxWriter` (`xl_rowcol_to_cell`/`xl_range`, `autofit()`, native charts, print setup) and `openpyxl` (reading/editing/verifying), with live classic Excel formulas and single-pass verification.',
    category: 'documents',
    skillFile: 'read_xlsx_skill.md',
    whenToUse: 'Creating or editing an Excel .xlsx workbook (datasets, budgets, models, dashboards).',
    icon: 'Sheet',
  },
];

export const ALL_SKILLS = TOGGLEABLE_TOOLS;


export function getToggleMeta(id: ToggleableToolId): ToggleableToolMeta | undefined {
  return TOGGLEABLE_TOOLS.find((t) => t.id === id);
}
