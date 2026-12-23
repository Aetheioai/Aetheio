/*
 * Only OUTPUT modalities determine whether a model is non-text; multimodal
 * input models (vision/audio input) remain text chat models.
 */

export type NonTextKind =
  | 'embedding'
  | 'rerank'
  | 'image'
  | 'audio'
  | 'video'
  | 'moderation'
  | 'other';

const AGENT_PATTERN =
  /\bagent\b|deep-research|computer-use|\bantigravity\b|\bmariner\b|\boperator\b|project-\w+-preview/i;

const ROUTER_PATTERN = /\brouter\b|pareto|^auto(?:-|$)|^fusion$|^bodybuilder$|^free$/i;

const AGENT_OR_ROUTER_PATTERN = new RegExp(`${AGENT_PATTERN.source}|${ROUTER_PATTERN.source}`, 'i');

const MODERATION_PATTERN = /moderation|llama-guard|-guard-|shieldgemma|safeguard/i;

// Still applied when text output is declared; agentic chat models are left to the full classifier.
const META_MODEL_PATTERNS: ReadonlyArray<{ kind: NonTextKind; re: RegExp }> = [
  { kind: 'other', re: ROUTER_PATTERN },
  { kind: 'moderation', re: MODERATION_PATTERN },
];

const KIND_PATTERNS: ReadonlyArray<{ kind: NonTextKind; re: RegExp }> = [
  { kind: 'other', re: AGENT_OR_ROUTER_PATTERN },
  {
    kind: 'embedding',
    re: /\bembeds?\b|\bembedding\b|textembedding|multimodalembed|\bminilm\b|arctic-embed|granite-embedding|cohere-embed|\bbge\b|bge-|gte-|jina-embed|jina-embeddings|\bmxbai\b|nomic-embed|\bvoyage\b|text-similarity|text-search|code-search|multilingual-e5|-e5-|bge-m3/i,
  },
  { kind: 'rerank', re: /rerank|cross-encoder|\bcolbert\b/i },
  // Vision/vl/llava/moondream are deliberately omitted: they take image input and output text.
  {
    kind: 'image',
    re: /gpt-image|dall-e|\bimagen\b|-image-|image-generation|image$|stable-diffusion|\bsdxl\b|\bsd3\b|\bflux\b|seedream|kandinsky|hidream|qwen-image|playground-v|\bwanx\b/i,
  },
  {
    kind: 'audio',
    re: /\btts\b|tts-|-tts|\bspeech\b|speech-|-speech|\bvoice\b|whisper|transcrib|realtime|native-audio|audio-preview|gpt-4o-audio|gpt-audio|audio-dialog|\bsuno\b|musicgen|musiclm|\bmusic\b|stable-audio|\bbark\b|kokoro|parakeet|canary|\blive\b/i,
  },
  {
    kind: 'video',
    re: /\bveo\b|veo-|\bsora\b|sora-|runway|\bkling\b|\bluma\b|\bpika\b|wan2|hunyuan-video|ltx-video|cogvideo|mochi-|seedance|\bvidu\b/i,
  },
  { kind: 'moderation', re: MODERATION_PATTERN },
];

function normalizeIdForMatch(id: string): string {
  const tail = (id || '').trim().toLowerCase().split('/').pop() ?? '';
  return tail.replace(/:[a-z0-9._+-]+$/, '');
}

function matchPattern(id: string, patterns: ReadonlyArray<{ kind: NonTextKind; re: RegExp }>): NonTextKind | null {
  const haystack = normalizeIdForMatch(id);
  if (!haystack) return null;
  for (const { kind, re } of patterns) {
    if (re.test(haystack)) return kind;
  }
  return null;
}

function classifyModelName(id: string): NonTextKind | null {
  return matchPattern(id, KIND_PATTERNS);
}

function classifyMetaModelName(id: string): NonTextKind | null {
  return matchPattern(id, META_MODEL_PATTERNS);
}

