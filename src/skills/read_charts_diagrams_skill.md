# Diagrams & Charts

Inline chat UI only (`chart` JSON and `mermaid`). Never use for image files or `.pdf`/`.docx`/`.xlsx` deliverables (use `pdf_docs`/`word_docs`/`excel_docs`), and never use Mermaid for numeric data or math curves (`math_diagrams`).

## Data Charts (```` ```chart ````)

Emit **strict JSON** only (double-quoted keys/strings, no comments, no trailing commas, no `NaN`/`Infinity`).

**Types:** `line`, `area`, `bar`, `stackedBar`, `percentBar` (normalizes series to 100%), `radar`, `composed` (1st series = bars, rest = lines; ~10× scale difference auto-routes to right axis), `scatter`, `histogram`, `boxplot`, `heatmap`, `candlestick`, `pie`, `donut`, `radialBar`, `treemap`, `funnel`, `gauge`.

### Cartesian (`line`, `area`, `bar`, `stackedBar`, `percentBar`, `radar`, `composed`)
```chart
{ "type": "line", "title": "Revenue by quarter", "xAxisKey": "quarter",
  "data": [{ "quarter": "Q1", "revenue": 120, "profit": 30 }],
  "series": [{ "dataKey": "revenue", "name": "Revenue", "color": "#3b82f6" },
             { "dataKey": "profit", "name": "Profit", "color": "#10b981" }] }
```
Wide format only: one row per x-value, one numeric column per series.

### Non-Cartesian & Distributions (send raw values; renderer bins/computes)
- `scatter`: `{"type":"scatter","data":[{"x":2.5,"y":18,"name":"ACME"}]}` (`x`,`y` must be numbers)
- `histogram`: `{"type":"histogram","title":"…","values":[72,85,91],"bins":10}`
- `boxplot`: `{"type":"boxplot","title":"…","data":[{"label":"Class A","values":[70,82,91]}]}`
- `heatmap`: `{"type":"heatmap","title":"…","data":[{"x":"Mon","y":"9am","value":42}]}`
- `candlestick`: `{"type":"candlestick","title":"…","data":[{"label":"Jan","open":10,"high":14,"low":9,"close":12}]}`
- `pie` / `donut`: `{"type":"pie","title":"…","data":[{"label":"Rent","value":800}]}`
- `radialBar`: `{"type":"radialBar","title":"…","data":[{"name":"Goal A","value":75}]}`
- `treemap`: `{"type":"treemap","data":[{"name":"Salaries","value":50}]}`
- `funnel`: `{"type":"funnel","data":[{"stage":"Visitors","value":1000}]}`
- `gauge`: `{"type":"gauge","data":[{"value":72}],"max":100}`

## Mermaid (```` ```mermaid ````)

Supported: `flowchart (TB/LR)`, `sequenceDiagram`, `erDiagram`, `stateDiagram-v2`, `classDiagram`, `mindmap`, `gantt`.

1. **No manual styles:** NEVER emit `classDef`, `style`, `linkStyle`, or inline `fill`/`stroke` (the app auto-themes light/dark).
2. **Syntax hygiene:** in `flowchart`/`stateDiagram`/`classDiagram`, quote labels (`node["Label"]`, `-->|"edge"|`) and quote KaTeX math (`S["State ($s_{t+1}$)"]`). Never use reserved words (`end`, `subgraph`, `graph`, `style`, `class`) as node IDs; close every `subgraph`/`alt`/`opt`/`loop`/`par` with `end`; use `<br/>` for line breaks. Keep node labels `≤ 4` words (`mindmap`: `≤ 3` words/leaf, `≤ 4` leaves/branch).

```mermaid
flowchart TB
  subgraph Client ["Client Layer"]
    UI["Web App"] --> Store["State Store"]
  end
  subgraph Backend ["Backend"]
    API["API Gateway"] -->|"Query"| DB[("PostgreSQL")]
  end
  Store -->|"HTTPS"| API
```

```mermaid
sequenceDiagram
  autonumber
  User->>App: Request
  App->>API: POST /resource
  API-->>App: 200 OK
  App-->>User: Feedback
```
