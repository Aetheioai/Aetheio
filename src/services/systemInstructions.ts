/**
 * systemInstructions.ts — Per-turn user directives and personalization helper.
 */

import { composeTalkingStyleBlock } from '../config/personalStyle';
import { usePersonalizationStore } from '../store/usePersonalizationStore';
import { buildTurnLanguageDirective, useLanguageStore } from '../store/useLanguageStore';

/**
 * Per-turn override: the user pinned web search on in the + menu.
 * Rides in per-turn user context so flipping Search never invalidates the
 * cached system prompt prefix.
 */
export const WEB_SEARCH_FORCED_SECTION = `### WEB SEARCH — FORCED FOR THIS TURN
Call \`web_search\` at least once before answering (even if you think you know); anchor "latest" queries to [SYSTEM TIME], stop once answered, and mark memory claims unverified if search fails.`;

export function composeExtraSystemInstruction(
  userProfile?: import('../types').UserProfile | null
): string {
  const style = usePersonalizationStore.getState();
  return composeTalkingStyleBlock(
    {
      preset: style.preset,
      warmth: style.warmth,
      enthusiasm: style.enthusiasm,
      emoji: style.emoji,
      visual: style.visual,
      headers: style.headers,
    },
    userProfile?.customInstructions
  );
}

export function buildTurnPromptSuffix(): string {
  return buildTurnLanguageDirective(useLanguageStore.getState().language);
}
