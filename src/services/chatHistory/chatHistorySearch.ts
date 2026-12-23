/**
 * chatHistorySearch.ts — local cross-conversation search engine.
 *
 * Chats always remain local on device (for both authenticated and guest users).
 * This module searches across previous chat sessions (titles, text messages,
 * and saved Live Mode transcripts) by keywords/phrases and optional date
 * bounds, returning strictly bounded snippets so context never bloats.
 */
import { dbService } from '../supabaseService';
import { resolveActiveUserId } from '../userIdentity';
import { Sender, type ChatMessage, type ChatSession } from '../../types';

interface ChatSearchOptions {
  query: string;
  excludeSessionId?: string | null;
  daysAgo?: number;
  afterDate?: string;
  beforeDate?: string;
  limit?: number;
  uid?: string | null;
}

interface ChatSnippetMatch {
  sender: 'User' | 'Assistant';
  messageIndex: number;
  timestamp: number;
  excerpt: string;
  score: number;
}

interface ChatSearchResult {
  sessionId: string;
  title: string;
  updatedAt: number;
  ageLabel: string;
  score: number;
  snippets: ChatSnippetMatch[];
}

interface ReadPastChatOptions {
  sessionId: string;
  query?: string;
  offset?: number;
  limit?: number;
  uid?: string | null;
}

interface ReadPastChatResult {
  sessionId: string;
  title: string;
  updatedAt: number;
  totalMessages: number;
  startIndex: number;
  messages: Array<{
    index: number;
    sender: 'User' | 'Assistant';
    timestamp: number;
    text: string;
  }>;
}

const WHITESPACE_RE = /\s+/g;
const TOKEN_SPLIT_RE = /[^a-z0-9_@.#+-]+/i;
const DATE_BOUND_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'were', 'was',
  'are', 'you', 'your', 'about', 'what', 'when', 'where', 'how', 'did', 'does',
  'into', 'our', 'can', 'could', 'would', 'should', 'had', 'has', 'but', 'not',
]);

function extractSearchableMessageText(msg: ChatMessage): string {
  const parts: string[] = [];
  if (typeof msg.text === 'string' && msg.text.trim()) {
    parts.push(msg.text.trim());
  }
  if (msg.liveSession?.items && Array.isArray(msg.liveSession.items)) {
    for (const item of msg.liveSession.items) {
      if (item.kind === 'turn') {
        if (item.user?.trim()) {
          parts.push(`[Live User] ${item.user.trim()}`);
        }
        if (item.assistant?.trim()) {
          parts.push(`[Live Assistant] ${item.assistant.trim()}`);
        }
      }
    }
  }
  return parts.join('\n');
}

function tokenizeQuery(query: string): { phrase: string; terms: string[] } {
  const phrase = query.trim().toLowerCase().replace(WHITESPACE_RE, ' ');
  const rawTerms = phrase
    .split(TOKEN_SPLIT_RE)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  const meaningful = rawTerms.filter((t) => !STOP_WORDS.has(t));
  const terms = meaningful.length > 0 ? meaningful : rawTerms;
  return { phrase, terms: [...new Set(terms)].slice(0, 10) };
}

