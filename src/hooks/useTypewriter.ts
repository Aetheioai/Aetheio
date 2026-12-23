import { useEffect, useState } from 'react';

const prefersReducedMotion = () =>
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export function useTypewriter(text: string, msPerChar = 34, startDelay = 160) {
    const [count, setCount] = useState(() => (prefersReducedMotion() ? text.length : 0));

    useEffect(() => {
        if (prefersReducedMotion()) {
            setCount(text.length);
            return;
        }
        setCount(0);
        if (!text) return;

        const total = text.length;
        let raf = 0;
        let startedAt = 0;

        const step = (now: number) => {
            if (!startedAt) startedAt = now;
            const revealed = Math.min(total, Math.floor((now - startedAt) / msPerChar));
            setCount((prev) => (revealed > prev ? revealed : prev));
            if (revealed < total) raf = requestAnimationFrame(step);
        };

        const timer = setTimeout(() => {
            raf = requestAnimationFrame(step);
        }, startDelay);

        return () => {
            clearTimeout(timer);
            if (raf) cancelAnimationFrame(raf);
        };
    }, [text, msPerChar, startDelay]);

    return {
        shown: text.slice(0, count),
        done: count >= text.length,
    };
}
