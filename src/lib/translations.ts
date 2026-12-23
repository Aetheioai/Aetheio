import { useCallback } from 'react';
import { useLanguageStore } from '../store/useLanguageStore';

const TRANSLATIONS = {
  english: {
    'chat.thoughtProcess': 'Thought process',
    'chat.thinking': 'Thinking...',
    'chat.thoughtFor': 'Thought for',
    'chat.copy': 'Copy',
    'chat.edit': 'Edit',
    'chat.cancel': 'Cancel',
    'chat.saveAndResend': 'Save & Resend',
    'chat.retry': 'Retry',
    'chat.copiedToClipboard': 'Copied to clipboard',
    'chat.copyFailed': "Couldn't copy — select the text and copy it manually",
    'chat.fileMissing': 'Local File Missing',
    'chat.fileMissingSub': 'Cache cleared or device change',
    'chat.quoted': 'Quoted',
    'chat.quotingFrom': 'Quoting',
    'chat.replyToQuote': 'Reply to the quoted text…',

    'session.untitled': 'Untitled Chat',
    'session.rename': 'Rename',
    'session.delete': 'Delete',

    'logout.title': 'Save your data',
    'logout.description': 'Download your chats, projects, settings, API keys, and pinned models before logging out.',
    'logout.downloadAndLogout': 'Download backup & log out',
    'logout.withoutBackup': 'Log out without backup',
    'logout.preparing': 'Preparing backup…',
    'logout.loggingOut': 'Logging out…',
    'logout.retryBackup': 'Try again',
    'logout.logoutError': 'Could not log out. Please try again.',
    'logout.keysNote': 'Includes your API keys and pinned models. Keep the ZIP private — keys are removed from this device after logout.',

    'update.title': 'New Update Available!',
    'update.version': 'Version {version} is ready',
    'update.defaultMessage': 'We have made some important improvements to the app performance and features. Update now for the best experience.',
    'update.button': 'Update Now',
    'update.updating': 'Updating…',
    'update.later': 'Later',
    'update.secure': 'Secure',
    'update.enhanced': 'Enhanced',
    'update.newBuild': 'A new update of the app is available. Please update now.',
    'update.retryFailed': 'The previous update could not be applied — your device is still running the old version. Try again, and if it keeps happening, clear the app cache.',

    'audio.auralResponse': 'Aural Response',
    'audio.unmute': 'Unmute',
    'audio.mute': 'Mute',

    'md.copyCode': 'Copy code',
    'md.copied': 'Copied!',
    'md.copyFailed': 'Copy failed',

    'settings.title': 'Settings',
  }
};

export const useTranslation = () => {
  const { language, setLanguage } = useLanguageStore();

  // Stable identity: effects depending on `t` must not re-run on every render.
  const t = useCallback((key: keyof typeof TRANSLATIONS.english): string => {
    return TRANSLATIONS.english[key] || key;
  }, []);

  return { t, language, setLanguage };
};
