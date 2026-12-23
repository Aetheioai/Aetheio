import { useEffect, useRef, useState } from 'react';

/**
 * Holds a node mounted for `duration` ms after `open` flips false so CSS exit
 * animations can play (`duration` must match the exit animation-duration).
 */
export function useCssPresence(open: boolean, duration = 180) {
    const [mounted, setMounted] = useState(open);
    const [exiting, setExiting] = useState(false);
    const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    useEffect(() => {
        if (timerRef.current) {
            clearTimeout(timerRef.current);
            timerRef.current = null;
        }

        if (open) {
            setMounted(true);
            setExiting(false);
            return;
        }

        if (!mounted) return;

        setExiting(true);
        timerRef.current = setTimeout(() => {
            setMounted(false);
            setExiting(false);
            timerRef.current = null;
        }, duration);
    }, [open, duration, mounted]);

    useEffect(() => () => {
        if (timerRef.current) clearTimeout(timerRef.current);
    }, []);

    return { mounted, exiting };
}
