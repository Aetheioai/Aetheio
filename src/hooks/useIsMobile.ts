import { useEffect, useState } from 'react';

const MOBILE_QUERY = '(max-width: 767px)';

export function useIsMobile(): boolean {
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(MOBILE_QUERY).matches
      : false
  );

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia(MOBILE_QUERY);
    const onChange = (e: MediaQueryListEvent) => setIsMobile(e.matches);
    // Sync in case the initial state was computed in a different context.
    setIsMobile(mq.matches);
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onChange);
      return () => mq.removeEventListener('change', onChange);
    }
    // Older Android WebViews
    mq.addListener(onChange);
    return () => mq.removeListener(onChange);
  }, []);

  return isMobile;
}

export function useKeyboardVisible(): boolean {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const vv = window.visualViewport;
    if (!vv) return;

    let raf = 0;
    const update = () => {
      raf = 0;
      // Shorter than 85% of layout height indicates an on-screen keyboard or sheet.
      setVisible(vv.height < window.innerHeight * 0.85);
    };
    const onEvent = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };

    vv.addEventListener('resize', onEvent);
    vv.addEventListener('scroll', onEvent);
    update();

    return () => {
      vv.removeEventListener('resize', onEvent);
      vv.removeEventListener('scroll', onEvent);
      if (raf) cancelAnimationFrame(raf);
      setVisible(false);
    };
  }, []);

  return visible;
}