// Handles both array outputs and OpenRouter's legacy "input->output" arrow string.
function parseDeclaredOutputModalities(raw: unknown): string[] | null {
  if (Array.isArray(raw)) {
    const out = raw
      .filter((v): v is string => typeof v === 'string')
      .map((v) => v.trim().toLowerCase())
      .filter(Boolean);
    return out.length > 0 ? out : null;
  }
  if (typeof raw === 'string') {
    const side = raw.includes('->') ? raw.split('->').pop() ?? '' : raw;
    const out = side
      .split(/[+|,]/)
      .map((v) => v.trim().toLowerCase())
      .filter(Boolean);
    return out.length > 0 ? out : null;
  }
  return null;
}

export function readDeclaredOutputModalities(entry: any): string[] | null {
  if (!entry || typeof entry !== 'object') return null;
  const architecture = entry.architecture ?? {};
  return (
    parseDeclaredOutputModalities(architecture.output_modalities) ??
    parseDeclaredOutputModalities(entry.output_modalities) ??
    parseDeclaredOutputModalities(architecture.modality)
  );
}

function kindFromModalities(outputs: string[]): NonTextKind | null {
  if (outputs.some((o) => o.includes('embed'))) return 'embedding';
  if (outputs.some((o) => o.includes('rerank'))) return 'rerank';
  if (outputs.some((o) => o.includes('image'))) return 'image';
  if (outputs.some((o) => o.includes('audio') || o.includes('speech'))) return 'audio';
  if (outputs.some((o) => o.includes('video'))) return 'video';
  if (outputs.some((o) => o !== 'text')) return 'other';
  return null;
}

function kindFromMethods(methods: string[]): NonTextKind | null {
  const joined = methods.join(' ').toLowerCase();
  if (joined.includes('embed')) return 'embedding';
  if (joined.includes('rerank')) return 'rerank';
  return null;
}

interface ModelClassificationInput {
  id: string;
  outputModalities?: string[] | null;
  supportedGenerationMethods?: unknown;
}

export function classifyModel(input: ModelClassificationInput): NonTextKind | null {
  const declared = input.outputModalities;
  if (declared && declared.length > 0) {
    return kindFromModalities(declared) ?? classifyMetaModelName(input.id);
  }

  // TTS and Live models also declare generateContent, so presence falls through to name matching.
  const methods = Array.isArray(input.supportedGenerationMethods)
    ? input.supportedGenerationMethods.filter((m): m is string => typeof m === 'string')
    : null;
  if (methods && methods.length > 0) {
    const canGenerate = methods.some((m) => /generatecontent/i.test(m));
    if (!canGenerate) {
      return kindFromMethods(methods) ?? classifyModelName(input.id) ?? 'other';
    }
  }

  return classifyModelName(input.id);
}

export function readDeclaredInputModalities(entry: any): string[] | null {
  if (!entry || typeof entry !== 'object') return null;
  const architecture = entry.architecture ?? {};
  const rawModality =
    typeof architecture.modality === 'string' && architecture.modality.includes('->')
      ? architecture.modality.split('->')[0]
      : null;
  return (
    parseDeclaredOutputModalities(architecture.input_modalities) ??
    parseDeclaredOutputModalities(entry.input_modalities) ??
    parseDeclaredOutputModalities(rawModality)
  );
}

// Missing declaration must not assume vision; over-advertising causes hard errors on text-only providers.
export function supportsImageInput(inputModalities: string[] | null | undefined): boolean {
  return Array.isArray(inputModalities) && inputModalities.some((m) => m.includes('image'));
}

export function partitionTextModels<T extends { nonText?: NonTextKind; id: string }>(
  models: T[],
  options: { includeNonText?: boolean; keep?: (model: T) => boolean } = {}
): { shown: T[]; hidden: T[] } {
  const shown: T[] = [];
  const hidden: T[] = [];
  for (const model of models) {
    const isNonText = Boolean(model.nonText);
    if (isNonText && !options.includeNonText && !options.keep?.(model)) {
      hidden.push(model);
    } else {
      shown.push(model);
    }
  }
  return { shown, hidden };
}