function parseDateBound(dateStr: string, endOfDay: boolean): number | null {
  const m = DATE_BOUND_RE.exec(dateStr.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const d = Number(m[3]);
  return endOfDay
    ? new Date(y, mo, d, 23, 59, 59, 999).getTime()
    : new Date(y, mo, d, 0, 0, 0, 0).getTime();
}

export function formatRelativeAge(timestampMs: number, nowMs: number = Date.now()): string {
  if (!timestampMs) return 'unknown date';
  const dateStr = new Date(timestampMs).toISOString().slice(0, 10);
  const diffDays = Math.max(0, Math.floor((nowMs - timestampMs) / 86_400_000));
  if (diffDays === 0) return `today · ${dateStr}`;
  if (diffDays === 1) return `yesterday · ${dateStr}`;
  if (diffDays < 30) return `${diffDays} days ago · ${dateStr}`;
  return dateStr;
}

function makeExcerpt(text: string, terms: string[], phrase: string, maxChars = 240): string {
  const flat = text.replace(WHITESPACE_RE, ' ').trim();
  if (flat.length <= maxChars) return flat;
  const lower = flat.toLowerCase();
  let anchor = lower.indexOf(phrase);
  if (anchor === -1) {
    for (const term of terms) {
      const pos = lower.indexOf(term);
      if (pos >= 0 && (anchor === -1 || pos < anchor)) anchor = pos;
    }
  }
  if (anchor <= 50) return `${flat.slice(0, maxChars).trimEnd()}…`;
  const start = Math.max(0, anchor - 70);
  const end = Math.min(flat.length, start + maxChars);
  return `${start > 0 ? '…' : ''}${flat.slice(start, end).trim()}${end < flat.length ? '…' : ''}`;
}

function sessionTimestamp(session: ChatSession): number {
  const raw: unknown = session.updatedAt || session.createdAt;
  if (typeof raw === 'number') return raw;
  if (raw instanceof Date) return raw.getTime();
  if (typeof raw === 'string') {
    const t = Date.parse(raw);
    return Number.isNaN(t) ? 0 : t;
  }
  return 0;
}

export async function searchPastConversations(
  options: ChatSearchOptions
): Promise<ChatSearchResult[]> {
  const uid = await resolveActiveUserId(options.uid);
  if (!uid) return [];

  const { phrase, terms } = tokenizeQuery(options.query || '');
  if (!phrase || terms.length === 0) return [];

  const sessions = await dbService.getLocalSessions(uid);
  if (!Array.isArray(sessions) || sessions.length === 0) return [];

  const now = Date.now();
  const minTsFromDays =
    typeof options.daysAgo === 'number' && Number.isFinite(options.daysAgo) && options.daysAgo > 0
      ? now - options.daysAgo * 86_400_000
      : null;
  const afterTs = options.afterDate ? parseDateBound(options.afterDate, false) : null;
  const beforeTs = options.beforeDate ? parseDateBound(options.beforeDate, true) : null;
  const lowerBound =
    minTsFromDays !== null && afterTs !== null
      ? Math.max(minTsFromDays, afterTs)
      : minTsFromDays ?? afterTs;

  const limit = Math.max(1, Math.min(12, Math.round(options.limit ?? 6)));
  const candidates = sessions.filter((s) => {
    if (!s?.id) return false;
    if (options.excludeSessionId && s.id === options.excludeSessionId) return false;
    const ts = sessionTimestamp(s);
    if (lowerBound !== null && ts > 0 && ts < lowerBound) return false;
    if (beforeTs !== null && ts > 0 && ts > beforeTs) return false;
    return true;
  });

  // Cap scan at 200 most recent sessions to guarantee snappy latency.
  const toScan = candidates
    .sort((a, b) => sessionTimestamp(b) - sessionTimestamp(a))
    .slice(0, 200);

  const results: ChatSearchResult[] = [];
  const BATCH_SIZE = 10;

  for (let start = 0; start < toScan.length; start += BATCH_SIZE) {
    const batch = toScan.slice(start, start + BATCH_SIZE);
    const loaded = await Promise.all(
      batch.map(async (session) => ({
        session,
        messages: (await dbService.getLocalMessages(session.id)) ?? [],
      }))
    );

    for (const { session, messages } of loaded) {
      const title = (session.title || 'Untitled chat').trim();
      const titleLower = title.toLowerCase();
      let titleScore = 0;
      if (titleLower.includes(phrase)) titleScore += 20;
      for (const term of terms) {
        if (titleLower.includes(term)) titleScore += 7;
      }

      const matchedSnippets: ChatSnippetMatch[] = [];
      const sessionTermHits = new Set<string>();
      for (const term of terms) {
        if (titleLower.includes(term)) sessionTermHits.add(term);
      }

      for (let i = 0; i < messages.length; i++) {
        const msg = messages[i];
        if (!msg || msg.sender === Sender.SYSTEM) continue;
        const body = extractSearchableMessageText(msg);
        if (!body) continue;
        const lower = body.toLowerCase();

        let msgScore = 0;
        if (lower.includes(phrase)) msgScore += 18;
        let hitCount = 0;
        for (const term of terms) {
          if (lower.includes(term)) {
            msgScore += 5;
            hitCount++;
            sessionTermHits.add(term);
          }
        }
        if (msgScore === 0) continue;
        if (hitCount === terms.length && terms.length > 1) msgScore += 10;
        // Slightly prefer user messages because they often hold explicit user facts/decisions.
        if (msg.sender === Sender.USER) msgScore += 2;

        matchedSnippets.push({
          sender: msg.sender === Sender.USER ? 'User' : 'Assistant',
          messageIndex: i,
          timestamp: Number(msg.timestamp) || sessionTimestamp(session),
          excerpt: makeExcerpt(body, terms, phrase),
          score: msgScore,
        });
      }

      if (titleScore === 0 && matchedSnippets.length === 0) continue;

      matchedSnippets.sort((a, b) => b.score - a.score || b.timestamp - a.timestamp);
      const topSnippets = matchedSnippets.slice(0, 3);
      const bestSnippetScore = topSnippets.reduce((sum, s) => sum + s.score, 0);
      const coverageBoost = terms.length > 1 ? (sessionTermHits.size / terms.length) * 12 : 0;
      const ts = sessionTimestamp(session);

      results.push({
        sessionId: session.id,
        title,
        updatedAt: ts,
        ageLabel: formatRelativeAge(ts, now),
        score: titleScore + bestSnippetScore + coverageBoost,
        snippets: topSnippets,
      });
    }

    if (start + BATCH_SIZE < toScan.length) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }

  return results
    .sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt)
    .slice(0, limit);
}

