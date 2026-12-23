const getNotificationConstructor = (): typeof Notification | null => {
  if (typeof window !== 'undefined' && 'Notification' in window) {
    return window.Notification;
  }
  if (typeof globalThis !== 'undefined' && 'Notification' in globalThis) {
    return (globalThis as any).Notification;
  }
  return null;
};

export const requestNotificationPermission = async (): Promise<NotificationPermission | 'unsupported'> => {
  const NotificationClass = getNotificationConstructor();
  if (!NotificationClass) {
    return 'unsupported';
  }
  if (NotificationClass.permission === 'default') {
    try {
      return await NotificationClass.requestPermission();
    } catch {
      return NotificationClass.permission;
    }
  }
  return NotificationClass.permission;
};

export const notifyGenerationComplete = (
  sessionTitle: string,
  onClick?: () => void
): Notification | null => {
  const NotificationClass = getNotificationConstructor();
  if (!NotificationClass || NotificationClass.permission !== 'granted') {
    return null;
  }

  try {
    const title = 'Aetheio — Response Ready';
    const cleanTitle = sessionTitle ? `"${sessionTitle.slice(0, 40)}"` : 'your chat';
    const body = `AI response generation finished for ${cleanTitle}.`;

    const notification = new NotificationClass(title, {
      body,
      icon: '/favicon.ico',
      tag: `aetheio-generation-${Date.now()}`,
    });

    if (onClick) {
      notification.onclick = () => {
        try {
          if (typeof window !== 'undefined' && typeof window.focus === 'function') {
            window.focus();
          }
        } catch {}
        onClick();
        notification.close();
      };
    }

    return notification;
  } catch (error) {
    console.warn('Could not dispatch native notification:', error);
    return null;
  }
};
