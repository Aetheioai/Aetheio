/**
 * Human/agent-readable rendering of bridge responses.
 *
 * `next` is read by a coding agent, not a human, so it leads with the tools,
 * the conversation and the exact reply file format. The full request JSON is
 * always written to disk; stdout is a digest that keeps every round small
 * enough to keep in context.
 */
import path from 'node:path';
import { PROJECT_ROOT } from './browser';

interface OpenAIMessage {
  role?: string;
  content?: unknown;
  name?: string;
  tool_call_id?: string;
  tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (content == null) return '';
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (!part || typeof part !== 'object') return String(part ?? '');
        const typed = part as { type?: string; text?: string; image_url?: unknown };
        if (typed.type === 'text') return typed.text || '';
        if (typed.type === 'image_url') return '[image attached]';
        if (typed.type === 'input_audio') return '[audio attached]';
        return JSON.stringify(part);
      })
      .join('\n');
  }
  if (typeof content === 'object') return JSON.stringify(content);
  return String(content);
}

function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n… [${text.length - limit} chars omitted; full value in the request JSON]`;
}

function toolLine(tool: any): string {
  const name = tool?.function?.name || tool?.name || '(unnamed)';
  const required = Array.isArray(tool?.function?.parameters?.required)
    ? tool.function.parameters.required
    : Array.isArray(tool?.required)
      ? tool.required
      : [];
  const properties = tool?.function?.parameters?.properties || tool?.parameters?.properties || {};
  const args = Object.entries(properties)
    .map(([key, value]) => {
      const type = value && typeof value === 'object' && 'type' in value ? String((value as any).type) : 'any';
      return required.includes(key) ? `${key}:${type}` : `${key}?:${type}`;
    })
    .join(', ');
  const description = String(tool?.function?.description || tool?.description || '').split('\n')[0];
  return `- ${name} (${args || 'no arguments'})${description ? ` — ${description}` : ''}`;
}

function formatMessage(message: OpenAIMessage, index: number, maxChars: number): string {
  const role = message.role || 'unknown';
  const text = contentText(message.content);
  const tags: string[] = [];
  if (message.name) tags.push(`name=${message.name}`);
  if (message.tool_call_id) tags.push(`tool_call_id=${message.tool_call_id}`);
  const header = `[${index}] ${role}${tags.length ? ` (${tags.join(', ')})` : ''}`;
  const lines = [header];
  if (text.trim()) lines.push(clip(text.trimEnd(), maxChars));
  for (const call of message.tool_calls || []) {
    const name = call.function?.name || '(unnamed)';
    const args = call.function?.arguments || '{}';
    lines.push(`  -> calls ${name} ${clip(args, 2500)}`);
  }
  if (!text.trim() && !(message.tool_calls || []).length) lines.push('(empty)');
  return lines.join('\n');
}

export function formatRequest(payload: any): string {
  const body = payload.body || {};
  const messages: OpenAIMessage[] = Array.isArray(body.messages) ? body.messages : [];
  const tools: any[] = Array.isArray(body.tools) ? body.tools : payload.tools || [];
  const request = payload.request || {};
  const round = request.round ?? 1;
  const artifactPath = payload.artifactPath || request.artifactPath || '';
  const absoluteArtifact = artifactPath ? path.resolve(PROJECT_ROOT, artifactPath) : '';
  const lines: string[] = [];

  lines.push(`MODEL REQUEST ${request.id || '(unknown)'} — turn ${request.turnId || '?'} · round ${round}`);
  lines.push('');
  lines.push('You are the model. The Aetheio ChatInterface is the real UI; this request came from its Pi agent harness.');
  lines.push('Use only the tools listed below. Tool calls run INSIDE the harness workspace, not on your host shell.');
  lines.push('');

  const systemMessages = messages.filter((message) => message.role === 'system');
  const otherMessages = messages.filter((message) => message.role !== 'system');
  if (systemMessages.length > 0) {
    lines.push('## SYSTEM PROMPT');
    if (round > 1) {
      lines.push(
        `(Unchanged from round 1 in principle; the full current text is in ${absoluteArtifact || 'the request JSON'}.)`
      );
    } else {
      for (const message of systemMessages) {
        lines.push(clip(contentText(message.content).trim(), 24_000));
      }
    }
    lines.push('');
  }

  lines.push('## TOOLS');
  if (tools.length === 0) {
    lines.push('(none)');
  } else {
    for (const tool of tools) lines.push(toolLine(tool));
  }
  lines.push('');

  lines.push('## CONVERSATION');
  const keep = 24;
  const start = Math.max(0, otherMessages.length - keep);
  if (start > 0) lines.push(`(${start} earlier message(s) omitted; see the request JSON for the full transcript)`);
  otherMessages.slice(start).forEach((message, index) => {
    lines.push(formatMessage(message, start + index, 7000));
    lines.push('');
  });

  lines.push('## REPLY');
  lines.push('Reply with ONE assistant message as JSON:');
  lines.push('  {"thinking":"optional reasoning","text":"final answer"}');
  lines.push('  {"thinking":"optional","toolCalls":[{"name":"write","args":{"path":"notes/a.txt","content":"hello"}}]}');
  lines.push('  {"empty":true}   // only to probe the harness recovery path');
  lines.push('');
  lines.push('A tool round must not also pretend to be the final answer; the harness will call you again with the result.');
  lines.push('Write the JSON to a file, then run:');
  lines.push(`  npm run agent:harness:cli -- reply --request ${request.id || '<id>'} --file .agent-harness/reply.json`);
  lines.push('');
  if (absoluteArtifact) {
    lines.push(`Full request JSON: ${absoluteArtifact}`);
  }
  return lines.join('\n');
}

function formatFinalMessage(message: any): string {
  if (!message) return '(no assistant message was persisted)';
  const lines: string[] = [];
  lines.push(message.text?.trim() ? message.text.trim() : '(assistant text is empty)');
  if (message.thought?.trim()) {
    lines.push('');
    lines.push('--- thought ---');
    lines.push(clip(message.thought.trim(), 4000));
  }
  const tools = Array.isArray(message.toolCalls) ? message.toolCalls : [];
  if (tools.length > 0) {
    lines.push('');
    lines.push('--- tool calls ---');
    for (const tool of tools) {
      lines.push(`- ${tool.name} [${tool.status || 'unknown'}]`);
      if (tool.args) lines.push(`  args: ${clip(JSON.stringify(tool.args), 2000)}`);
      if (tool.output) lines.push(`  output: ${clip(String(tool.output), 4000)}`);
    }
  }
  return lines.join('\n');
}

export function formatNext(payload: any): string {
  if (payload.kind === 'request') return formatRequest(payload);
  if (payload.kind === 'waiting') {
    const turn = payload.turn;
    return [
      'WAITING',
      payload.message || 'The UI is still working.',
      turn ? `Turn ${turn.id} · status ${turn.status} · requests so far: ${turn.requests}` : '',
      payload.hint || 'Run next again.',
    ]
      .filter(Boolean)
      .join('\n');
  }
  if (payload.kind === 'turn_complete' || payload.kind === 'turn_error' || payload.kind === 'turn_cancelled') {
    const turn = payload.turn;
    const label =
      payload.kind === 'turn_complete'
        ? 'TURN COMPLETE'
        : payload.kind === 'turn_cancelled'
          ? 'TURN CANCELLED'
          : 'TURN ERROR';
    const lines = [label, ''];
    if (turn) {
      lines.push(`Turn: ${turn.id}`);
      lines.push(`Prompt: ${clip(turn.prompt || '', 1000)}`);
      lines.push(`Chat session: ${turn.sessionId || '(not captured)'}`);
      lines.push(`Model requests: ${turn.requests}`);
      if (turn.error) lines.push(`Error: ${turn.error}`);
      lines.push('');
    }
    lines.push('--- final assistant message in the real UI ---');
    lines.push(formatFinalMessage(payload.finalMessage));
    if (payload.screenshotPath) {
      lines.push('');
      lines.push(`Screenshot: ${path.resolve(PROJECT_ROOT, payload.screenshotPath)}`);
    }
    lines.push('');
    lines.push(payload.hint || 'Verify with chat, ui --screenshot and files. Then prompt again.');
    return lines.join('\n');
  }
  return [
    'IDLE',
    payload.message || 'No turn is running.',
    payload.hint || 'Run prompt "<text>" to send a message through the real ChatInterface.',
    payload.lastTurn ? `Last turn: ${payload.lastTurn.id} (${payload.lastTurn.status})` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

export function formatTurnStatus(turn: any): string {
  if (!turn) return '(none)';
  return `${turn.id} · ${turn.status} · ${turn.requests} request(s)${turn.error ? ` · ${turn.error}` : ''}`;
}
