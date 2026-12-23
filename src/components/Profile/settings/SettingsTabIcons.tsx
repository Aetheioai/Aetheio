/**
 * Animated glyphs for Settings navigation. Attribute-driven sprite animation
 * (x1/x2, y1/y2) repaints the whole SVG every frame, so sliding parts are drawn
 * at rest and animated with composited transforms instead.
 */
import { motion } from 'motion/react';
import { cn } from '../../../lib/utils';

interface AnimatedIconProps {
    active: boolean;
    className?: string;
}

const STROKE_PROPS = {
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.65,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
};

const svgProps = (className?: string) => ({
    viewBox: '0 0 24 24',
    className: cn('h-[17px] w-[17px] shrink-0', className),
    ...STROKE_PROPS,
});

function GeneralIcon({ active, className }: AnimatedIconProps) {
    const rows = [
        { y: 6, restX: 15, activeX: 9, delay: 0 },
        { y: 12, restX: 9, activeX: 15, delay: 0.04 },
        { y: 18, restX: 16, activeX: 10, delay: 0.08 },
    ];
    const gap = 2.4;
    const left = 3;
    const right = 21;

    return (
        <svg {...svgProps(className)}>
            {rows.map(({ y, restX, activeX, delay }, idx) => {
                const x = active ? activeX : restX;
                const transition = { type: 'spring' as const, stiffness: 320, damping: 22, delay };
                const leftRestEnd = restX - gap;
                const rightRestStart = restX + gap;
                return (
                    <g key={idx}>
                        <motion.line
                            x1={left}
                            x2={leftRestEnd}
                            y1={y}
                            y2={y}
                            initial={false}
                            animate={{ scaleX: (x - gap - left) / (leftRestEnd - left) }}
                            style={{ transformOrigin: `${left}px ${y}px` }}
                            transition={transition}
                        />
                        <motion.line
                            x1={rightRestStart}
                            x2={right}
                            y1={y}
                            y2={y}
                            initial={false}
                            animate={{ scaleX: (right - (x + gap)) / (right - rightRestStart) }}
                            style={{ transformOrigin: `${right}px ${y}px` }}
                            transition={transition}
                        />
                        <motion.line
                            x1={restX}
                            x2={restX}
                            y1={y - 2.2}
                            y2={y + 2.2}
                            initial={false}
                            animate={{ x: x - restX }}
                            transition={transition}
                        />
                    </g>
                );
            })}
        </svg>
    );
}

function AppearanceIcon({ active, className }: AnimatedIconProps) {
    const rays = [
        'M12 2.5v2',
        'M18.72 5.28l-1.42 1.42',
        'M21.5 12h-2',
        'M18.72 18.72l-1.42-1.42',
        'M12 21.5v-2',
        'M5.28 18.72l1.42-1.42',
        'M2.5 12h2',
        'M5.28 5.28l1.42 1.42',
    ];

    return (
        <svg {...svgProps(className)}>
            <motion.circle
                cx="12"
                cy="12"
                r="4"
                style={{ transformOrigin: '12px 12px' }}
                initial={false}
                animate={active ? { scale: [1, 1.12, 1.03] } : { scale: 1 }}
                transition={{ duration: 0.42, ease: [0.22, 1, 0.36, 1] }}
            />
            <motion.g
                style={{ transformOrigin: '12px 12px' }}
                initial={false}
                animate={{ rotate: active ? 45 : 0 }}
                transition={{ type: 'spring', stiffness: 190, damping: 17 }}
            >
                {rays.map((d, i) => (
                    <motion.path
                        key={i}
                        d={d}
                        initial={false}
                        animate={active ? { opacity: [0.45, 1] } : { opacity: 1 }}
                        transition={{ duration: 0.3, delay: active ? i * 0.025 : 0 }}
                    />
                ))}
            </motion.g>
        </svg>
    );
}

