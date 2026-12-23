/**
 * Pure LaTeX helpers for the in-app KaTeX renderer (MathRenderers.tsx).
 * No runtime dependencies so it can be imported from chat-critical bundles.
 */

/**
 * KaTeX macros — fixes the most common LaTeX shorthands LLMs emit that
 * vanilla KaTeX does not understand (number sets, degree, units, angles, delimiters…).
 */
export const KATEX_MACROS: Record<string, string> = {
  '\\R': '\\mathbb{R}',
  '\\N': '\\mathbb{N}',
  '\\Z': '\\mathbb{Z}',
  '\\Q': '\\mathbb{Q}',
  '\\C': '\\mathbb{C}',
  '\\degree': '^{\\circ}',
  '\\deg': '^{\\circ}',
  '\\angstrom': '\\text{Å}',
  '\\micro': '\\text{µ}',
  '\\ohm': '\\Omega',
  '\\mho': '\\Omega',
  '\\ohmu': '\\mu\\Omega',
  '\\unit': '\\text',
  // LLM shorthand the chat + DOCX pipelines both hit.
  '\\bm': '\\boldsymbol',
  '\\bold': '\\mathbf',
  '\\bb': '\\mathbb',
  '\\cal': '\\mathcal',
  '\\frak': '\\mathfrak',
  '\\half': '\\frac{1}{2}',
  '\\third': '\\frac{1}{3}',
  '\\quarter': '\\frac{1}{4}',
  '\\textdegree': '^\\circ',
  '\\textpm': '\\pm',
  '\\texttimes': '\\times',
  '\\textmu': '\\text{µ}',
  '\\pct': '\\text{%}',
  '\\argmax': '\\operatorname*{arg\\,max}',
  '\\argmin': '\\operatorname*{arg\\,min}',
  '\\softmax': '\\operatorname{softmax}',
  '\\relu': '\\operatorname{ReLU}',
  '\\ReLU': '\\operatorname{ReLU}',
  '\\sigmoid': '\\operatorname{sigmoid}',
  '\\var': '\\operatorname{Var}',
  '\\cov': '\\operatorname{Cov}',
  '\\corr': '\\operatorname{Corr}',
  '\\coloneqq': ':=',
  '\\eqqcolon': '=:',
  '\\iint': '\\int\\!\\!\\int',
  '\\iiint': '\\int\\!\\!\\int\\!\\!\\int',
  '\\idotsint': '\\int\\!\\cdots\\!\\int',
  '\\slashed': '{\\rlap{/}#1}',
  '\\slash': '{\\rlap{/}#1}',
  '\\Tr': '\\operatorname{Tr}',
  '\\tr': '\\operatorname{tr}',
  '\\rank': '\\operatorname{rank}',
  '\\diag': '\\operatorname{diag}',
  '\\ind': '\\operatorname{ind}',
  '\\ch': '\\operatorname{ch}',
  '\\Td': '\\operatorname{Td}',
  '\\bra': '\\left\\langle{#1}\\right|',
  '\\ket': '\\left|{#1}\\right\\rangle',
  '\\braket': '\\left\\langle{#1}\\middle|{#2}\\right\\rangle',
  // Common probability, ML, calculus, and delimiter shorthands LLMs emit.
  '\\E': '\\mathbb{E}',
  '\\Prob': '\\mathbb{P}',
  '\\Var': '\\operatorname{Var}',
  '\\Cov': '\\operatorname{Cov}',
  '\\Bias': '\\operatorname{Bias}',
  '\\MSE': '\\operatorname{MSE}',
  '\\KL': '\\operatorname{KL}',
  '\\sgn': '\\operatorname{sgn}',
  '\\sign': '\\operatorname{sign}',
  '\\Span': '\\operatorname{span}',
  '\\id': '\\operatorname{id}',
  '\\Id': '\\operatorname{Id}',
  '\\eps': '\\varepsilon',
  '\\veps': '\\varepsilon',
  '\\vphi': '\\varphi',
  '\\grad': '\\nabla',
  '\\curl': '\\nabla\\times',
  '\\dd': '\\mathrm{d}',
  '\\abs': '\\left|#1\\right|',
  '\\norm': '\\left\\|#1\\right\\|',
  '\\floor': '\\left\\lfloor#1\\right\\rfloor',
  '\\ceil': '\\left\\lceil#1\\right\\rceil',
  '\\set': '\\left\\{#1\\right\\}',
  '\\inner': '\\left\\langle#1,#2\\right\\rangle',
  '\\sech': '\\operatorname{sech}',
  '\\csch': '\\operatorname{csch}',
  '\\independent': '\\perp\\!\\!\\!\\perp',
  '\\triangleq': '\\stackrel{\\triangle}{=}',
};

