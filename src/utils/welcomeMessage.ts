/**
 * welcomeMessage.ts — picks the empty-chat greeting.
 *
 * Pure except for the one deliberate side effect: remembering the last shown
 * message id in localStorage so the next pick differs. Everything else takes
 * its inputs as arguments, which is what makes the boundary tests possible
 * without freezing the clock globally.
 */
import { welcomeMessages, NAME_PLACEHOLDER, type TimeSlot } from '../config/welcomeMessages';

/** Last shown message id — single key, so freshness is global across slots. */
const LAST_WELCOME_KEY = 'aetheio_last_welcome_v1';
const WHITESPACE_RE = /\s+/;

/**
 * Roughly how often a name-bearing message should be shown. Name variants are
 * a minority of the pool (11 of 38 general entries, plus 1-2 per slot), so an
 * unweighted pick lands around 28%. With 12 named / 29 unnamed in a typical
 * slot, a 1.5x name weight puts the expected share at ~38-41% — the "roughly
 * 40%" target. Change these only alongside the pool sizes.
 */
const NAME_WEIGHT = 1.5;
const NO_NAME_WEIGHT = 1;

/**
 * Local time → slot. Deliberately hour-based and closed at the start:
 * 05:00-11:59 morning, 12:00-16:59 afternoon, 17:00-21:59 evening,
 * 22:00-04:59 night. Local time comes from the caller's Date, never UTC.
 */
function getTimeSlot(date: Date = new Date()): TimeSlot {
  const h = date.getHours();
  if (h >= 5 && h < 12) return 'morning';
  if (h >= 12 && h < 17) return 'afternoon';
  if (h >= 17 && h < 22) return 'evening';
  return 'night';
}

/**
 * First name only: everything up to the first whitespace. Returns null for
 * missing/blank names so callers can filter name-bearing messages out instead
 * of rendering a greeting with an empty slot in it.
 */
function firstNameOf(fullName?: string | null): string | null {
  if (!fullName) return null;
  const first = fullName.trim().split(WHITESPACE_RE)[0];
  return first || null;
}

/**
 * The full candidate pool for a slot: every `general` message plus that slot's.
 * `hasName: false` drops the name-bearing entries entirely — the guarantee that
 * `{name}` can never leak, rather than a filter applied after the fact.
 */
function getCandidatePool(slot: TimeSlot, hasName: boolean): string[] {
  const pool: string[] = [...welcomeMessages.general, ...welcomeMessages[slot]];
  if (hasName) return pool;
  return pool.filter((m) => !m.includes(NAME_PLACEHOLDER));
}

/**
 * Weighted random pick. `exclude` drops the previous message so the same line
 * never shows twice in a row; if that would empty the pool the exclusion is
 * ignored rather than failing, because repeating one message beats showing
 * nothing.
 */
function pickMessage(
  slot: TimeSlot,
  hasName: boolean,
  exclude?: string | null,
  random: () => number = Math.random,
): string {
  const pool = getCandidatePool(slot, hasName);
  const filtered = exclude ? pool.filter((m) => m !== exclude) : pool;
  const candidates = filtered.length > 0 ? filtered : pool;

  let total = 0;
  for (const m of candidates) {
    total += m.includes(NAME_PLACEHOLDER) ? NAME_WEIGHT : NO_NAME_WEIGHT;
  }

  let roll = random() * total;
  for (const m of candidates) {
    roll -= m.includes(NAME_PLACEHOLDER) ? NAME_WEIGHT : NO_NAME_WEIGHT;
    if (roll < 0) return m;
  }
  return candidates[candidates.length - 1];
}

/** Substitutes the placeholder. Only call with a non-null first name. */
function fillName(message: string, firstName: string): string {
  return message.split(NAME_PLACEHOLDER).join(firstName);
}

function readLast(): string | null {
  try {
    return localStorage.getItem(LAST_WELCOME_KEY);
  } catch {
    return null;
  }
}

function writeLast(message: string): void {
  try {
    localStorage.setItem(LAST_WELCOME_KEY, message);
  } catch {
    /* storage blocked (private mode) — freshness is best-effort */
  }
}

/**
 * The full pick used by the UI: slot from local time, first name, weighted
 * choice, no immediate repeat, and the choice remembered for next time.
 * Returns the finished line with `{name}` already substituted.
 */
export function selectWelcomeMessage(
  fullName?: string | null,
  now: Date = new Date(),
  random: () => number = Math.random,
): string {
  const firstName = firstNameOf(fullName);
  const slot = getTimeSlot(now);
  const picked = pickMessage(slot, firstName !== null, readLast(), random);
  writeLast(picked);
  return firstName ? fillName(picked, firstName) : picked;
}