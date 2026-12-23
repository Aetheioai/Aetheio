import { useState, useEffect, useRef, useCallback } from 'react';
import { dbService } from '../services/supabaseService';
import { useLanguageStore, Language } from '../store/useLanguageStore';
import { UserProfile } from '../types';

export const LOCAL_ONLY_UID = 'guest-local';
const LOCAL_MODE_STORAGE_KEY = 'aetheio_local_mode';
const LOCAL_PROFILE_STORAGE_KEY = 'aetheio_local_profile';

export interface AppAuthUser {
  uid: string;
  id: string;
  email?: string;
  displayName?: string;
  user_metadata?: any;
  isLocalOnly?: boolean;
}

function loadLocalProfile(): UserProfile {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(LOCAL_PROFILE_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          return {
            id: LOCAL_ONLY_UID,
            name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : 'Local User',
            language: typeof parsed.language === 'string' ? parsed.language : undefined,
            followUpSuggestionsEnabled: parsed.followUpSuggestionsEnabled === true,
          } as UserProfile;
        }
      }
    }
  } catch {}
  return {
    id: LOCAL_ONLY_UID,
    name: 'Local User',
    followUpSuggestionsEnabled: false,
  } as UserProfile;
}

export function updateLocalProfile(patch: Partial<UserProfile>): UserProfile {
  const next: UserProfile = {
    ...loadLocalProfile(),
    ...patch,
    id: LOCAL_ONLY_UID,
  };
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(
        LOCAL_PROFILE_STORAGE_KEY,
        JSON.stringify({
          name: next.name,
          language: next.language,
          followUpSuggestionsEnabled: next.followUpSuggestionsEnabled === true,
        })
      );
    }
  } catch {}
  return next;
}

function buildLocalAuthUser(profile: UserProfile): AppAuthUser {
  return {
    uid: LOCAL_ONLY_UID,
    id: LOCAL_ONLY_UID,
    displayName: profile.name || 'Local User',
    isLocalOnly: true,
  };
}

interface UseAppAuthOptions {
  showToast: (message: string, type?: 'success' | 'error' | 'info' | 'warning', action?: any) => void;
  onClearUserStateCallback?: () => void;
  onFlushPendingSessionUpdate?: () => Promise<void>;
}

export function useAppAuth({
  showToast,
  onClearUserStateCallback,
  onFlushPendingSessionUpdate,
}: UseAppAuthOptions) {
  const [authUser, setAuthUser] = useState<AppAuthUser | null>(null);
  const [userProfile, setUserProfile] = useState<UserProfile | null>(null);
  const [isAuthReady, setIsAuthReady] = useState(false);
  const [isLogoutModalOpen, setIsLogoutModalOpen] = useState(false);

  const showToastRef = useRef(showToast);
  useEffect(() => {
    showToastRef.current = showToast;
  }, [showToast]);

  const onClearUserStateCallbackRef = useRef(onClearUserStateCallback);
  useEffect(() => {
    onClearUserStateCallbackRef.current = onClearUserStateCallback;
  }, [onClearUserStateCallback]);

  const onFlushPendingSessionUpdateRef = useRef(onFlushPendingSessionUpdate);
  useEffect(() => {
    onFlushPendingSessionUpdateRef.current = onFlushPendingSessionUpdate;
  }, [onFlushPendingSessionUpdate]);

  const profileUnsubscribeRef = useRef<(() => void) | null>(null);
  const activeSubscribedUserIdRef = useRef<string | null>(null);

  const clearAllUserState = useCallback((uidToClear?: string) => {
    activeSubscribedUserIdRef.current = null;
    setUserProfile(null);
    if (uidToClear) {
      dbService.clearSessionsCache(uidToClear);
    }
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem('last_update_attempt_build');
        localStorage.removeItem('last_update_attempt_manual');
        localStorage.removeItem('last_update_attempt_time');
      }
    } catch {}

    if (profileUnsubscribeRef.current) {
      profileUnsubscribeRef.current();
      profileUnsubscribeRef.current = null;
    }

    if (onClearUserStateCallbackRef.current) {
      onClearUserStateCallbackRef.current();
    }
  }, []);

  const activateLocalMode = useCallback(() => {
    const profile = loadLocalProfile();
    setAuthUser(buildLocalAuthUser(profile));
    setUserProfile(profile);
    if (profile.language) {
      useLanguageStore.getState().setLanguage(profile.language as Language);
    }
  }, []);

  const enterLocalMode = useCallback(() => {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(LOCAL_MODE_STORAGE_KEY, '1');
      }
    } catch {}
    activateLocalMode();
    setIsAuthReady(true);
  }, [activateLocalMode]);

  const exitLocalMode = useCallback(async (): Promise<void> => {
    if (onFlushPendingSessionUpdateRef.current) {
      await onFlushPendingSessionUpdateRef.current().catch(() => {});
    }
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(LOCAL_MODE_STORAGE_KEY);
      }
    } catch {}
    setAuthUser(null);
    setUserProfile(null);
    if (onClearUserStateCallbackRef.current) {
      onClearUserStateCallbackRef.current();
    }
  }, []);

  const handleLogout = useCallback(async (): Promise<boolean> => {
    if (onFlushPendingSessionUpdateRef.current) {
      await onFlushPendingSessionUpdateRef.current().catch(() => {});
    }
    setIsLogoutModalOpen(false);
    return true;
  }, []);

  useEffect(() => {
    activateLocalMode();
    setIsAuthReady(true);
    return () => {
      activeSubscribedUserIdRef.current = null;
      if (profileUnsubscribeRef.current) {
        profileUnsubscribeRef.current();
        profileUnsubscribeRef.current = null;
      }
    };
  }, [activateLocalMode]);

  return {
    authUser,
    userProfile,
    setUserProfile,
    isAuthReady,
    isLogoutModalOpen,
    setIsLogoutModalOpen,
    clearAllUserState,
    handleLogout,
    enterLocalMode,
    exitLocalMode,
  };
}
