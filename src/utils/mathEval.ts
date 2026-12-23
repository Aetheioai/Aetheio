/**
 * mathEval.ts — Safe math expression evaluation for Aetheio function plots.
 *
 * The chat model emits expression strings like "a*sin(x) + x^2/4" for the
 * `function` chart type. We must evaluate them in the browser WITHOUT
 * `eval`/`new Function` (CSP on the desktop build, plus untrusted input), so
 * this is a small tokenizer → recursive-descent parser → closure compiler.
 *
 * Supported grammar (precedence low → high):
 *   additive:      a + b,  a - b
 *   multiplicative:a * b,  a / b,  a % b,  implicit multiplication (2x, 2(x+1), x(x+1))
 *   unary:         -a, +a   (binds looser than ^, so -2^2 === -4)
 *   power:         a ^ b   (right-associative: 2^3^2 === 512)
 *   primary:       number, variable, constant, function call, (group)
 *
 * Implicit multiplication is resolved at token level: a NUMBER, ')' or a
 * non-function IDENT followed by a NUMBER, IDENT or '(' inserts '*'. A known
 * function name followed by '(' stays a call (sin(x)), while an unknown one
 * becomes multiplication (x(x+1) === x*(x+1)).
 */

export class MathEvalError extends Error {
  /** 0-based index into the source expression where the problem was found. */
  readonly position: number;
  constructor(message: string, position = 0) {
    super(message);
    this.name = 'MathEvalError';
    this.position = position;
  }
}

// ── Tokenizer ───────────────────────────────────────────────────────────────

type TokenType = 'num' | 'ident' | 'op' | 'lparen' | 'rparen' | 'comma';
interface Token {
  type: TokenType;
  value: string;
  pos: number;
}

const OPERATORS = new Set(['+', '-', '*', '/', '^', '%']);
const IDENT_START_RE = /[a-zA-Z_]/;
const IDENT_CHAR_RE = /[a-zA-Z_0-9]/;

function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') { i++; continue; }

    if (ch >= '0' && ch <= '9') {
      const start = i;
      while (i < src.length && ((src[i] >= '0' && src[i] <= '9') || src[i] === '.')) i++;
      // Scientific notation: 1.5e3 (e must be followed by digits/sign+digits)
      if (src[i] === 'e' || src[i] === 'E') {
        let j = i + 1;
        if (src[j] === '+' || src[j] === '-') j++;
        if (src[j] >= '0' && src[j] <= '9') {
          while (j < src.length && src[j] >= '0' && src[j] <= '9') j++;
          i = j;
        }
      }
      const text = src.slice(start, i);
      if (Number.isNaN(Number(text))) throw new MathEvalError(`Invalid number "${text}"`, start);
      tokens.push({ type: 'num', value: text, pos: start });
      continue;
    }

    if (IDENT_START_RE.test(ch)) {
      const start = i;
      while (i < src.length && IDENT_CHAR_RE.test(src[i])) i++;
      tokens.push({ type: 'ident', value: src.slice(start, i), pos: start });
      continue;
    }

    if (ch === '(') { tokens.push({ type: 'lparen', value: ch, pos: i }); i++; continue; }
    if (ch === ')') { tokens.push({ type: 'rparen', value: ch, pos: i }); i++; continue; }
    if (ch === ',') { tokens.push({ type: 'comma', value: ch, pos: i }); i++; continue; }

    if (OPERATORS.has(ch) || ch === '×' || ch === '÷' || ch === '−') {
      // Normalize unicode math operators the model sometimes emits.
      const norm = ch === '×' ? '*' : ch === '÷' ? '/' : ch === '−' ? '-' : ch;
      tokens.push({ type: 'op', value: norm, pos: i });
      i++;
      continue;
    }

    if (ch === 'π') { tokens.push({ type: 'ident', value: 'pi', pos: i }); i++; continue; }

    throw new MathEvalError(`Unexpected character "${ch}"`, i);
  }
  return tokens;
}

