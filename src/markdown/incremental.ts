// Only the tail is re-processed while streaming; completed prefix segments stay cached.
import { prepareMarkdownDocument } from './pipeline';
import { repairTrailingWorkspaceDirective } from './repairs/links';
import { splitStreamingMarkdown } from './stream';
import type { FenceDecision } from './types';

export interface MarkdownPipelineState {
  input: string;
  rawSegments: string[];
  processedSegments: string[];
  tail: string;
  // Keyed by tail-local opener offset so an open fence doesn't flip verdicts mid-stream.
  tailFenceDecisions: Map<number, FenceDecision>;
}

export function createPipelineState(): MarkdownPipelineState {
  return {
    input: '',
    rawSegments: [],
    processedSegments: [],
    tail: '',
    tailFenceDecisions: new Map(),
  };
}

interface IncrementalResult {
  output: string;
  segments: string[];
  tail: string;
  state: MarkdownPipelineState;
}

export function prepareMarkdownIncremental(
  text: string,
  isStreaming: boolean,
  state: MarkdownPipelineState,
  mathPass?: (chunk: string, isStreaming: boolean) => string
): IncrementalResult {
  if (!text) {
    return { output: '', segments: [], tail: '', state: createPipelineState() };
  }

  const { segments, tail } = splitStreamingMarkdown(text);

  // Prefix stability is the licence to reuse: if the previous input is a prefix
  // of this one, every segment it produced is still exactly the same string.
  const appended = state.input.length > 0 && text.startsWith(state.input);
  const reusable = appended
    ? Math.min(state.processedSegments.length, segments.length)
    : 0;

  const processedSegments: string[] = [];
  for (let i = 0; i < segments.length; i += 1) {
    if (i < reusable) {
      processedSegments.push(state.processedSegments[i]);
      continue;
    }
    processedSegments.push(
      prepareMarkdownDocument(segments[i], {
        streaming: false,
        final: false,
        mathPass: mathPass ? (chunk) => mathPass(chunk, false) : undefined,
      })
    );
  }

  // A growing tail keeps its local offsets, so its fence verdicts stay valid.
  // Crossing a segment boundary makes the new tail a suffix, not an extension;
  // that resets the map rather than letting stale offsets vote on new fences.
  const tailFenceDecisions =
    appended && state.tail.length > 0 && tail.startsWith(state.tail)
      ? state.tailFenceDecisions
      : new Map<number, FenceDecision>();

  const tailOutput = prepareMarkdownDocument(tail, {
    streaming: isStreaming,
    final: !isStreaming,
    mathPass: mathPass ? (chunk) => mathPass(chunk, isStreaming) : undefined,
    fenceDecisions: tailFenceDecisions,
  });

  let finalTail = tailOutput;
  if (!isStreaming) {
    if (finalTail) {
      finalTail = repairTrailingWorkspaceDirective(finalTail);
    } else if (processedSegments.length > 0) {
      const lastIdx = processedSegments.length - 1;
      processedSegments[lastIdx] = repairTrailingWorkspaceDirective(processedSegments[lastIdx]);
    }
  }

  const output = processedSegments.join('') + finalTail;
  return {
    output,
    segments: processedSegments,
    tail: finalTail,
    state: {
      input: text,
      rawSegments: segments,
      processedSegments,
      tail,
      tailFenceDecisions,
    },
  };
}
