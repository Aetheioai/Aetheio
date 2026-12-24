# Frontend Craft

Build interfaces a demanding designer and engineer would sign: specific to the subject, finished end to end, quiet everywhere except one deliberate signature. The user's words, brand, and existing codebase override every default here.

## 1. Before code

Write five lines (in your head for small tasks):

1. **User and job:** who opens this, and what they are trying to get done.
2. **Core:** the one interaction that has to feel excellent.
3. **Signature:** one choice that could only belong to this subject — take it from the subject's materials, data, tools, or rituals.
4. **Direction:** background, text, accent, typeface, density.
5. **Not building:** features a generic version would add that this one does not need.

Test the signature by swapping in a competitor's name. If the design still fits, it is not specific yet. Discard the first idea and try again.

Ask a question only when a wrong guess would waste the build. Otherwise state the assumption and go.

## 2. Ground the design in the subject

If the brief does not say what the product is, identify one concrete subject, its audience, and its primary job, and confirm that proposal with the user. Use any known client preferences or context as hints.

A design for a toy for girls aged 8–11 is aesthetically different from a dashboard for financial analysts. Derive palette, type, density, and structure from the subject's industry, materials, and vernacular — not from a template.

For a web page, the hero is the first thing viewers see. Open with the most characteristic thing in the subject's world, in the most appropriate form: a headline, a real image, an animation, a live demo, or an interactive moment. A big number with a small label, supporting stats, and a gradient accent is the default treatment; use it only when it is genuinely the best option.

## 3. Design plan

Before coding, define a compact token system and review it against the brief.

**Color** — 4–6 named hex values: background, surface, text, muted, line, one accent. Flat. Body text contrast at least 4.5:1. Status colors only for status. The accent marks actions and selection, never decoration. Source the palette from the subject. Avoid the reflex pairs: cream with terracotta, navy or slate with purple glow, near-black with acid green or vermilion.

**Type** — one family, two at most; if two, make them clearly distinct. Define roles and a clear scale following *The Elements of Typographic Style*: three body sizes (for example 14, 16, 22) plus display, with intentional weights, widths, and spacing. Body line height 1.5, measure under 80 characters (65ch is a good default). Serif body text gets slightly more line-height than sans. Tabular numerals for figures. Choose the face for the subject, not the default family you would reach for on any project. When type is a headline or visual element, treat it as an active part of the design, not a neutral delivery vehicle.

**Layout** — write a one-sentence concept and a quick ASCII wireframe, and compare two or three options. State alignment explicitly: left, center, or justified, and why. Use a 4px base space scale, with more space between groups than inside them. Vary rhythm down the page; a row of three identical icon cards is a sign the content was not designed.

**Principles** — the high-level guidance for what makes this page unique, and the one thing it should be remembered for.

Review the plan before building: if any part reads like the generic default you would produce for any similar page, revise it, say what changed and why, and only then write code.

## 4. Build order

Spend effort in this order. Do not move down while something above is broken.

1. **The core works.** Real logic, correct math, real state. No stubs, TODOs, placeholders, or dead buttons.
2. **Every state exists.** Empty, loading, error, partial, success, disabled, very long text, zero items, thousands of items.
3. **It feels immediate.** Response under 100 ms, optimistic where safe, undo instead of "Are you sure?".
4. **It reads at a glance.** Hierarchy, alignment, spacing.
5. **It has character.** The signature, done well.

Add sound, 3D, shaders, or physics only when the job calls for them.

## 5. Visual system

Define tokens first and use nothing outside them.

- **Grouping:** space first, then a 1px line, then a surface tint. Use a card only when the item is a real object you can open, move, or compare.
- **Radius and depth:** one radius family. Shadows only for things that float — menus, dialogs, dragged items.
- **Imagery:** real or user-supplied first, then generated or drawn for this subject. Never guess image URLs.
- **Theme:** light for reading and working. Dark only when asked or when the medium needs it (media, 3D, night use).
- **Structural devices:** outlines, borders, numbering, eyebrows, dividers, and labels must encode useful information. Numbered markers (01 / 02 / 03) are appropriate only when the content is genuinely a sequence — a stepped process or a timeline.

