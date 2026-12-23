import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * The app theme is class-driven (`.dark` on <html>). Deliberately never falls
 * back to the OS color scheme: doing so renders light-mode diagrams with dark
 * palettes on a machine set to dark.
 */
export function isDarkTheme(): boolean {
  return typeof document !== 'undefined' && document.documentElement.classList.contains('dark');
}

// LaTeX commands starting with b/f/n/r/t/u that collide with JSON escapes (\b, \f, \n, \r, \t, \u).
const LATEX_BFNRTU_RE = /^(?:frac|flat|forall|frown|foot|beta|bar|mathbf|mathbb|mathcal|begin|bf|big|Big|bigg|Bigg|binom|bmatrix|bmod|bullet|bot|backslash|boldsymbol|nu|nabla|neq|ne|notin|neg|not|ni|natural|nearrow|nwarrow|normalsize|norm|rho|rightarrow|Rightarrow|rightharpoonup|rightharpoondown|rightleftharpoons|right|rangle|rfloor|rceil|real|Re|root|theta|tau|times|text|textbf|textit|texttt|textsf|to|top|tan|tanh|tilde|triangle|triangleq|tag|tbinom|upsilon|underline|underbrace|underleftarrow|underrightarrow|uparrow|Uparrow|updownarrow|Updownarrow|unit)\b/i;
const UNICODE_ESCAPE_RE = /^u[0-9a-fA-F]{4}/;
const JSON_CONTROL_ESCAPE_RE = /^[bfnrt]/;
const FULL_JSON_FENCE_RE = /^```(?:json)?\s*([\s\S]*?)\s*```$/i;

function repairUnescapedBackslashes(str: string): string {
  let result = '';
  let inString: false | '"' | "'" = false;
  let i = 0;

  while (i < str.length) {
    const char = str[i];

    if (!inString) {
      if (char === '"' || char === "'") {
        inString = char;
      }
      result += char;
      i++;
      continue;
    }

    if (char === inString) {
      inString = false;
      result += char;
      i++;
      continue;
    }

    if (char === '\\') {
      const rest = str.slice(i + 1);

      if (rest.startsWith('\\')) {
        result += '\\\\';
        i += 2;
        continue;
      }

      if (rest.startsWith(inString)) {
        result += '\\' + inString;
        i += 2;
        continue;
      }

      if (rest.startsWith('/')) {
        result += '\\/';
        i += 2;
        continue;
      }

      if (LATEX_BFNRTU_RE.test(rest)) {
        result += '\\\\';
        i++;
        continue;
      }

      const unicodeMatch = rest.match(UNICODE_ESCAPE_RE);
      if (unicodeMatch) {
        result += '\\' + unicodeMatch[0];
        i += 1 + unicodeMatch[0].length;
        continue;
      }

      if (JSON_CONTROL_ESCAPE_RE.test(rest)) {
        result += '\\' + rest[0];
        i += 2;
        continue;
      }

      result += '\\\\';
      i++;
      continue;
    }

    result += char;
    i++;
  }

  return result;
}

function repairJsonSyntax(str: string): string {
  return str
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^([^"':]*)\/\/.*$/gm, '$1')
    .replace(/,\s*([}\]])/g, '$1')
    .replace(/:\s*'([^']*)'/g, ': "$1"')
    .replace(/([{,]\s*)['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\s*:/g, '$1"$2":');
}

/**
 * Auto-closes incomplete JSON brackets and quotes truncated during streaming.
 */
function autoCloseIncompleteJson(jsonStr: string): string {
  let str = jsonStr.trim();
  let inString = false;
  let isEscaped = false;
  const stack: string[] = [];

  for (let i = 0; i < str.length; i++) {
    const char = str[i];
    if (isEscaped) {
      isEscaped = false;
      continue;
    }
    if (char === '\\') {
      isEscaped = true;
      continue;
    }
    if (char === '"') {
      inString = !inString;
      continue;
    }
    if (!inString) {
      if (char === '{' || char === '[') {
        stack.push(char);
      } else if (char === '}' && stack[stack.length - 1] === '{') {
        stack.pop();
      } else if (char === ']' && stack[stack.length - 1] === '[') {
        stack.pop();
      }
    }
  }

  if (inString) {
    str += '"';
  }

  str = str.replace(/,\s*$/, '');

  while (stack.length > 0) {
    const openChar = stack.pop();
    if (openChar === '{') str += '}';
    else if (openChar === '[') str += ']';
  }

  return str;
}

/**
 * Extracts the first balanced { ... } or [ ... ] block while respecting string quotes and escapes.
 */
function extractFirstBalancedBlock(str: string): string | null {
  const start = str.search(/[[{]/);
  if (start === -1) return null;

  const openChar = str[start];
  const closeChar = openChar === '{' ? '}' : ']';
  let depth = 0;
  let inString: false | '"' | "'" = false;
  let isEscaped = false;

  for (let i = start; i < str.length; i++) {
    const ch = str[i];

    if (isEscaped) {
      isEscaped = false;
      continue;
    }

    if (ch === '\\') {
      isEscaped = true;
      continue;
    }

    if (!inString) {
      if (ch === '"' || ch === "'") {
        inString = ch;
      } else if (ch === openChar) {
        depth++;
      } else if (ch === closeChar) {
        depth--;
        if (depth === 0) {
          return str.slice(start, i + 1);
        }
      }
    } else if (ch === inString) {
      inString = false;
    }
  }

  return null;
}

/**
 * Resiliently parse JSON embedded in code fences or containing unescaped LaTeX
 * backslashes and minor LLM formatting issues.
 */
export function parseStructuredJson<T = any>(raw: string): T {
  const input = (raw ?? '').trim();
  if (!input) throw new SyntaxError('Empty content');

  let cleaned = input;
  const fullFenceMatch = cleaned.match(FULL_JSON_FENCE_RE);
  if (fullFenceMatch) {
    cleaned = fullFenceMatch[1].trim();
  } else {
    cleaned = cleaned.replace(/^```(?:json)?\s*\n?/i, '').replace(/\n?\s*```\s*$/i, '').trim();
  }

  if (!cleaned) throw new SyntaxError('Empty content after stripping code fence');

  try {
    return JSON.parse(cleaned) as T;
  } catch {
  }

  const withEscapedBackslashes = repairUnescapedBackslashes(cleaned);
  try {
    return JSON.parse(withEscapedBackslashes) as T;
  } catch {
  }

  try {
    return JSON.parse(repairUnescapedBackslashes(repairJsonSyntax(withEscapedBackslashes))) as T;
  } catch {
  }

  const autoClosed = autoCloseIncompleteJson(withEscapedBackslashes);
  if (autoClosed !== withEscapedBackslashes) {
    try {
      return JSON.parse(autoClosed) as T;
    } catch {
    }
  }

  const balanced = extractFirstBalancedBlock(cleaned) || extractFirstBalancedBlock(withEscapedBackslashes);
  if (balanced) {
    try {
      return JSON.parse(balanced) as T;
    } catch {
      try {
        return JSON.parse(repairUnescapedBackslashes(balanced)) as T;
      } catch {
        try {
          return JSON.parse(repairJsonSyntax(repairUnescapedBackslashes(balanced))) as T;
        } catch {
        }
      }
    }
  }

  throw new SyntaxError('Could not parse JSON content');
}