function PersonalizationIcon({ active, className }: AnimatedIconProps) {
    return (
        <svg {...svgProps(className)}>
            <motion.path
                d="M11 3.8a.45.45 0 0 1 .86 0l1.3 4.2a2.2 2.2 0 0 0 1.44 1.44l4.2 1.3a.45.45 0 0 1 0 .86l-4.2 1.3a2.2 2.2 0 0 0-1.44 1.44l-1.3 4.2a.45.45 0 0 1-.86 0l-1.3-4.2a2.2 2.2 0 0 0-1.44-1.44l-4.2-1.3a.45.45 0 0 1 0-.86l4.2-1.3a2.2 2.2 0 0 0 1.44-1.44Z"
                style={{ transformOrigin: '11.43px 11.43px' }}
                initial={false}
                animate={
                    active
                        ? { scale: [1, 1.12, 1.02], rotate: [0, -10, 6, 0] }
                        : { scale: 1, rotate: 0 }
                }
                transition={{ duration: 0.52, ease: [0.22, 1, 0.36, 1] }}
            />
            <motion.g
                style={{ transformOrigin: '19px 5px' }}
                initial={false}
                animate={
                    active
                        ? { scale: [1, 0.35, 1.25, 1], rotate: [0, 90] }
                        : { scale: 1, rotate: 0 }
                }
                transition={{ duration: 0.45, delay: active ? 0.06 : 0 }}
            >
                <path d="M19 3v4" />
                <path d="M21 5h-4" />
            </motion.g>
            <motion.g
                style={{ transformOrigin: '5px 19px' }}
                initial={false}
                animate={
                    active
                        ? { scale: [1, 0.3, 1.3, 1], rotate: [0, -90] }
                        : { scale: 1, rotate: 0 }
                }
                transition={{ duration: 0.45, delay: active ? 0.12 : 0 }}
            >
                <path d="M5 17.5v3" />
                <path d="M6.5 19h-3" />
            </motion.g>
        </svg>
    );
}

const PROVIDER_BOB = [0, 1.4, -2.2, -1.5];
const PROVIDER_STEM_SCALE = [1, 0.72, 1.44, 1.3];
const bobTransition = {
    duration: 0.45,
    times: [0, 0.25, 0.72, 1],
    ease: [0.22, 1, 0.36, 1] as [number, number, number, number],
};
const bobSettle = { type: 'spring' as const, stiffness: 320, damping: 22 };

function ProvidersIcon({ active, className }: AnimatedIconProps) {
    return (
        <svg {...svgProps(className)}>
            <motion.g
                initial={false}
                animate={{ y: active ? PROVIDER_BOB : 0 }}
                transition={active ? bobTransition : bobSettle}
            >
                <line x1="9" y1="3.5" x2="9" y2="7.5" />
                <line x1="15" y1="3.5" x2="15" y2="7.5" />
                <path d="M6.5 7.5h11v3a5.5 5.5 0 0 1-11 0v-3Z" />
            </motion.g>
            {/* The stem stretches from its foot; a transform keeps the bob off
                the attribute path so the motion stays smooth. */}
            <motion.line
                x1="12"
                x2="12"
                y1="16"
                y2="21"
                initial={false}
                style={{ transformOrigin: '12px 21px' }}
                animate={{ scaleY: active ? PROVIDER_STEM_SCALE : 1 }}
                transition={active ? bobTransition : bobSettle}
            />
        </svg>
    );
}

function DataPrivacyIcon({ active, className }: AnimatedIconProps) {
    return (
        <svg {...svgProps(className)}>
            <motion.path
                d="M12 2.5L4.5 5.8v5.7c0 4.9 3.2 8.7 7.5 10 4.3-1.3 7.5-5.1 7.5-10V5.8L12 2.5Z"
                style={{ transformOrigin: '12px 12px' }}
                initial={false}
                animate={active ? { scale: [1, 1.07, 1] } : { scale: 1 }}
                transition={{ duration: 0.4, ease: [0.22, 1, 0.36, 1] }}
            />
            <motion.path
                d="M8.8 12.2l2.1 2.1 4.3-4.5"
                initial={false}
                animate={active ? { pathLength: [0, 1], opacity: [0.2, 1] } : { pathLength: 1, opacity: 1 }}
                transition={{ duration: 0.38, delay: active ? 0.05 : 0, ease: [0.22, 1, 0.36, 1] }}
            />
        </svg>
    );
}

function AgentIcon({ active, className }: AnimatedIconProps) {
    return (
        <svg {...svgProps(className)}>
            <motion.rect
                x="3.5"
                y="4.5"
                width="17"
                height="15"
                rx="3"
                style={{ transformOrigin: '12px 12px' }}
                initial={false}
                animate={active ? { scale: [1, 1.05, 1] } : { scale: 1 }}
                transition={{ duration: 0.36, ease: [0.22, 1, 0.36, 1] }}
            />
            <motion.path
                d="M8.5 9.5l2.8 2.5-2.8 2.5"
                initial={false}
                animate={{ x: active ? [0, 1.2, 0] : 0 }}
                transition={{ duration: 0.34, ease: [0.22, 1, 0.36, 1] }}
            />
            <motion.line
                x1="13"
                x2="16"
                y1="14.5"
                y2="14.5"
                initial={false}
                animate={active ? { opacity: [1, 0.35, 1] } : { opacity: 1 }}
                transition={{ duration: 0.42, ease: [0.22, 1, 0.36, 1] }}
            />
        </svg>
    );
}

export const SETTINGS_TAB_ICONS = {
    general: GeneralIcon,
    appearance: AppearanceIcon,
    personalization: PersonalizationIcon,
    providers: ProvidersIcon,
    agent: AgentIcon,
    data: DataPrivacyIcon,
} as const;