const TEXT_CMD_RE = /\\(?:text[a-z]*|operatorname\*?)\{/y;
const UNESCAPED_TEXT_SPECIAL_RE = /(\\[_%&#])|([_%&#])/g;
const EXCESS_BACKSLASH_RE = /\\\\{2,}(?=[a-zA-Z])/g;
const UNSUPPORTED_ENV_RE =
  /\\(begin|end)\{(align\*?|gather\*?|eqnarray\*?|flalign\*?|multline\*?|alignat\*?|equation\*?|tabular|split)\}/g;
const SUBEQUATIONS_RE = /\\(?:begin|end)\{subequations\}/g;
const LABEL_RE = /\\label\{[^{}]*\}/g;
const NONUMBER_RE = /\\(?:nonumber|notag)(?![a-zA-Z])/g;
const STARRED_ENV_RE = /\\(begin|end)\{(\w+)\*\}/g;
const DELIM_TOKEN_RE = /\\(left|right)(?![a-zA-Z])/g;

const ENV_MAP: Record<string, string> = {
  'align*': 'aligned',
  align: 'aligned',
  'eqnarray*': 'aligned',
  eqnarray: 'aligned',
  'flalign*': 'aligned',
  split: 'aligned',
  'gather*': 'gathered',
  gather: 'gathered',
  'multline*': 'gathered',
  multline: 'gathered',
  'equation*': 'gathered',
  equation: 'gathered',
  alignat: 'alignedat',
  'alignat*': 'alignedat',
  tabular: 'matrix',
};

function escapeSpecialInText(src: string): string {
  let result = '';
  let i = 0;
  while (i < src.length) {
    let match: RegExpExecArray | null = null;
    if (src[i] === '\\') {
      TEXT_CMD_RE.lastIndex = i;
      match = TEXT_CMD_RE.exec(src);
    }
    if (match) {
      const prefix = match[0];
      result += prefix;
      i += prefix.length;
      let depth = 1;
      let inner = '';
      while (i < src.length && depth > 0) {
        if (src[i] === '\\' && i + 1 < src.length) {
          inner += src[i] + src[i + 1];
          i += 2;
          continue;
        }
        if (src[i] === '{') {
          depth++;
        } else if (src[i] === '}') {
          depth--;
          if (depth === 0) {
            i++;
            break;
          }
        }
        inner += src[i];
        i++;
      }
      const escaped = inner.replace(UNESCAPED_TEXT_SPECIAL_RE, (_m, already, ch) => already ?? `\\${ch}`);
      result += escaped + (depth === 0 ? '}' : '');
    } else {
      result += src[i];
      i++;
    }
  }
  return result;
}

export function sanitizeTex(raw: string): string {
  let t = raw.trim();
  if (!t) return t;

  t = t
    .replace(EXCESS_BACKSLASH_RE, '\\')
    .replace(UNSUPPORTED_ENV_RE, (_, kind, env) => `\\${kind}{${ENV_MAP[env]}}`)
    .replace(SUBEQUATIONS_RE, '')
    .replace(LABEL_RE, '')
    .replace(NONUMBER_RE, '')
    .replace(STARRED_ENV_RE, '\\$1{$2}');

  t = escapeSpecialInText(t);

  // Track running \left/\right balance outside \text{...} so out-of-order
  // \right tokens are prefixed rather than blindly appending \right. at EOF.
  let delimDepth = 0;
  let extraLeadingLeft = 0;
  let inText = 0;
  let textBraceDepth = 0;
  for (let i = 0; i < t.length; i++) {
    if (inText === 0 && t[i] === '\\') {
      TEXT_CMD_RE.lastIndex = i;
      const tm = TEXT_CMD_RE.exec(t);
      if (tm) {
        inText = 1;
        textBraceDepth = 1;
        i += tm[0].length - 1;
        continue;
      }
      DELIM_TOKEN_RE.lastIndex = i;
      const dm = DELIM_TOKEN_RE.exec(t);
      if (dm && dm.index === i) {
        if (dm[1] === 'left') delimDepth++;
        else if (delimDepth > 0) delimDepth--;
        else extraLeadingLeft++;
        i += dm[0].length - 1;
        continue;
      }
      i++;
      continue;
    }
    if (inText > 0) {
      if (t[i] === '\\' && i + 1 < t.length) {
        i++;
      } else if (t[i] === '{') {
        textBraceDepth++;
      } else if (t[i] === '}') {
        textBraceDepth--;
        if (textBraceDepth === 0) inText = 0;
      }
    }
  }
  if (delimDepth > 0) t += '\\right.'.repeat(delimDepth);
  if (extraLeadingLeft > 0) t = '\\left.'.repeat(extraLeadingLeft) + t;

  // LLMs frequently drop a closing brace on the final group (e.g. "\frac{a}{b").
  let open = 0;
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '\\') {
      i++;
      continue;
    }
    if (t[i] === '{') open++;
    else if (t[i] === '}') open--;
  }
  if (open > 0) t += '}'.repeat(open);
  else if (open < 0) t = '{'.repeat(-open) + t;

  return t;
}
