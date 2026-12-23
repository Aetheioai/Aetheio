import React from 'react';

export const RenderContext = React.createContext<{
  isStreaming: boolean;
  messageId?: string;
  /** Chat owning the workspace that `workspace://` directives resolve against. */
  workspaceSessionId?: string | null;
}>({ isStreaming: false });