// ── Known functions & constants ─────────────────────────────────────────────

/** Multi-arg aware: min/max/pow/atan2 take 2+, everything else 1 (or 0). */
const FUNCTIONS: Record<string, (...args: number[]) => number> = {
  sin: Math.sin, cos: Math.cos, tan: Math.tan,
  asin: Math.asin, acos: Math.acos, atan: Math.atan,
  sinh: Math.sinh, cosh: Math.cosh, tanh: Math.tanh,
  asinh: Math.asinh, acosh: Math.acosh, atanh: Math.atanh,
  sqrt: Math.sqrt, cbrt: Math.cbrt, abs: Math.abs, exp: Math.exp,
  log: Math.log, ln: Math.log, log10: Math.log10, log2: Math.log2,
  floor: Math.floor, ceil: Math.ceil, round: Math.round, sign: Math.sign,
  min: (...a) => Math.min(...a), max: (...a) => Math.max(...a),
  pow: (a, b) => Math.pow(a, b), atan2: (a, b) => Math.atan2(a, b),
};

const CONSTANTS: Record<string, number> = {
  pi: Math.PI, e: Math.E, tau: Math.PI * 2, phi: (1 + Math.sqrt(5)) / 2,
};

// ── AST ─────────────────────────────────────────────────────────────────────

type Node =
  | { kind: 'num'; value: number }
  | { kind: 'const'; value: number }
  | { kind: 'var'; name: string }
  | { kind: 'unary'; op: '-' | '+'; arg: Node }
  | { kind: 'binary'; op: '+' | '-' | '*' | '/' | '%' | '^'; left: Node; right: Node }
  | { kind: 'call'; fn: (...args: number[]) => number; args: Node[] };

// ── Parser ──────────────────────────────────────────────────────────────────

function parse(tokens: Token[], src: string): Node {
  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];

  function parseAdditive(): Node {
    let left = parseMultiplicative();
    for (;;) {
      const t = peek();
      if (t?.type === 'op' && (t.value === '+' || t.value === '-')) {
        next();
        left = { kind: 'binary', op: t.value as '+' | '-', left, right: parseMultiplicative() };
      } else return left;
    }
  }

  function parseMultiplicative(): Node {
    let left = parseUnary();
    for (;;) {
      const t = peek();
      if (t?.type === 'op' && (t.value === '*' || t.value === '/' || t.value === '%')) {
        next();
        left = { kind: 'binary', op: t.value as '*' | '/' | '%', left, right: parseUnary() };
      } else if (t && (t.type === 'num' || t.type === 'lparen' || t.type === 'ident')) {
        // Implicit multiplication: 2x, 2(x+1), )( , x sin(x), (a)(b), 3sin(x).
        // Any identifier qualifies — parsePrimary still treats known functions
        // followed by '(' as calls, so nothing is mis-parsed as multiplication.
        left = { kind: 'binary', op: '*', left, right: parseUnary() };
      } else return left;
    }
  }

  function parseUnary(): Node {
    const t = peek();
    if (t?.type === 'op' && (t.value === '-' || t.value === '+')) {
      next();
      return { kind: 'unary', op: t.value as '-' | '+', arg: parseUnary() };
    }
    return parsePower();
  }

  function parsePower(): Node {
    const base = parsePrimary();
    const t = peek();
    if (t?.type === 'op' && t.value === '^') {
      next();
      // Right-associative: parseUnary (not parsePrimary) so 2^-1 and 2^3^2 work.
      return { kind: 'binary', op: '^', left: base, right: parseUnary() };
    }
    return base;
  }

  function parsePrimary(): Node {
    const t = next();
    if (!t) throw new MathEvalError('Unexpected end of expression', src.length);

    if (t.type === 'num') return { kind: 'num', value: Number(t.value) };

    if (t.type === 'ident') {
      const fn = FUNCTIONS[t.value];
      const after = peek();
      if (fn && after?.type === 'lparen') {
        next();
        const args: Node[] = [];
        if (peek()?.type !== 'rparen') {
          args.push(parseAdditive());
          while (peek()?.type === 'comma') { next(); args.push(parseAdditive()); }
        }
        const close = next();
        if (!close || close.type !== 'rparen') throw new MathEvalError('Missing ")"', t.pos);
        return { kind: 'call', fn, args };
      }
      if (fn && after?.type !== 'lparen') {
        // Function without parens: allow "sin x" style? Ambiguous — reject.
        throw new MathEvalError(`Function "${t.value}" needs parentheses: ${t.value}(…)`, t.pos);
      }
      if (t.value in CONSTANTS) return { kind: 'const', value: CONSTANTS[t.value] };
      return { kind: 'var', name: t.value };
    }

    if (t.type === 'lparen') {
      const inner = parseAdditive();
      const close = next();
      if (!close || close.type !== 'rparen') throw new MathEvalError('Missing ")"', t.pos);
      return inner;
    }

    throw new MathEvalError(`Unexpected "${t.value}"`, t.pos);
  }

  const ast = parseAdditive();
  if (pos < tokens.length) {
    throw new MathEvalError(`Unexpected "${tokens[pos].value}" after expression`, tokens[pos].pos);
  }
  return ast;
}

