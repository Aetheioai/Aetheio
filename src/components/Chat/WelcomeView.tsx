import React, { memo, useState } from 'react';
import { useTypewriter } from '../../hooks/useTypewriter';
import { selectWelcomeMessage } from '../../utils/welcomeMessage';

interface WelcomeViewProps {
  userName?: string | null;
}

/** Pick once per mount in useState so typing never reshuffles the greeting. */
export const WelcomeView: React.FC<WelcomeViewProps> = memo(({ userName }) => {
  const [title] = useState(() => selectWelcomeMessage(userName));
  const { shown } = useTypewriter(title);

  return (
    <div className="w-full flex items-center justify-center select-none py-4 anim-welcome-in">
      {/* Screen readers get the full line at once rather than character by character. */}
      <h1
        aria-label={title}
        className="text-[26px] sm:text-[30px] md:text-[32px] font-medium text-[var(--color-text-primary)] tracking-[-0.02em] leading-[1.15] text-center text-balance"
      >
        <span aria-hidden="true">{shown}</span>
      </h1>
    </div>
  );
});

WelcomeView.displayName = 'WelcomeView';
