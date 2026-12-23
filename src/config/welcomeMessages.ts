/**
 * welcomeMessages.ts — copy for the empty-chat greeting.
 *
 * Strings are authored to fit on one line at ~380px; there is deliberately no
 * wrapping or truncation logic anywhere, so keep new entries short.
 *
 * `{name}` is the only placeholder and is substituted with the user's FIRST
 * name (see firstNameOf in utils/welcomeMessage.ts). Messages containing it are
 * never eligible when no name is known — the picker filters them out before
 * choosing, so a guest can never see a literal "{name}".
 */

export type TimeSlot = 'morning' | 'afternoon' | 'evening' | 'night';

export const welcomeMessages = {
  // Always eligible
  general: [
    // with name
    "Hey {name}",
    "Welcome back, {name}",
    "Good to see you, {name}",
    "Ready when you are, {name}",
    "Let's get into it, {name}",
    "What are we working on, {name}?",
    "Your move, {name}",
    "What's the plan, {name}?",
    "Hi {name}, what's on your mind?",
    "Say the word, {name}",
    "Learn something today, {name}",

    // without name
    "What's on your mind?",
    "Ask me anything",
    "Where should we start?",
    "What are we exploring today?",
    "Ready when you are",
    "Let's figure it out together",
    "What can I help you with?",
    "Start anywhere",
    "Go on, ask the weird question",
    "No question is too small",
    "Let's think out loud",
    "Let's build something",
    "Ask away",
    "What's next?",
    "Curious about something?",

    // study-flavored
    "Ready to learn something new?",
    "What are we studying today?",
    "Stuck on something? Let's untangle it",
    "Let's make it click",
    "Hard topic? Let's break it down",
    "Exam coming up? Let's prep",
    "Big goals start with one question",

    // premium
    "Think clearer. Start here",
    "Your thoughts, amplified",
    "Where ideas take shape",
    "Clarity starts with a question",
    "Curiosity, meet answers",
  ],

  // Only eligible during the matching time slot
  morning: [
    "Good morning, {name}",
    "Morning. Let's make it a good one",
    "Fresh day, fresh questions",
  ],
  afternoon: [
    "Good afternoon, {name}",
    "Afternoon, {name}. Need a second brain?",
    "Midday check-in. What's up?",
  ],
  evening: [
    "Good evening, {name}",
    "Evening, {name}. Still going strong?",
    "Winding down or gearing up?",
  ],
  night: [
    "Still up? Let's make it count",
    "Late night thoughts? Bring them here",
    "Night owl mode, {name}?",
  ],
} as const;

export const NAME_PLACEHOLDER = '{name}';