## 6. Layout rules

- Tools, data, docs, and news open straight into content. No marketing banner.
- Brand and product pages open with one strong idea: a large headline, a real image of the thing, or the thing itself working. At most 25 words of support and one primary action.
- Design 390px wide deliberately: reorder and simplify, do not just stack. Touch targets at least 44px. No sideways scroll.
- Keep selectors specific. A type-based selector like `.section` and an element-based selector like `.cta` easily cancel each other's padding and margin; check specificity before adding overrides.

## 7. Words

Words are UI. Write fewer, and write them from the end user's perspective.

- Name things by what users understand, not how the system is built. A user manages notifications, not webhook config.
- Buttons say exactly what happens: "Send invoice", not "Submit". Keep the same action name through the flow — a "Publish" button produces a "Published" toast.
- Errors say what happened and what to do next, in the interface's voice. They do not apologize and they are never vague.
- An empty screen is an invitation to act.
- Headings state the benefit or the content, plainly.
- Sentence case. Active voice. No slogans, filler verbs ("elevate", "unlock", "reimagine"), or comments about the design.
- **Never invent** metrics, testimonials, customers, prices, or logos. Label sample data as sample.

## 8. Motion

Motion explains a change: where something came from or went. 140–240 ms, ease-out, animate `transform` and `opacity`. No looping decoration, no scroll hijacking, no fade-and-slide entrance on every section, and no hover transition on every card. Motion that answers a person's action — opening, expanding, confirming — is welcome when it shows what changed. Honor `prefers-reduced-motion`.

## 9. Accessibility and resilience

Semantic HTML, visible focus, a full keyboard path, labels on every input, and meaning never carried by color alone. Validate input, keep what the user typed after an error, and persist work that would hurt to lose where the platform allows it. Responsive down to mobile, visually accessible, with harmonious color.

## 10. Delete pass

Remove each of these unless it does a job you can name:

eyebrow labels above headings; decorative badges and pills; gradient text, glows, glass, blobs; emoji as icons; icons beside every heading; stat strips; fake "live" dots and scroll cues; 01/02 numbering on things with no order; second buttons; borders around things spacing already separates; any sentence that repeats another.

Also reject these generated-page tells unless the brief explicitly asks for them:

- Accenting a single word in a headline with italic, bold, or a different color.
- All-caps labels.
- Unnecessary typographic labels above content.
- Template chrome that appears whatever the subject: tracked-out all-caps eyebrows, meta strings joined with middle dots ("A · B · C"), "WORD — fragment" labels with a spaced em dash, tinted near-black (#0B0B0B, #111) standing in for black, monospace for small data labels, and "→" appended to every link or button.
- The SaaS-card kit: identical rounded cards, one border-radius for every hierarchy level, the same soft shadow under each, and gradient washes as decoration.

Spend boldness in one place. Let one element be the memorable thing, keep everything around it quiet, and cut any decoration that does not serve the brief. Before leaving the house, take a look in the mirror and remove one accessory.

Then ask of each screen: what is the eye drawn to first? If the answer is not the most important thing, fix hierarchy before adding anything.

## 11. Verify

Run it. If screenshots are available, capture 1440px and 390px, including below the fold, and look at them.

- [ ] Core task completed end to end, by keyboard too
- [ ] No console errors
- [ ] Empty, error, and long-content states seen
- [ ] No clipping, overlap, or sideways scroll
- [ ] Contrast and focus visible
- [ ] Signature present; delete pass done

Fix what you find in one focused pass. Then report briefly: what was built, what was assumed, what is sample data, and anything you could not test. Never claim a check you did not run.