// ── Compiler ────────────────────────────────────────────────────────────────

type Vars = Record<string, number>;

function compileNode(node: Node): (vars: Vars) => number {
  switch (node.kind) {
    case 'num': {
      const v = node.value;
      return () => v;
    }
    case 'const': {
      const v = node.value;
      return () => v;
    }
    case 'var': {
      const name = node.name;
      return (vars) => {
        const v = vars[name];
        if (v === undefined) {
          throw new MathEvalError(`Unknown variable "${name}"`);
        }
        return v;
      };
    }
    case 'unary': {
      const arg = compileNode(node.arg);
      if (node.op === '-') return (vars) => -arg(vars);
      return (vars) => +arg(vars);
    }
    case 'binary': {
      const left = compileNode(node.left);
      const right = compileNode(node.right);
      switch (node.op) {
        case '+': return (vars) => left(vars) + right(vars);
        case '-': return (vars) => left(vars) - right(vars);
        case '*': return (vars) => left(vars) * right(vars);
        case '/': return (vars) => left(vars) / right(vars);
        case '%': return (vars) => left(vars) % right(vars);
        case '^': return (vars) => Math.pow(left(vars), right(vars));
      }
    }
    case 'call': {
      const fn = node.fn;
      const args = node.args.map(compileNode);
      if (args.length === 1) {
        const a0 = args[0];
        return (vars) => fn(a0(vars));
      }
      return (vars) => fn(...args.map((a) => a(vars)));
    }
  }
  throw new MathEvalError('Invalid expression tree');
}

interface CompiledExpression {
  source: string;
  /** Variables the expression needs (e.g. ['x','a']). Computed at compile time. */
  variables: string[];
  /** Evaluate. Throws MathEvalError on unknown variables; may return NaN/±Infinity. */
  evaluate(vars: Vars): number;
}

/**
 * Compile an expression string once; evaluate it many times.
 * Throws MathEvalError with position info on syntax errors.
 */
export function compileExpression(source: string): CompiledExpression {
  const tokens = tokenize(source);
  if (tokens.length === 0) throw new MathEvalError('Empty expression', 0);
  const ast = parse(tokens, source);
  const vars: string[] = [];
  (function collect(n: Node) {
    switch (n.kind) {
      case 'var': if (!vars.includes(n.name)) vars.push(n.name); break;
      case 'unary': collect(n.arg); break;
      case 'binary': collect(n.left); collect(n.right); break;
      case 'call': n.args.forEach(collect); break;
      default: break;
    }
  })(ast);
  const evaluate = compileNode(ast);
  return { source, variables: vars, evaluate: (v) => evaluate(v) };
}

