import { useState, useEffect, useRef, useCallback, useTransition } from 'react';
import type { AppAuthUser } from './useAppAuth';
import { metricsCollector } from '../utils/metricsCollector';
import { NavView, ChatSession } from '../types';

interface UseAppNavigationOptions {
  authUser: AppAuthUser | null;
  isAuthReady: boolean;
  isSplashFinished: boolean;
  activeChatId: string | null;
  setActiveChatId: (id: string | null) => void;
  activeSession: ChatSession | undefined;
  updateConfigOpen: boolean;
  isLogoutModalOpen: boolean;
  setIsLogoutModalOpen: (open: boolean) => void;
  showToast: (message: string, type?: 'success' | 'error' | 'info' | 'warning', action?: any) => void;
}

export function useAppNavigation({
  authUser,
  isAuthReady,
  isSplashFinished,
  activeChatId,
  setActiveChatId: _setActiveChatId,
  activeSession,
  showToast,
}: UseAppNavigationOptions) {
  const [isPending, startTransition] = useTransition();

  const [currentPath, setCurrentPath] = useState(() => {
    if (typeof window !== 'undefined') {
      return window.location.pathname;
    }
    return '/';
  });

  const navigateTo = useCallback((path: string) => {
    if (typeof window !== 'undefined') {
      window.history.pushState(null, '', path);
    }
    setCurrentPath(path);
  }, []);

  const [currentView, setCurrentView] = useState<NavView>('chat');

  const currentViewRef = useRef<NavView>(currentView);
  useEffect(() => {
    currentViewRef.current = currentView;
  }, [currentView]);

  const activeChatIdRef = useRef<string | null>(activeChatId);
  useEffect(() => {
    activeChatIdRef.current = activeChatId;
  }, [activeChatId]);

  const skipNextUrlPushRef = useRef(false);

  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<
    'general' | 'appearance' | 'providers' | 'personalization' | 'data' | undefined
  >(undefined);

  const sanitizeSettingsTab = (
    tab: unknown
  ): 'general' | 'appearance' | 'providers' | 'personalization' | 'data' | undefined => {
    // Retired tabs keep their old deep links alive: API keys and the Models
    // page now open Providers, Context folds into Personalization; usage and
    // the changelog tab are gone (undefined falls back to the default tab).
    if (tab === 'byok' || tab === 'models') return 'providers';
    if (tab === 'context') return 'personalization';
    if (
      tab === 'general' ||
      tab === 'appearance' ||
      tab === 'providers' ||
      tab === 'personalization' ||
      tab === 'data'
    ) {
      return tab;
    }
    return undefined;
  };

  const navigateToView = useCallback(
    (
      view: NavView,
      pushToHistory = true,
      settingsTab?: 'general' | 'appearance' | 'providers' | 'personalization' | 'data'
    ) => {
      const startTime = metricsCollector.startUiTransition(`navigate_${view}`);
      if (view === 'settings') {
        const sanitized = sanitizeSettingsTab(settingsTab);
        setSettingsInitialTab(sanitized);
        setIsSettingsOpen(true);
        requestAnimationFrame(() => {
          metricsCollector.endUiTransition('open_settings', startTime);
        });
        return;
      }

      startTransition(() => {
        setCurrentView(view);
      });
      if (!pushToHistory) {
        skipNextUrlPushRef.current = true;
      }
      requestAnimationFrame(() => {
        metricsCollector.endUiTransition(`navigate_${view}`, startTime);
      });
    },
    [startTransition]
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handleNavigate = (e: Event) => {
      const customEvent = e as CustomEvent;
      const { view, settingsTab, tab } = customEvent.detail || {};

      const targetTab = settingsTab || tab;
      const sanitized = sanitizeSettingsTab(targetTab);
      if (sanitized) {
        setSettingsInitialTab(sanitized);
      }
      if (view) {
        if (view === 'settings') {
          setIsSettingsOpen(true);
        } else {
          // Concurrent transition keeps the current view interactive while
          // the next view mounts (prevents input freeze on heavy views).
          startTransition(() => {
            setCurrentView(view);
          });
        }
      }
    };

    window.addEventListener('aetheio-navigate', handleNavigate);
    return () => window.removeEventListener('aetheio-navigate', handleNavigate);
  }, []);

  useEffect(() => {
    if (!authUser) return;
    const prefetchRoutes = () => {
      void import('../components/Profile/SettingsView').catch(() => {});
    };
    if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
      const idleId = window.requestIdleCallback(prefetchRoutes);
      return () => window.cancelIdleCallback(idleId);
    }
    const timer = setTimeout(prefetchRoutes, 1000);
    return () => clearTimeout(timer);
  }, [authUser]);

  const showToastRef = useRef(showToast);
  showToastRef.current = showToast;

  useEffect(() => {
    if (typeof window === 'undefined' || !isAuthReady || !isSplashFinished) return;
    if (authUser && currentViewRef.current === 'chat' && !activeChatIdRef.current) {
      navigateToView('chat', false);
    }
  }, [authUser, isAuthReady, isSplashFinished, navigateToView]);

  useEffect(() => {
    if (currentView === 'settings') {
      setIsSettingsOpen(true);
      setCurrentView('chat');
    }
  }, [currentView]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (!authUser) {
      document.title = 'Aetheio | Free Private BYOK AI Workspace';
      return;
    }

    let title = 'Aetheio | AI Assistant';
    if (currentView === 'chat' && activeSession?.title && activeSession.title !== 'New Chat') {
      title = `Aetheio | ${activeSession.title}`;
    } else if (currentView === 'settings') {
      title = 'Aetheio | Settings';
    }
    document.title = title;
  }, [currentView, activeSession, authUser, currentPath]);

  return {
    isPending,
    currentPath,
    setCurrentPath,
    navigateTo,
    currentView,
    setCurrentView,
    isSidebarOpen,
    setIsSidebarOpen,
    isSettingsOpen,
    setIsSettingsOpen,
    settingsInitialTab,
    setSettingsInitialTab,
    navigateToView,
  };
}
