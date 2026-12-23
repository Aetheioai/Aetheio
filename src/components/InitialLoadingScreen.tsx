import React from 'react';
import { motion } from 'motion/react';

export const InitialLoadingScreen: React.FC = () => {
  return (
    <motion.div 
      initial={{ opacity: 1 }}
      exit={{ 
        opacity: 0,
        transition: { duration: 0.24, ease: "easeOut" }
      }}
      className="fixed inset-0 z-[var(--z-max)] bg-[var(--color-bg-primary)] flex items-center justify-center overflow-hidden"
    >
      <div className="absolute inset-0 bg-[var(--color-bg-primary)] overflow-hidden pointer-events-none">
        <motion.div 
          animate={{ 
            opacity: [0.3, 0.5, 0.3],
            scale: [1, 1.1, 1],
          }}
          transition={{ duration: 8, repeat: Infinity, ease: "easeInOut" }}
          className="absolute inset-0 bg-gradient-radial from-[var(--color-brand-primary)]/5 to-transparent"
        />
      </div>

      <motion.div
        initial={{ opacity: 0, scale: 0.8 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: 1.1 }}
        transition={{ duration: 0.32, ease: [0.16, 1, 0.3, 1] }}
        className="relative flex items-center justify-center"
      >
        <svg viewBox="147 100 960 960" className="w-[180px] h-[180px] md:w-[240px] md:h-[240px]">
          <defs>
            <path id="upper-mark-loader" d="M626,202 L625,203 L609,204 L608,205 L604,205 L603,206 L599,206 L598,207 L594,207 L593,208 L586,209 L582,211 L579,211 L564,216 L561,218 L549,222 L540,227 L538,227 L532,230 L530,232 L518,238 L496,253 L479,267 L455,291 L445,303 L426,330 L425,333 L420,340 L416,349 L414,351 L413,355 L406,368 L406,370 L400,383 L393,404 L393,407 L391,411 L390,419 L388,424 L388,428 L387,429 L386,440 L385,441 L385,448 L384,449 L384,456 L383,457 L383,470 L382,471 L382,500 L383,501 L383,514 L384,515 L384,523 L385,524 L387,543 L388,544 L388,548 L389,549 L390,557 L393,565 L394,572 L401,593 L408,608 L408,610 L420,634 L435,658 L451,679 L481,710 L514,736 L533,748 L554,759 L545,752 L530,737 L520,725 L505,702 L492,674 L487,659 L486,652 L485,651 L485,647 L484,646 L483,638 L482,637 L481,624 L480,623 L479,594 L480,593 L481,571 L482,570 L482,565 L483,564 L483,560 L484,559 L487,544 L492,529 L494,526 L495,521 L498,516 L498,514 L512,488 L529,465 L552,442 L571,428 L581,423 L583,421 L600,413 L602,413 L605,411 L617,407 L620,407 L626,405 Z"/>
            <path id="lower-mark-loader" d="M628,406 L628,1006 L634,1006 L635,1005 L640,1005 L645,1003 L649,1003 L676,994 L705,980 L707,978 L712,976 L717,972 L723,969 L726,966 L737,959 L754,945 L783,916 L807,885 L825,856 L838,830 L838,828 L846,811 L855,784 L855,781 L857,777 L857,774 L858,773 L858,770 L860,766 L860,762 L863,753 L863,749 L864,748 L864,743 L865,742 L865,737 L866,736 L866,731 L867,730 L867,723 L868,722 L868,714 L869,713 L869,703 L870,702 L870,656 L869,655 L869,646 L868,645 L868,638 L867,637 L867,631 L866,630 L866,625 L865,624 L864,615 L863,614 L860,599 L857,592 L857,589 L853,580 L852,575 L850,572 L850,570 L848,567 L848,565 L838,544 L836,542 L828,527 L804,495 L771,463 L751,448 L748,447 L735,438 L709,425 L691,419 L688,417 L685,417 L674,413 L671,413 L666,411 L662,411 L661,410 L657,410 L656,409 Z"/>
            <linearGradient id="draw-stroke-loader" x1="350" y1="180" x2="900" y2="1020" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="var(--color-text-primary)"/>
              <stop offset="100%" stopColor="var(--color-text-primary)"/>
            </linearGradient>
            <filter id="stroke-glow-loader" x="-40%" y="-40%" width="180%" height="180%">
              <feGaussianBlur stdDeviation="4" result="blur"/>
              <feColorMatrix in="blur" type="matrix" values="0 0 0 0 0.93  0 0 0 0 0.91  0 0 0 0 0.84  0 0 0 .3 0" result="glow"/>
              <feMerge>
                <feMergeNode in="glow"/>
                <feMergeNode in="SourceGraphic"/>
              </feMerge>
            </filter>
            <style>{`
              .guide-loader { fill: none; stroke: url(#draw-stroke-loader); stroke-width: 5; stroke-linejoin: round; stroke-linecap: round; pathLength: 1; stroke-dasharray: 1; stroke-dashoffset: 1; filter: url(#stroke-glow-loader); animation: drawLoader 0.48s cubic-bezier(.65,0,.08,1) forwards; }
              .guide-loader.lower-line { animation-delay: 0.06s; }
              .fill-loader { fill: var(--color-text-primary); opacity: 0; transform-box: fill-box; transform-origin: center; animation: inkInLoader 0.24s cubic-bezier(.16,1,.3,1) 0.32s forwards; }
              .fill-loader.lower-fill { animation-delay: 0.36s; }
              @keyframes drawLoader { to { stroke-dashoffset: 0; } }
              @keyframes inkInLoader {
                0% { opacity: 0; transform: scale(.98); }
                100% { opacity: 1; transform: scale(1); }
              }
            `}</style>
          </defs>
          <g>
            <use className="fill-loader upper-fill" href="#upper-mark-loader"/>
            <use className="fill-loader lower-fill" href="#lower-mark-loader"/>
            <path className="guide-loader upper-line" d="M626,202 L625,203 L609,204 L608,205 L604,205 L603,206 L599,206 L598,207 L594,207 L593,208 L586,209 L582,211 L579,211 L564,216 L561,218 L549,222 L540,227 L538,227 L532,230 L530,232 L518,238 L496,253 L479,267 L455,291 L445,303 L426,330 L425,333 L420,340 L416,349 L414,351 L413,355 L406,368 L406,370 L400,383 L393,404 L393,407 L391,411 L390,419 L388,424 L388,428 L387,429 L386,440 L385,441 L385,448 L384,449 L384,456 L383,457 L383,470 L382,471 L382,500 L383,501 L383,514 L384,515 L384,523 L385,524 L387,543 L388,544 L388,548 L389,549 L390,557 L393,565 L394,572 L401,593 L408,608 L408,610 L420,634 L435,658 L451,679 L481,710 L514,736 L533,748 L554,759 L545,752 L530,737 L520,725 L505,702 L492,674 L487,659 L486,652 L485,651 L485,647 L484,646 L483,638 L482,637 L481,624 L480,623 L479,594 L480,593 L481,571 L482,570 L482,565 L483,564 L483,560 L484,559 L487,544 L492,529 L494,526 L495,521 L498,516 L498,514 L512,488 L529,465 L552,442 L571,428 L581,423 L583,421 L600,413 L602,413 L605,411 L617,407 L620,407 L626,405 Z" pathLength="1"/>
            <path className="guide-loader lower-line" d="M628,406 L628,1006 L634,1006 L635,1005 L640,1005 L645,1003 L649,1003 L676,994 L705,980 L707,978 L712,976 L717,972 L723,969 L726,966 L737,959 L754,945 L783,916 L807,885 L825,856 L838,830 L838,828 L846,811 L855,784 L855,781 L857,777 L857,774 L858,773 L858,770 L860,766 L860,762 L863,753 L863,749 L864,748 L864,743 L865,742 L865,737 L866,736 L866,731 L867,730 L867,723 L868,722 L868,714 L869,713 L869,703 L870,702 L870,656 L869,655 L869,646 L868,645 L868,638 L867,637 L867,631 L866,630 L866,625 L865,624 L864,615 L863,614 L860,599 L857,592 L857,589 L853,580 L852,575 L850,572 L850,570 L848,567 L848,565 L838,544 L836,542 L828,527 L804,495 L771,463 L751,448 L748,447 L735,438 L709,425 L691,419 L688,417 L685,417 L674,413 L671,413 L666,411 L662,411 L661,410 L657,410 L656,409 Z" pathLength="1"/>
          </g>
        </svg>
      </motion.div>
    </motion.div>
  );
};