// ── Numeric helpers ─────────────────────────────────────────────────────────

/**
 * Evaluate f over [min, max] at `n` evenly spaced points.
 * Returns x/y pairs with y = NaN where the function is undefined.
 */
export function sampleFunction(
  fn: (x: number) => number,
  min: number,
  max: number,
  n = 480
): Array<{ x: number; y: number }> {
  if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) return [];
  const out: Array<{ x: number; y: number }> = [];
  const step = (max - min) / Math.max(1, n - 1);
  for (let i = 0; i < n; i++) {
    const x = min + i * step;
    let y: number;
    try { y = fn(x); } catch { y = NaN; }
    out.push({ x, y: typeof y === 'number' ? y : NaN });
  }
  return out;
}

/** Central-difference numerical derivative with adaptive step. */
export function derivativeAt(fn: (x: number) => number, x: number): number {
  const h = Math.max(1e-7, Math.abs(x) * 1e-7);
  let f1: number, f2: number;
  try { f1 = fn(x + h); f2 = fn(x - h); } catch { return NaN; }
  if (!Number.isFinite(f1) || !Number.isFinite(f2)) {
    // Fall back to one-sided near domain edges/discontinuities.
    try {
      const f0 = fn(x);
      const f3 = fn(x + 2 * h);
      if (Number.isFinite(f0) && Number.isFinite(f3)) return (f3 - f0) / (2 * h);
    } catch { /* ignore */ }
    return NaN;
  }
  return (f1 - f2) / (2 * h);
}

/**
 * Roots of f on [min, max] via sign-change scan + bisection.
 * Sign changes that hit a pole (|Δy| huge, e.g. tan) are rejected by requiring
 * the bisected |f(root)| to be small.
 */
export function findRoots(
  fn: (x: number) => number,
  min: number,
  max: number,
  samples = 600,
  maxRoots = 12
): number[] {
  const pts = sampleFunction(fn, min, max, samples);
  const roots: number[] = [];
  const push = (r: number) => {
    if (roots.every((x) => Math.abs(x - r) > (max - min) * 1e-4)) roots.push(r);
  };
  for (let i = 1; i < pts.length && roots.length < maxRoots; i++) {
    const a = pts[i - 1], b = pts[i];
    if (!Number.isFinite(a.y) || !Number.isFinite(b.y)) continue;
    if (a.y === 0) { push(a.x); continue; }
    if (a.y * b.y < 0) {
      let lo = a.x, hi = b.x, flo = a.y;
      for (let k = 0; k < 60; k++) {
        const mid = (lo + hi) / 2;
        let fm: number;
        try { fm = fn(mid); } catch { break; }
        if (!Number.isFinite(fm)) break;
        if (Math.abs(fm) < 1e-12) { lo = mid; break; }
        if (flo * fm < 0) hi = mid; else { lo = mid; flo = fm; }
      }
      const root = (lo + hi) / 2;
      try {
        const fr = fn(root);
        if (Number.isFinite(fr) && Math.abs(fr) < 1e-4 * Math.max(1, Math.abs(a.y) + Math.abs(b.y))) push(root);
      } catch { /* ignore */ }
    }
  }
  return roots;
}

/**
 * X values where f(x) === g(x) on [min, max] (sign changes of f−g + bisection).
 */
export function findIntersections(
  f: (x: number) => number,
  g: (x: number) => number,
  min: number,
  max: number,
  samples = 600,
  maxPoints = 12
): number[] {
  return findRoots((x) => {
    const a = f(x), b = g(x);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return NaN;
    return a - b;
  }, min, max, samples, maxPoints);
}

/** Percentile of finite values (linear interpolation). Empty → NaN. */
export function percentileFinite(values: number[], p: number): number {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (sorted.length === 0) return NaN;
  if (sorted.length === 1) return sorted[0];
  const idx = (sorted.length - 1) * Math.min(1, Math.max(0, p));
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}
