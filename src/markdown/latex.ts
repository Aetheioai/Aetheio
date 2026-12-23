import { lexMarkdown } from './lexer';
import { addSplice, applySplices, type Splice } from './splice';
import { rehomeDisplayMath } from './repairs/math';

const UNWRAP_BACKTICK_RE = /`(\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\$\$?[^$\n]+\$\$?|[^`\n]*\\[a-zA-Z]{2,}[^`\n]*)`/g;
const FENCE_SPLIT_RE = /((?:```|~~~)[^\n]*\n[\s\S]*?(?:\n[ \t]*(?:```|~~~)[ \t]*(?=\n|$)|$))/g;
const CE_PU_RE = /\\(ce|pu)\{/g;
const COMMON_CMD_RE = /(^|[^\\$])(\\(?:rightarrow|Rightarrow|xrightarrow|to|leftrightharpoons|rightleftharpoons|longrightarrow|implies|times|pm|mp|cdot|approx|neq|le|ge|infty|partial|nabla)\b)/g;

function cacheSet(cache: Map<string, string>, max: number, key: string, value: string): void {
  if (cache.size >= max) {
    const firstKey = cache.keys().next().value;
    if (firstKey !== undefined) cache.delete(firstKey);
  }
  cache.set(key, value);
}

const GREEK_REPLACEMENTS: Array<[RegExp, string]> = [
  [/\\Delta\b/g, '\\Delta '],
  [/\\delta\b/g, '\\delta '],
  [/\\alpha\b/g, '\\alpha '],
  [/\\beta\b/g, '\\beta '],
  [/\\gamma\b/g, '\\gamma '],
  [/\\lambda\b/g, '\\lambda '],
  [/\\mu\b/g, '\\mu '],
  [/\\pi\b/g, '\\pi '],
  [/\\sigma\b/g, '\\sigma '],
  [/\\theta\b/g, '\\theta '],
];

function unwrapLatexTextOutsideMath(src: string): string {
  let result = '';
  let i = 0;
  while (i < src.length) {
    if (
      src.startsWith('\\text{', i) ||
      src.startsWith('\\textbf{', i) ||
      src.startsWith('\\textit{', i) ||
      src.startsWith('\\textrm{', i) ||
      src.startsWith('\\textsf{', i) ||
      src.startsWith('\\texttt{', i) ||
      src.startsWith('\\underline{', i)
    ) {
      const match = src.slice(i).match(/^\\(textbf|textit|texttt|underline|text[a-z]*)\{/);
      if (match) {
        const cmd = match[1];
        let depth = 1;
        let j = i + match[0].length;
        let inner = '';
        while (j < src.length && depth > 0) {
          if (src[j] === '\\' && j + 1 < src.length) {
            inner += src[j] + src[j + 1];
            j += 2;
            continue;
          }
          if (src[j] === '{') {
            depth++;
            inner += '{';
          } else if (src[j] === '}') {
            depth--;
            if (depth === 0) {
              j++;
              break;
            }
            inner += '}';
          } else {
            inner += src[j];
          }
          j++;
        }
        const unwrappedInner = unwrapLatexTextOutsideMath(inner);
        if (cmd === 'textbf') {
          result += `**${unwrappedInner}**`;
        } else if (cmd === 'textit') {
          result += `*${unwrappedInner}*`;
        } else if (cmd === 'texttt') {
          result += `\`${unwrappedInner}\``;
        } else {
          result += unwrappedInner;
        }
        i = j;
        continue;
      }
    }
    result += src[i];
    i++;
  }
  return result;
}

const balanceBraces = (str: string): string => {
  let openCount = 0;
  let closeCount = 0;
  for (let i = 0; i < str.length; i++) {
    // Skip escaped braces \{ and \} â€” they are literal braces, not structural
    if (str[i] === '\\' && i + 1 < str.length && (str[i + 1] === '{' || str[i + 1] === '}')) {
      i++; // skip the brace character
      continue;
    }
    if (str[i] === '{') openCount++;
    else if (str[i] === '}') closeCount++;
  }

  if (openCount === closeCount) return str;

  if (openCount > closeCount) {
    return str + '}'.repeat(openCount - closeCount);
  } else {
    const extra = closeCount - openCount;
    let core = str;
    for (let i = 0; i < extra; i++) {
      const lastIndex = core.lastIndexOf('}');
      if (lastIndex !== -1) {
        // Don't remove if it's an escaped brace
        if (lastIndex > 0 && core[lastIndex - 1] === '\\') {
          continue;
        }
        core = core.substring(0, lastIndex) + core.substring(lastIndex + 1);
      }
    }
    return core;
  }
};

const normalizeInlineMath = (text: string) => {
  return text
    .replace(/\\\(([\s\S]*?)\\\)/g, (_match, inner: string) => {
      const trimmed = inner.trim();
      return trimmed ? `$${trimmed}$` : _match;
    })
    .replace(/\\\[((?:[\s\S]*?))\\\]/g, (_match, inner: string) => `\n\n$$${inner.trim()}$$\n\n`);
};

const WORD_CHAR_RE = /[A-Za-z0-9_]/;
const CURRENCY_PROSE_START_RE = /^\d[\d,]*(?:\.\d+)?(?:\s*(?:k|m|b|t|bn|mn|million|billion|thousand|usd|eur|gbp|cad|aud|per|\/[a-z]+)\b)?(?:\s+[a-z]{2,}\b|\s*[-–—/]\s*$)/i;
const STRONG_MATH_SYNTAX_RE = /[\\^_{}=<>×÷±∑∫√]/;

/**
 * Isolates single-line `$...$` inline math while rejecting currency-to-math
 * false pairs (e.g. `The price is $50 and $\frac{1}{2}$`) so the currency `$`
 * stays literal and the real math span right after it still gets parsed.
 */
function isolateSingleLineInlineMath(
  segment: string,
  pushMathBlock: (match: string) => string
): string {
  if (!segment.includes('$')) return segment;

  let out = '';
  let i = 0;
  const len = segment.length;

  while (i < len) {
    if (segment[i] !== '$') {
      out += segment[i];
      i += 1;
      continue;
    }

    // Must not be escaped (`\$`), double (`$$`), preceded by `\w`, or followed by whitespace/newline.
    const prev = i > 0 ? segment[i - 1] : '';
    const next = i + 1 < len ? segment[i + 1] : '';
    if (
      prev === '\\' ||
      prev === '$' ||
      WORD_CHAR_RE.test(prev) ||
      !next ||
      next === '$' ||
      /\s/.test(next)
    ) {
      out += '$';
      i += 1;
      continue;
    }

    // Search forward on the same line for a valid closing `$`.
    let close = -1;
    for (let j = i + 1; j < len; j += 1) {
      const ch = segment[j];
      if (ch === '\n' || ch === '\r') break;
      if (ch === '\\') {
        j += 1;
        continue;
      }
      if (ch === '$') {
        const beforeClose = segment[j - 1];
        const afterClose = j + 1 < len ? segment[j + 1] : '';
        if (
          !/\s/.test(beforeClose) &&
          afterClose !== '$' &&
          !WORD_CHAR_RE.test(afterClose)
        ) {
          close = j;
        }
        // Valid inline math can never contain an unescaped `$`; stop here so a
        // lone currency `$` never skips over the opening `$` of real math.
        break;
      }
    }

    if (close === -1) {
      out += '$';
      i += 1;
      continue;
    }

    const inner = segment.slice(i + 1, close);
    // Reject currency spans that collided with a later `$` (e.g. `$50 and $\frac{1}{2}$`).
    // Leaving this `$` literal and advancing to `close` lets `close` open the real math span.
    if (CURRENCY_PROSE_START_RE.test(inner) && !STRONG_MATH_SYNTAX_RE.test(inner)) {
      out += segment.slice(i, close);
      i = close;
      continue;
    }

    out += pushMathBlock(segment.slice(i, close + 1));
    i = close + 1;
  }

  return out;
}

function unwrapBacktickedMathOutsideFences(text: string): string {
  if (!text.includes('`')) return text;
  if (!text.includes('```') && !text.includes('~~~')) {
    return text.replace(UNWRAP_BACKTICK_RE, '$1');
  }
  return text
    .split(FENCE_SPLIT_RE)
    .map((part) => (part.startsWith('```') || part.startsWith('~~~') ? part : part.replace(UNWRAP_BACKTICK_RE, '$1')))
    .join('');
}

export const latexCache = new Map<string, string>();
export const paragraphCache = new Map<string, string>();
export const mathBlockNormCache = new Map<string, string>();
export const LATEX_CACHE_MAX = 500;
export const PARAGRAPH_CACHE_MAX = 1000;
export const MATH_BLOCK_NORM_CACHE_MAX = 1000;

function normalizeMathBlock(block: string): string {
  const cached = mathBlockNormCache.get(block);
  if (cached !== undefined) return cached;

  let normalized = block.replace(/\\\\+(?=[a-zA-Z])/g, '\\');
  normalized = normalized.replace(/\\+na\//g, '');
  normalized = normalized.replace(/d_\{\s*d_\{/g, 'd_{');
  normalized = normalized.replace(/H_\{2O\}/g, 'H_2O');

  // Unicode normalization inside math blocks. The mojibake forms are two
  // characters (`Ã—`, `Ã·`) and must match as a pair: listing their bytes in a
  // character class turned a lone `Ã` into an operator and, worse, rewrote the
  // middle dot in unit strings — `J/(mol·K)` inside `\text{}` became `\div`,
  // which KaTeX rejects and paints red.
  normalized = normalized.replace(/Ã—|×/g, '\\times ');
  normalized = normalized.replace(/Ã·|÷/g, '\\div ');
  normalized = normalized.replace(/[–—−â€“â€”âˆ’]/g, '-');
  normalized = normalized.replace(/[°Â°]/g, '^\\circ ');
  normalized = normalized.replace(/10\^([\+\-]?[0-9]+)/g, '10^{$1}');
  normalized = normalized.replace(/Δ/g, '\\Delta ');
  normalized = normalized.replace(/δ/g, '\\delta ');
  normalized = normalized.replace(/α/g, '\\alpha ');
  normalized = normalized.replace(/β/g, '\\beta ');
  normalized = normalized.replace(/γ/g, '\\gamma ');
  normalized = normalized.replace(/λ/g, '\\lambda ');
  normalized = normalized.replace(/μ/g, '\\mu ');
  normalized = normalized.replace(/π/g, '\\pi ');
  normalized = normalized.replace(/σ/g, '\\sigma ');
  normalized = normalized.replace(/θ/g, '\\theta ');
  normalized = normalized.replace(/Ω/g, '\\Omega ');
  normalized = normalized.replace(/ω/g, '\\omega ');
  normalized = normalized.replace(/≈/g, '\\approx ');
  normalized = normalized.replace(/≠/g, '\\neq ');
  normalized = normalized.replace(/≤/g, '\\le ');
  normalized = normalized.replace(/≥/g, '\\ge ');
  normalized = normalized.replace(/±/g, '\\pm ');
  normalized = normalized.replace(/→/g, '\\rightarrow ');

  const textMasks: string[] = [];
  let maskedBlock = normalized.replace(/\\text[a-z]*\s*\{([^{}]+)\}/g, (match) => {
    textMasks.push(match);
    return `\uE002TEXT${textMasks.length - 1}\uE003`;
  });

  // Inside real math blocks, wrap any bare Bengali characters in \text{} for KaTeX support
  maskedBlock = maskedBlock.replace(/([\u0980-\u09FF]+(?:[\s,;:=\.]*[\u0980-\u09FF]+)*)/g, '\\text{$1}');
  normalized = maskedBlock.replace(/\uE002TEXT(\d+)\uE003/g, (_, idx) => textMasks[parseInt(idx, 10)]);
  normalized = balanceBraces(normalized);

  for (const [regex, replacement] of GREEK_REPLACEMENTS) {
    normalized = normalized.replace(regex, replacement);
  }

  normalized = rehomeDisplayMath(normalized);
  cacheSet(mathBlockNormCache, MATH_BLOCK_NORM_CACHE_MAX, block, normalized);

  return normalized;
}

const preprocessLaTeXChunk = (text: string, isStreaming = false, isCompleted = false): string => {
  if (!text) return text;

  const hasMathDelimiters =
    text.includes('$') ||
    text.includes('\\(') ||
    text.includes('\\[') ||
    text.includes('\\begin');

  const hasBareScientific =
    text.includes('\\') ||
    text.includes('Δ') ||
    text.includes('δ') ||
    text.includes('Î”') ||
    text.includes('Î´') ||
    text.includes('<sub') ||
    text.includes('<sup');

  // Check for bare scientific subscripts, electron configurations, or generic type brackets
  const hasScientificNotation =
    (text.includes('_') && /(?:[a-zA-ZΔδλαβγπσθÎ”Î´Î»Î±Î²Î³Ï€ÏƒÎ¸]_[a-zA-Z0-9\{]|CFSE|H_\{2O\})/.test(text)) ||
    (text.includes('^') && /(?:[spdf]\^[0-9]|\^\{?[0-9\+\-]+\}?)/.test(text)) ||
    (text.includes('<') && /(?:[a-zA-Z0-9_\.]+\s*<|<[A-Z][a-zA-Z0-9_]*>|\b[A-Z][a-zA-Z0-9_]*<[a-zA-Z_])/.test(text));

  if (!hasMathDelimiters && !hasBareScientific && !hasScientificNotation) {
    return text;
  }

  const cached = paragraphCache.get(text);
  if (cached !== undefined) return cached;

  try {
    let processedText = text;

    // 0a. Convert HTML <sub> and <sup> tags into KaTeX math notation automatically
    processedText = processedText.replace(/([a-zA-Z0-9ΔδαβγλmπσθÎ”Î´Î±Î²Î³Î»Ï€ÏƒÎ¸_]+)\s*<sub>(.*?)<\/sub>/g, (_m, p1, p2) => `$${p1}_{${p2}}$`);
    processedText = processedText.replace(/([a-zA-Z0-9ΔδαβγλmπσθÎ”Î´Î±Î²Î³Î»Ï€ÏƒÎ¸_]+)\s*<sup>(.*?)<\/sup>/g, (_m, p1, p2) => `$${p1}^{${p2}}$`);
    processedText = processedText.replace(/<sub>(.*?)<\/sub>/g, (_m, p1) => `$_{${p1}}$`);
    processedText = processedText.replace(/<sup>(.*?)<\/sup>/g, (_m, p1) => `$^{${p1}}$`);

    // 0b. Pre-Sanitize dollar & backslash escaping glitches from LLM JSON output
    processedText = processedText.replace(/\\+\$\$+/g, '$');
    processedText = processedText.replace(/\\\$\\\$/g, '$');
    processedText = processedText.replace(/\\\$(?=[a-zA-Z0-9_\{\\\[\^\+\-])/g, '$');

    // Fix common LLM chemical typo like H_{2O} -> H_2O
    processedText = processedText.replace(/H_\{2O\}/g, 'H_2O');

    // Fix bare chemistry formula brackets e.g. "\[CoF6]^{3-}" -> "$[CoF6]^{3-}$"
    processedText = processedText.replace(/(^|[^\$\w\\])\\\[([A-Za-z0-9\(\)]+\]\^?\{?[0-9\+\-]*\}?)/gi, (_m, prefix, inner) => `${prefix}$${inner}$`);

    // 0d2. Unwrap math / markdown that the model mistakenly wrapped in backticks.
    // Models sometimes emit `$x$`, `$$eq$$`, `\Delta`, or `**bold**` inside inline
    // code spans â€” remark-math/markdown never parse inside <code>, leaving raw
    // syntax rendered as blue monospace. Unwrap only clearly math/markdown content;
    // legitimate code like `npm install` stays untouched.
    processedText = processedText.replace(/`([^`\n]{1,400})`/g, (match, inner: string) => {
      const isMathOrMarkdown =
        /\$\$?[\s\S]+?\$\$?/.test(inner) ||
        /\\[a-zA-Z]{2,}/.test(inner) ||
        /\*\*[^*]+\*\*/.test(inner) ||
        /~~[^~]+~~/.test(inner);
      return isMathOrMarkdown ? inner : match;
    });

    // 0d. Stray-backslash cleanup: drop \ when followed by whitespace or non-ASCII characters (e.g. \à¦—à¦¾à¦®à¦¾, \ ,)
    // Legitimate escapes (\$ \{ \} \\ \% \& \# \_) and ASCII commands (\Delta, \text, etc.) are untouched
    processedText = processedText.replace(/(^|[^\\])\\(?=[\s]|[^\x00-\x7F])/g, '$1');

    // 1. Isolate code blocks (fenced code blocks)
    const result = processedText.split(/(```[\s\S]*?```)/g).map(segment => {
      if (segment.startsWith('```')) return segment;

      // 2. Isolate existing math blocks safely using non-interfering Unicode private-use placeholders
      const mathBlocks: string[] = [];
      const pushMathBlock = (match: string) => {
        mathBlocks.push(match);
        return `\uE000MATH${mathBlocks.length - 1}\uE001`;
      };

      // Isolate display math $$...$$ and \[...\]
      let tempText = segment.replace(/(\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\])/g, pushMathBlock);

      // Isolate \(...\) bracket inline math
      tempText = tempText.replace(/(\\\([\s\S]*?\\\))/g, pushMathBlock);

      // Isolate bare LaTeX environments \begin{...}...\end{...}
      tempText = tempText.replace(/(^|[^\$\w\\])(\\begin\{(?:aligned|gathered|equation\*?|align\*?|matrix|bmatrix|pmatrix|vmatrix|Vmatrix|cases|gather\*?|multline\*?)\}[\s\S]*?\\end\{(?:aligned|gathered|equation\*?|align\*?|matrix|bmatrix|pmatrix|vmatrix|Vmatrix|cases|gather\*?|multline\*?)\})/g, (_m, prefix, match) => `${prefix}${pushMathBlock(`\n\n$$\n${match.trim()}\n$$\n\n`)}`);

      // Isolate single-line $...$ inline math (never span across newlines, currency-safe)
      tempText = isolateSingleLineInlineMath(tempText, pushMathBlock);

      // 3. Multi-line $...$ pairing: pair remaining $ signs across line breaks within a paragraph
      // gated on mathy content (contains \, ^, _, =, or math symbols), capped at ~600 chars.
      // Internal newlines flattened to spaces so the restored span is single-line.
      tempText = tempText.replace(/(^|[^\w\\])\$([^\$\s](?:[^\$]{0,598}?[^\$\s])?)\$(?!\w)/g, (match, prefix, inner) => {
        // Never pair across blank lines (paragraph breaks)
        if (inner.includes('\n\n') || inner.includes('\r\n\r\n')) {
          return match;
        }
        // Gated on mathy content: contains \, ^, _, =, or math symbols
        if (!/[\^\\_=\u00D7\u00F7\u2200-\u22FF]/.test(inner)) {
          return match;
        }
        // Flatten internal newlines to spaces
        const flattened = inner.replace(/\r?\n\s*/g, ' ');
        return `${prefix}${pushMathBlock(`$${flattened}$`)}`;
      });

      // Wrap bare \ce{} and \pu{} chemistry notation outside existing math blocks.
      {
        CE_PU_RE.lastIndex = 0;
        let res = '';
        let lastIdx = 0;
        let match;
        while ((match = CE_PU_RE.exec(tempText)) !== null) {
          res += tempText.slice(lastIdx, match.index);
          const cmd = match[1];
          let depth = 1;
          let j = match.index + match[0].length;
          while (j < tempText.length && depth > 0) {
            if (tempText[j] === '{') depth++;
            else if (tempText[j] === '}') depth--;
            j++;
          }
          if (depth === 0) {
            const formula = tempText.slice(match.index + match[0].length, j - 1);
            res += pushMathBlock(`$\\${cmd}{${formula}}$`);
            lastIdx = j;
          } else {
            res += tempText.slice(match.index);
            lastIdx = tempText.length;
            break;
          }
        }
        res += tempText.slice(lastIdx);
        tempText = res;
      }

      // 4. Auto-wrap bare scientific formulas / orbital configs / relations / LaTeX runs outside math blocks
      // Fix full math relations/equations e.g. "\Delta_t = \Delta_o", "\Delta_t = 4/9 \Delta_o", "CFSE = (-0.4 \times ...)"
      tempText = tempText.replace(/(^|[^\$\w\\])(CFSE|\\Delta_[a-zA-Z0-9]+|[a-zA-ZΔδλαβγπσθÎ”Î´Î»Î±Î²Î³Ï€ÏƒÎ¸]_[a-zA-Z0-9\{\}\^\+\-]+)\s*(=|\\approx|≈)\s*([^\$\n\|]+?)(?=[।;\n]|$|\|(?!\w))/g, (_m, prefix, lhs, rel, rhs) => {
        let rightClean = rhs.trim();
        // Convert fractions like 4/9 into \frac{4}{9} if surrounded by whitespace
        rightClean = rightClean.replace(/\b(\d+)\/(\d+)\b/g, '\\frac{$1}{$2}');
        rightClean = rightClean.replace(/(?:\\Delta|Δ|Î”)_([a-zA-Z0-9]+)/g, '\\Delta_{$1}');
        let leftClean = lhs.replace(/(?:\\Delta|Δ|Î”)_([a-zA-Z0-9]+)/g, '\\Delta_{$1}');
        const relClean = rel === '≈' ? '\\approx' : rel;
        return `${prefix}${pushMathBlock(`$${leftClean} ${relClean} ${rightClean}$`)}`;
      });

      // Fix bare chemical complex ions e.g. "[Fe(H_2O)_6]^{2+}", "[Fe(CN)_6]^{4-}", "[CoF6]^{3-}"
      tempText = tempText.replace(/(^|[^\$\w\\])\[([A-Z][a-zA-Z0-9\(\)\_\{\}\^]*)\]\^?\{?([0-9]*[\+\-][0-9]*)\}?(?!\$)/g, (_m, prefix, core, charge) => {
        const cleanCore = core.replace(/H_\{2O\}/g, 'H_2O');
        const cleanCharge = charge.replace(/^\{|\}$/g, '');
        return `${prefix}${pushMathBlock(`$[${cleanCore}]^{${cleanCharge}}$`)}`;
      });

      // Fix bare orbital electron configurations e.g. "t_{2g}^4 e_{g}^2", "t_{2g}^6 e_{g}^0"
      tempText = tempText.replace(/(^|[^\$\w\\])([a-zA-Z])_(\{?[a-zA-Z0-9\^\+\-]+\}?)\^(\{?[0-9\+\-]+\}?)\s+([a-zA-Z])_(\{?[a-zA-Z0-9\^\+\-]+\}?)\^(\{?[0-9\+\-]+\}?)(?!\$)/g, (_m, prefix, b1, s1, p1, b2, s2, p2) => {
        const cleanS1 = s1.replace(/^\{|\}$/g, '');
        const cleanP1 = p1.replace(/^\{|\}$/g, '');
        const cleanS2 = s2.replace(/^\{|\}$/g, '');
        const cleanP2 = p2.replace(/^\{|\}$/g, '');
        return `${prefix}${pushMathBlock(`$${b1}_{${cleanS1}}^{${cleanP1}} ${b2}_{${cleanS2}}^{${cleanP2}}$`)}`;
      });

      // Fix bare inequalities involving scientific symbols e.g. "\Delta < P", "\Delta_o < P", "\Delta_o > P"
      tempText = tempText.replace(/(^|[^\$\w])((?:\\Delta|[ΔδλαβγπσθÎ”Î´Î»Î±Î²Î³Ï€ÏƒÎ¸])(?:_[a-zA-Z0-9\{\}]+)?|[a-zA-Z0-9_\{\}\^\+\-]+|\\[a-zA-Z]+)\s*([<>]=?)\s*((?:\\Delta|[ΔδλαβγπσθÎ”Î´Î»Î±Î²Î³Ï€ÏƒÎ¸])(?:_[a-zA-Z0-9\{\}]+)?|[a-zA-Z0-9_\{\}\^\+\-]+|\\[a-zA-Z]+)(?!\$)/g, (fullMatch, prefix, p1, op, p2) => {
        if (p1.includes('\\') || p1.includes('_') || p1.includes('^') || /[ΔδλαβγπσθÎ”Î´]/.test(p1) || p2.includes('\\') || p2.includes('_') || p2.includes('^') || /[Δδλαβγπσθ]/.test(p2)) {
          return `${prefix}${pushMathBlock(`$${p1} ${op} ${p2}$`)}`;
        }
        return fullMatch;
      });

      // Fix bare Greek letter with subscript outside $...$ e.g. "Δ_o", "Δ_t", "\Delta_o", "\Delta_t", "\Delta_{o}"
      tempText = tempText.replace(/(^|[^\$\w])(?:\\Delta|[ΔÎ”])_([a-zA-Z0-9]+|\{[a-zA-Z0-9_\^\+\-]+\})(?!\$)/g, (_m, prefix, sub) => `${prefix}${pushMathBlock(`$\\Delta_{${sub.replace(/^\{|\}$/g, '')}}$`)}`);

      // Fix bare standalone Greek letters preceded by backslash e.g. "\Delta", "\alpha", "\beta", "\gamma", "\theta"
      tempText = tempText.replace(/(^|[^\$\w\\])(\\(?:Delta|delta|alpha|beta|gamma|theta|lambda|mu|pi|sigma|omega|Omega|phi|Phi|psi|Psi)(?:_(?:\{?[a-zA-Z0-9\^\+\-]+\}?))?)(?!\$)/g, (_m, prefix, full) => `${prefix}${pushMathBlock(`$${full}$`)}`);

      // Fix chemistry orbital notations e.g. "e^g", "e_g", "t_2g", "t_{2g}", "dxy", "dxz", "dyz", "dz2", "dx2-y2"
      tempText = tempText.replace(/(^|[^\$\w\\])(d(?:xy|xz|yz|x2|y2|z2|x\^2-y\^2|z\^2))\b(?!\$)/g, (fullMatch, prefix, orb) => {
        if (orb === 'dxy') return `${prefix}${pushMathBlock('$d_{xy}$')}`;
        if (orb === 'dxz') return `${prefix}${pushMathBlock('$d_{xz}$')}`;
        if (orb === 'dyz') return `${prefix}${pushMathBlock('$d_{yz}$')}`;
        if (orb === 'dz2' || orb === 'dz^2') return `${prefix}${pushMathBlock('$d_{z^2}$')}`;
        if (orb === 'dx2-y2' || orb === 'dx^2-y^2') return `${prefix}${pushMathBlock('$d_{x^2-y^2}$')}`;
        return fullMatch;
      });
      tempText = tempText.replace(/(^|[^\$\w\\])e\^g\b(?!\$)/g, (_m, prefix) => `${prefix}${pushMathBlock('$e_g$')}`);
      tempText = tempText.replace(/(^|[^\$\w\\])(e_g|t_\{2g\}|t_2g)\b(?!\$)/g, (_m, prefix, orb) => {
        if (orb === 'e_g') return `${prefix}${pushMathBlock('$e_g$')}`;
        return `${prefix}${pushMathBlock('$t_{2g}$')}`;
      });

      // Fix standalone bare orbitals with subscripts e.g. "e_g", "t_{2g}", "t_2", "d_{xy}", "d_{x^2-y^2}", "d_{z^2}"
      tempText = tempText.replace(/(^|[^\$\w\\])([a-zA-ZΔδλαβγπσθÎ”Î´Î»Î±Î²Î³Ï€ÏƒÎ¸])_(\{([a-zA-Z0-9\^\+\-\_\s]+)\}|[a-zA-Z0-9]+)(?!\$)/g, (_m, prefix, base, fullSub, bracedSub) => {
        const subVal = (bracedSub || fullSub).trim();
        return `${prefix}${pushMathBlock(`$${base}_{${subVal}}$`)}`;
      });

      // Fix standalone bare orbital electron powers e.g. "d^4", "d^7", "d^6", "s^2", "p^6"
      tempText = tempText.replace(/(^|[^\$\w\\])([spdf])\^([0-9]+|\{[0-9]+\})(?!\$)/g, (_m, prefix, base, pow) => {
        const cleanPow = pow.replace(/^\{|\}$/g, '');
        return `${prefix}${pushMathBlock(`$${base}^{${cleanPow}}$`)}`;
      });

      // Fix bare ions e.g. "Fe^{2+}", "Fe^{3+}", "F^-", "Cl^-", "CN^-"
      tempText = tempText.replace(/(^|[^\$\w\\])([A-Z][a-z]?(?:\d+)?)\^(\{?[0-9]*[\+\-][0-9]*\}?)(?!\$)/g, (_m, prefix, base, charge) => {
        const cleanCharge = charge.replace(/^\{|\}$/g, '');
        return `${prefix}${pushMathBlock(`$${base}^{${cleanCharge}}$`)}`;
      });

      // Fix standalone bare single letter orbital option "e" when in standalone options list
      tempText = tempText.replace(/^(\s*)e(\s*)$/g, (_m, s1, s2) => `${s1}${pushMathBlock('$e$')}${s2}`);

      // Bare LaTeX token chains (e.g. 27^\circ\text{C}, 8.31 \text{J}\cdot\text{mol}^{-1}\text{K}^{-1})
      // Requiring >= 2 LaTeX tokens to avoid false positives on prose \text{Note}
      tempText = tempText.replace(/(?:\\(?:[a-zA-Z]+|[\$#&%_{}]))(?:\{[^{}\n]*\})*|[a-zA-Z0-9\.\,\(\)\[\]\{\}\/\+\-\*\=\<\>\s\u00B0\u00D7\u00F7\u2200-\u22FF\u0370-\u03FF°·−–\^_]+/g, (candidate) => {
        if (candidate.includes('\uE000MATH')) {
          return candidate;
        }
        const latexMarkers = candidate.match(/\\[a-zA-Z]+|\^\{?[a-zA-Z0-9\+\-\*]+\}?|_\{?[a-zA-Z0-9\+\-\*]+\}?|[°·×÷]|\d+\/\d+/g);
        // A real LaTeX command must be present. Two bare inline superscripts
        // (`==a== x^1^ y^2^`) otherwise match purely on `^` and get swallowed
        // into a math block, which destroys both the highlight and the exponents.
        if (!latexMarkers || latexMarkers.length < 2 || !/\\[a-zA-Z]+/.test(candidate)) {
          return candidate;
        }
        const nonAsciiWords = candidate.match(/[\u0980-\u09FF]{2,}/g);
        if (nonAsciiWords && !candidate.includes('\\text{')) {
          return candidate;
        }
        const leadingSpace = candidate.match(/^\s*/)?.[0] || '';
        const trailingSpace = candidate.match(/\s*$/)?.[0] || '';
        const trimmed = candidate.trim();
        if (!trimmed) return candidate;
        return `${leadingSpace}${pushMathBlock(`$${trimmed}$`)}${trailingSpace}`;
      });

      tempText = tempText.replace(COMMON_CMD_RE, (_m, prefix, cmd) => `${prefix}${pushMathBlock(`$${cmd}$`)}`);
      tempText = tempText.replace(/(^|[^\\\$])\brightarrow\b/g, (_m, prefix) => `${prefix}${pushMathBlock('$\\rightarrow$')}`);

      // Protect unescaped inequality signs from crashing rehypeRaw (e.g. "x < 5" or "p < 0.001" or "a < b")
      // The trailing guard keeps it off HTML tags with attributes: in
      // "world <span style=...>" the tag name is followed by ` attr=`, which is
      // not the `a < b` shape this rule exists for.
      tempText = tempText.replace(/(\s)([a-zA-Z0-9_\.]+|\d+)\s*([<>]=?)\s*([a-zA-Z0-9_\.]+|\d+)(?=\s)(?!\s+[a-zA-Z_][\w-]*\s*=)/g, (_m, ws, p1, op, p2) => `${ws}${pushMathBlock(`$${p1} ${op} ${p2}$`)}`);

      // Clean up bare LaTeX text commands (\text{...}, \textbf{...}, \textit{...}) outside math (now only dissolves genuinely prose-level formatting)
      tempText = unwrapLatexTextOutsideMath(tempText);

      // Protect non-HTML generic type brackets like `<T>`, `<String>`, `Array<string>`, `Map<string, number>` from rehype-raw
      tempText = tempText.replace(/<([A-Z][a-zA-Z0-9_]*(?:,\s*[A-Z][a-zA-Z0-9_]*)*)>/g, '&lt;$1&gt;');
      tempText = tempText.replace(
        /(\b[A-Z][a-zA-Z0-9_]*)<([a-zA-Z_][a-zA-Z0-9_]*(?:\[\])?(?:\s*,\s*[a-zA-Z_][a-zA-Z0-9_]*(?:\[\])?)*)>/g,
        '$1&lt;$2&gt;'
      );

      // 5. Lone-dollar escaping: any remaining unpaired $ becomes \$ so prices ($100 to $200) render literally
      tempText = tempText.replace(/(\\\$)|(\$)/g, (_m, escaped) => escaped ?? '\\$');

      // 6. Restore math blocks and normalize their internal backslashes, unicode & Bengali KaTeX support
      let processed = tempText.replace(/\uE000MATH(\d+)\uE001/g, (_, index) => {
        const block = mathBlocks[parseInt(index, 10)];
        return block ? normalizeMathBlock(block) : '';
      });

      // 7. Normalize inline math
      return normalizeInlineMath(processed);
    }).join('');

    if (isCompleted || !isStreaming) {
      cacheSet(paragraphCache, PARAGRAPH_CACHE_MAX, text, result);
    }
    return result;
  } catch (err) {
    console.warn('[MarkdownRenderers] LaTeX preprocessing fell back to raw text:', err);
    return text;
  }
};

/**
 * In AI chat responses, 4-space or tab indentation on normal paragraphs, lists, and LaTeX equations
 * causes standard CommonMark to incorrectly parse regular text as Indented Code Blocks (<pre><code>).
 * This normalizes 4+ space leading indentation outside of fenced (```) code blocks down to 2 spaces,
 * preserving list nesting and structure without triggering raw code blocks.
 */
export function normalizeIndentedMarkdown(text: string): string {
  if (!text || (!text.includes('    ') && !text.includes('\t'))) return text;

  // Split on fenced code blocks (both ``` and ~~~, closed or open to EOF)
  const parts = text.split(/((?:```|~~~)[^\n]*\n[\s\S]*?(?:```|~~~|$))/g);
  return parts.map(part => {
    // If this part is a fenced code block, preserve its internal code whitespace untouched
    if (part.startsWith('```') || part.startsWith('~~~')) return part;

    // In normal markdown text outside code fences, 4+ spaces or tabs on non-list lines
    // trigger CommonMark Indented Code Blocks (<pre><code>). Normalize them while preserving
    // 2-space list continuations and nested list bullets.
    return part
      .replace(/^(?: {4,}|\t+)(?![-*+•\u2022\u2013\u2014] |\d+[.)] )/gm, '');
  }).join('');
}

export const preprocessLaTeX = (text: string, isStreaming = false) => {
  if (!text) return text;

  // 0. Unwrap math / markdown the model mistakenly wrapped in backticks outside
  // fenced code blocks, before segmentation can split an inline code span.
  text = unwrapBacktickedMathOutsideFences(text);

  // Fast-path: if text has neither explicit math delimiters nor bare scientific/LaTeX notation, return immediately
  const hasMathDelimiters =
    text.includes('$') ||
    text.includes('\\(') ||
    text.includes('\\[') ||
    text.includes('\\begin');

  const hasBareScientific =
    text.includes('\\') ||
    text.includes('Δ') ||
    text.includes('δ') ||
    text.includes('Î”') ||
    text.includes('Î´') ||
    text.includes('<sub') ||
    text.includes('<sup') ||
    text.includes('CFSE') ||
    text.includes('e^g') ||
    text.includes('e_g') ||
    text.includes('t_2g') ||
    (text.includes('_') && /(?:\b[a-zA-ZΔδλαβγπσθÎ”Î´Î»Î±Î²Î³Ï€ÏƒÎ¸]_|\bCFSE\b|H_\{2O\})/.test(text)) ||
    (text.includes('^') && /(?:\b[spdf]\^[0-9]|\^\{?[0-9\+\-]+\}?|\b[A-Z][a-z]?\^[0-9\+\-])/.test(text)) ||
    (text.includes('<') && /(?:<[A-Z][a-zA-Z0-9_]*(?:,\s*[A-Z][a-zA-Z0-9_]*)*>|\b[A-Z][a-zA-Z0-9_]*<[a-zA-Z_]|\s[a-zA-Z0-9_\.]+\s*<)/.test(text));

  if (!hasMathDelimiters && !hasBareScientific) {
    return text;
  }

  const normalized = normalizeIndentedMarkdown(text);

  const cached = latexCache.get(normalized);
  if (cached !== undefined) return cached;

  // The LaTeX heuristics are only safe on prose. Fences, display math, raw HTML
  // and blank runs are opaque: rewriting a `$` inside a shell snippet, or a
  // `\begin` inside a ```latex fence, is exactly the corruption this pipeline
  // exists to prevent. Blocks come from the shared lexer, so this agrees with
  // every other phase about where code starts and ends. Display-math blocks are
  // left alone too, because their delimiters were already re-homed by the
  // pipeline's math repair before this pass runs.
  const doc = lexMarkdown(normalized);
  const splices: Splice[] = [];
  const lastBlock = doc.blocks[doc.blocks.length - 1];

  for (const block of doc.blocks) {
    if (
      block.kind === 'fence' ||
      block.kind === 'displayMath' ||
      block.kind === 'html' ||
      block.kind === 'blank'
    ) {
      continue;
    }

    const raw = normalized.slice(block.start, block.end);
    if (!raw) continue;

    // Only the final block of a streaming message can be half-written; every
    // earlier block is complete and is processed as such.
    const isTail =
      isStreaming &&
      block === lastBlock &&
      !normalized.endsWith('\n\n') &&
      !/\n[ \t]*$/.test(normalized);

    const processed = preprocessLaTeXChunk(raw, isStreaming, !isTail);
    if (processed !== raw) {
      addSplice(splices, { start: block.start, end: block.end, text: processed, id: 'latex.text' });
    }
  }

  let result = applySplices(normalized, splices);

  // Final safety scrub: the preprocessing pipeline masks math with private-use-area
  // characters (\uE000-\uE003). If any mask marker ever leaks past restoration it
  // would render as tofu/blank glyphs, so strip them unconditionally.
  result = result.replace(/[\uE000-\uE003]/g, '');

  if (!isStreaming) {
    cacheSet(latexCache, LATEX_CACHE_MAX, normalized, result);
  }
  return result;
};