export async function readPastConversation(
  options: ReadPastChatOptions
): Promise<ReadPastChatResult | null> {
  const uid = await resolveActiveUserId(options.uid);
  if (!uid || !options.sessionId) return null;

  const sessions = await dbService.getLocalSessions(uid);
  const session = sessions.find((s) => s.id === options.sessionId);
  if (!session) return null;

  const rawMessages = (await dbService.getLocalMessages(session.id)) ?? [];
  const visible = rawMessages
    .map((m, idx) => ({
      index: idx,
      sender: (m.sender === Sender.USER ? 'User' : 'Assistant') as 'User' | 'Assistant',
      timestamp: Number(m.timestamp) || sessionTimestamp(session),
      text: extractSearchableMessageText(m),
      isSystem: m.sender === Sender.SYSTEM,
    }))
    .filter((m) => !m.isSystem && m.text.length > 0);

  const limit = Math.max(1, Math.min(20, Math.round(options.limit ?? 10)));
  let start = 0;

  if (typeof options.offset === 'number' && Number.isFinite(options.offset) && options.offset >= 0) {
    start = Math.min(Math.max(0, Math.floor(options.offset)), Math.max(0, visible.length - 1));
  } else if (options.query && options.query.trim()) {
    const { phrase, terms } = tokenizeQuery(options.query);
    let bestIdx = 0;
    let bestScore = -1;
    for (let i = 0; i < visible.length; i++) {
      const lower = visible[i].text.toLowerCase();
      let score = lower.includes(phrase) ? 20 : 0;
      for (const term of terms) {
        if (lower.includes(term)) score += 4;
      }
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    start = Math.max(0, bestIdx - Math.floor(limit / 3));
  } else {
    // Default to the most recent slice if neither offset nor query is specified.
    start = Math.max(0, visible.length - limit);
  }

  const slice = visible.slice(start, start + limit).map((m) => ({
    index: m.index,
    sender: m.sender,
    timestamp: m.timestamp,
    text: m.text.length > 900 ? `${m.text.slice(0, 900).trimEnd()}…` : m.text,
  }));

  return {
    sessionId: session.id,
    title: (session.title || 'Untitled chat').trim(),
    updatedAt: sessionTimestamp(session),
    totalMessages: visible.length,
    startIndex: start,
    messages: slice,
  };
}
