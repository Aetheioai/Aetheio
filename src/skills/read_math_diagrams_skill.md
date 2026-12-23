# Math Diagrams

Inline chat UI only (`chart` JSON with `type: "function"` or `type: "geometry"`). Never use Mermaid, ASCII art, or pre-sampled point arrays for these; for downloadable docs use `pdf_docs`/`word_docs`. Emit only when a visual genuinely teaches (a short `$$…$$` derivation is often clearer).

## Function Plots (`"type": "function"`)

Provide symbolic expressions — the renderer samples numerically in an exact viewport and breaks at discontinuities (`tan(x)`, `1/x`, `sqrt(x)`).

```chart
{ "type": "function", "title": "Damped oscillation",
  "expressions": [{ "expr": "A*exp(-k*x)*sin(w*x)", "name": "position" }],
  "domain": { "min": 0, "max": 10 },
  "yRange": { "min": -2, "max": 2 },
  "sliders": [{ "name": "A", "min": 0.5, "max": 3, "step": 0.1, "value": 1 },
              { "name": "k", "min": 0, "max": 1, "step": 0.05, "value": 0.3 },
              { "name": "w", "min": 1, "max": 10, "step": 0.5, "value": 4 }],
  "showDerivative": true }
```

- `expressions` (1–6): string or `{"expr","name","color"}` (multi-curve intersections auto-marked).
- Grammar: `+ - * / % ^` (right-assoc), implicit multiplication (`2x`, `3sin(x)`), constants `pi e tau phi` (`π` accepted), functions `sin cos tan asin acos atan sinh cosh tanh asinh acosh atanh sqrt cbrt abs exp log ln log2 log10 floor ceil round sign min max pow atan2`.
- `sliders` (max 4): `{"name","min","max","step","value"}`. Every variable besides `x` MUST have a slider.
- `domain` (default `{"min":-10,"max":10}`), `yRange` (optional `{"min","max"}`), `showDerivative`, `showTangent` (draggable `x₀`). Roots auto-marked.

## Geometry Figures (`"type": "geometry"`)

Declare exact Cartesian coordinates (y-up); the renderer measures lengths, radii, areas, and angles client-side.

```chart
{ "type": "geometry", "title": "Right triangle with circumcircle",
  "objects": [
    { "kind": "polygon", "points": [[0,0],[4,0],[0,3]] },
    { "kind": "point", "x": 0, "y": 0, "label": "A" },
    { "kind": "point", "x": 4, "y": 0, "label": "B" },
    { "kind": "point", "x": 0, "y": 3, "label": "C" },
    { "kind": "circle", "cx": 2, "cy": 1.5, "r": 2.5, "dashed": true }
  ],
  "showAngles": true }
```

- `objects` (max 24): `point {x,y,label}`, `segment {x1,y1,x2,y2,dashed?,arrow?}`, `circle {cx,cy,r,dashed?,filled?}`, `polygon {points:[[x,y],…],filled?,dashed?}`, `angle {vertex,a,b,label?}`, `label {x,y,text}`.
- Flags: `showAngles: true` (interior arcs/degrees + right-angle squares), `showMeasurements` (default `true`; `false` hides lengths/radii/areas), `showGrid`, `showAxes`.
- **Label hygiene:** never duplicate auto-measured lengths, radii, areas, or vertex angles. Use `angle` only for non-vertex angles; angles always measure the minor sweep (`≤ 180°`, pass `label: "297°"` for reflex). Reserve `label` (max 2–3) for names like `"O"` placed ~1 unit clear of vertices, arcs, and line crossings.
