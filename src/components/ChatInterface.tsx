
import React, { useCallback, useEffect, useMemo, useRef, useState, memo } from 'react';
import {
    ChatMessage,
    ChatSession,
    Sender,
    UserProfile,
    ProjectFile,
    MessageQuote,
} from '../types';
import { X, Layers } from 'lucide-react';
import { type CompactionInfo } from '../services/contextCompaction';
import { ChatHeader } from './Chat/ChatHeader';
import { MessageList } from './Chat/MessageList';
import { WelcomeView } from './Chat/WelcomeView';
import { OverviewPanel } from './Workspace/OverviewPanel';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import { useCssPresence } from '../hooks/useCssPresence';

import { ChatInput } from './Chat/ChatInput';
import { useChatStore } from '../store/useChatStore';
import { dbService } from '../services/supabaseService';
import { useToast } from './ui/Toast';
import { capExtractedText, extractDocxText, extractPdfText, resizeImage } from '../utils/attachmentProcessing';
import { extractWorkbookText } from '../services/workspace/previewExcel';

const MAX_FILE_UPLOAD_COUNT = 3;
const MAX_FILE_SIZE_MB = 30;
const MOBILE_UA_RE = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i;
const TEXT_FILE_EXT_RE = /\.(txt|csv|md|json|js|jsx|ts|tsx|py|html|css|c|cpp|h|java|go|rs|sh|sql|xml|yaml|yml)$/i;

type UploadedAttachment = {
    file: File;
    name?: string;
    type?: string;
    base64: string;
    previewUrl: string;
    width?: number;
    height?: number;
    duration?: number;
    textContent?: string;
};

/** One uploaded file in the shape the ChatMessage attachment list expects. */
const toMessageAttachment = (f: UploadedAttachment) => ({
    name: f.file.name || 'file',
    type: f.file.type || '',
    url: f.previewUrl,
    base64: f.base64,
    width: f.width,
    height: f.height,
    duration: f.duration,
    textContent: f.textContent,
});

interface ChatInterfaceProps {
    messages: ChatMessage[];
    isLoading: boolean;
    isFetchingHistory: boolean;
    onSendMessage: (message: ChatMessage) => void;
    onRetry: (messageId?: string) => void;
    onStopGeneration: () => void;
    onEditMessage: (id: string, text: string) => void;
    userProfile: UserProfile | null;
    onNewChat: () => void;
    onToggleSidebar?: () => void;
    activeSession?: ChatSession;
    activeChatId?: string | null;
    compactionNotice?: CompactionInfo | null;
    onDismissCompactionNotice?: () => void;
    onCompactChat?: () => void;
    isCompacting?: boolean;
    projectName?: string;
    /** Files offered by the composer's @mention picker in a project chat. */
    projectFiles?: ProjectFile[];
    onBackToProjects?: () => void;
    onToggleProjectDetails?: () => void;
    embedded?: boolean;
    externalWorkspaceOpen?: boolean;
    onExternalWorkspaceClose?: () => void;
}

const ChatInterface: React.FC<ChatInterfaceProps> = ({
    messages,
    isLoading,
    isFetchingHistory,
    onSendMessage,
    onRetry,
    onStopGeneration,
    onEditMessage,
    userProfile,
    onNewChat,
    onToggleSidebar,
    activeSession,
    activeChatId,
    compactionNotice,
    onDismissCompactionNotice,
    onCompactChat,
    isCompacting,
    projectName,
    projectFiles,
    onBackToProjects,
    onToggleProjectDetails,
    embedded = false,
    externalWorkspaceOpen,
    onExternalWorkspaceClose,
}) => {
    const { showToast } = useToast();
    const [input, setInput] = useState('');
    const [isWorkspaceOpen, setIsWorkspaceOpen] = useState(false);
    const storePanelOpen = useWorkspaceStore((state) => state.panelOpen);
    const storeSessionId = useWorkspaceStore((state) => state.activeSessionId);

    useEffect(() => {
        if (!embedded && activeChatId && storeSessionId === activeChatId && storePanelOpen) {
            setIsWorkspaceOpen(true);
        }
    }, [embedded, activeChatId, storeSessionId, storePanelOpen]);

    const [uploadedFile, setUploadedFile] = useState<UploadedAttachment | null>(null);
    const [additionalUploadedFiles, setAdditionalUploadedFiles] = useState<UploadedAttachment[]>([]);
    const [isUploading, setIsUploading] = useState(false);
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const messagesEndRef = useRef<HTMLDivElement>(null);
    const [pendingQuotes, setPendingQuotes] = useState<MessageQuote[]>([]);
    const [hiddenUndoIds, setHiddenUndoIds] = useState<Set<string>>(() => new Set());
    const blobUrlsRef = useRef<string[]>([]);

    const activeChatIdRef = useRef(activeChatId);
    activeChatIdRef.current = activeChatId;

    const messagesRef = useRef(messages);
    messagesRef.current = messages;

    const prevActiveChatIdRef = useRef(activeChatId);
    useEffect(() => {
        if (prevActiveChatIdRef.current === activeChatId) return;
        prevActiveChatIdRef.current = activeChatId;
        // A draft belongs to the chat it was typed in. Carrying the text or a
        // file into another conversation would send the wrong message there.
        setInput('');
        setPendingQuotes([]);
        setHiddenUndoIds(new Set());
        for (const file of [uploadedFile, ...additionalUploadedFiles]) {
            if (!file?.previewUrl) continue;
            const i = blobUrlsRef.current.indexOf(file.previewUrl);
            if (i !== -1) {
                URL.revokeObjectURL(blobUrlsRef.current[i]);
                blobUrlsRef.current.splice(i, 1);
            }
        }
        setUploadedFile(null);
        setAdditionalUploadedFiles([]);
        if (fileInputRef.current) fileInputRef.current.value = '';
    }, [activeChatId]);

    const workspaceHostRef = useRef<HTMLDivElement>(null);
    const workspaceOpenRef = useRef(isWorkspaceOpen);
    useEffect(() => {
        workspaceOpenRef.current = isWorkspaceOpen;
    }, [isWorkspaceOpen]);

    // The workspace store follows the visible chat even while its panel is
    // closed, so tool activity and preview requests never leak across chats.
    // Project chats render a second ChatInterface in another view; views are
    // kept mounted (hidden) in an LRU, so a hidden instance must never
    // retarget the global workspace store when its chat prop changes.
    useEffect(() => {
        if (embedded) return;
        const node = workspaceHostRef.current;
        const isVisible = !node || typeof node.getClientRects !== 'function' || node.getClientRects().length > 0;
        if (!isVisible) return;
        useWorkspaceStore.getState().setActiveSession(activeChatId ?? null);
        if (!activeChatId) setIsWorkspaceOpen(false);
    }, [embedded, activeChatId]);

    // Re-claim the store when this chat view becomes visible again after
    // another mounted chat took it over; otherwise the Files panel would stay
    // pointed at the previous workspace until manually refreshed.
    useEffect(() => {
        if (embedded) return;
        const node = workspaceHostRef.current;
        if (!node || typeof IntersectionObserver === 'undefined') return;
        const observer = new IntersectionObserver((entries) => {
            if (!entries.some((entry) => entry.isIntersecting)) return;
            const sessionId = activeChatIdRef.current;
            useWorkspaceStore.getState().setActiveSession(sessionId ?? null);
            if (sessionId && workspaceOpenRef.current && !useWorkspaceStore.getState().panelOpen) {
                // The panel is mounted but a hidden instance's unmount cleared
                // the flag; re-open it so its file list refreshes.
                useWorkspaceStore.getState().setPanelOpen(true);
            }
        });
        observer.observe(node);
        return () => observer.disconnect();
    }, [embedded]);

    const visibleMessages = useMemo(() => {
        return messages.filter((m) => m.sender !== Sender.SYSTEM && !hiddenUndoIds.has(m.id));
    }, [messages, hiddenUndoIds]);

    useEffect(() => {
        const onUndoToMessage = (event: Event) => {
            const detail = (
                event as CustomEvent<{ sessionId?: string | null; messageId?: string; text?: string }>
            ).detail;
            if (!detail?.messageId) return;
            if (detail.sessionId && activeChatIdRef.current && detail.sessionId !== activeChatIdRef.current) {
                return;
            }
            const current = messagesRef.current;
            const targetIdx = current.findIndex((m) => m.id === detail.messageId);
            if (targetIdx === -1) return;
            const idsToDelete = current.slice(targetIdx).map((m) => m.id);
            setHiddenUndoIds((prev) => {
                const next = new Set(prev);
                for (const id of idsToDelete) next.add(id);
                return next;
            });
            setInput(detail.text ?? '');
            window.setTimeout(() => textareaRef.current?.focus(), 60);

            const targetSessionId = detail.sessionId || activeChatIdRef.current || null;
            if (targetSessionId) {
                for (const id of idsToDelete) {
                    void dbService.deleteMessage(targetSessionId, id).catch(() => {});
                }
            }
        };
        window.addEventListener('aetheio-undo-to-message', onUndoToMessage);
        return () => window.removeEventListener('aetheio-undo-to-message', onUndoToMessage);
    }, []);

    useEffect(() => {
        return () => {
            blobUrlsRef.current.forEach(url => URL.revokeObjectURL(url));
            blobUrlsRef.current = [];
        };
    }, []);

    // Autofocus input when transitioning from greeting screen to active chat session (desktop only).
    // Note: there is deliberately no refocus on every messages.length change —
    // that used to steal focus from session rename fields, the model search,
    // and settings inputs mid-interaction.
    const prevMessagesCountRef = useRef(visibleMessages.length);
    useEffect(() => {
        const isMobileDevice = typeof window !== 'undefined' && (
            MOBILE_UA_RE.test(navigator.userAgent) ||
            window.innerWidth < 1024
        );
        const prevCount = prevMessagesCountRef.current;
        prevMessagesCountRef.current = visibleMessages.length;
        if (isMobileDevice) return;

        if (visibleMessages.length > 0 && prevCount === 0) {
            const timer = setTimeout(() => {
                textareaRef.current?.focus();
            }, 100);
            return () => clearTimeout(timer);
        }
    }, [visibleMessages.length]);

    // Prefill from the Prompt Enhancer panel — "Use in chat" stores the
    // enhanced prompt in localStorage and dispatches a navigate-to-chat event.
    // Writing Tools (Humanizer / Paraphraser / Translator / Grammar Fixer /
    // Writing Partner) and OCR reuse the same mechanism with the shared
    // pending-output key.
    useEffect(() => {
        if (embedded) return;
        const handleEnhancerPrefill = (e: Event) => {
            const customEvent = e as CustomEvent;
            const { view } = customEvent.detail || {};
            if (view !== 'chat') return;
            try {
                const pending =
                    localStorage.getItem('aetheio_enhancer_pending_prompt') ||
                    localStorage.getItem('aetheio_writingtools_pending_prompt') ||
                    localStorage.getItem('aetheio_paper_pending_prompt');
                if (pending) {
                    localStorage.removeItem('aetheio_enhancer_pending_prompt');
                    localStorage.removeItem('aetheio_writingtools_pending_prompt');
                    localStorage.removeItem('aetheio_paper_pending_prompt');
                    setInput(pending);
                    setTimeout(() => textareaRef.current?.focus(), 80);
                }
            } catch (_) {}
        };
        window.addEventListener('aetheio-navigate', handleEnhancerPrefill);
        return () => {
            window.removeEventListener('aetheio-navigate', handleEnhancerPrefill);
        };
    }, [embedded]);

    const clearAttachments = useCallback(() => {
        setUploadedFile(null);
        setAdditionalUploadedFiles([]);
        if (fileInputRef.current) fileInputRef.current.value = '';
    }, []);

    const readFileAsBase64 = useCallback(
        (file: File): Promise<UploadedAttachment | null> => {
            return new Promise((resolve) => {
                const reader = new FileReader();
                // A read that fails or is aborted must still settle the promise:
                // an unsettled one left the composer in "uploading" forever.
                reader.onerror = () => resolve(null);
                reader.onabort = () => resolve(null);
                reader.onloadend = async () => {
                    const result = reader.result;
                    if (typeof result !== 'string' || !result.includes(',')) {
                        resolve(null);
                        return;
                    }
                    let finalBase64 = result.slice(result.indexOf(',') + 1);
                    const finalPreviewUrl = URL.createObjectURL(file);
                    blobUrlsRef.current.push(finalPreviewUrl);

                    let width: number | undefined;
                    let height: number | undefined;
                    let duration: number | undefined;
                    let textContent: string | undefined;

                    if (file.type.startsWith('image/')) {
                        try {
                            const resized = await resizeImage(result, 1024, 1024, 0.7);
                            finalBase64 = resized.dataUrl.split(',')[1];
                            width = resized.width;
                            height = resized.height;
                        } catch (e) {
                            console.error('Failed to resize image:', e);
                        }
                    } else if (file.type.startsWith('audio/')) {
                        try {
                            duration = await new Promise<number>((resolveAudio) => {
                                const audio = new Audio(finalPreviewUrl);
                                const settle = (val: number) => {
                                    audio.src = '';
                                    resolveAudio(val);
                                };
                                audio.addEventListener('loadedmetadata', () => settle(audio.duration), { once: true });
                                audio.addEventListener('error', () => settle(0), { once: true });
                            });
                        } catch (e) {
                            console.error('Failed to get audio duration:', e);
                        }
                    } else if (
                        file.type === 'application/pdf' ||
                        file.name.toLowerCase().endsWith('.pdf')
                    ) {
                        // PDFs used to travel as base64 only, which no
                        // OpenAI-compatible chat endpoint can read. Extracting
                        // the text layer makes the document readable on every
                        // provider; a scan has none, and says so instead of
                        // arriving as silence.
                        try {
                            const extracted = await extractPdfText(await file.arrayBuffer());
                            if (extracted.hasTextLayer) {
                                textContent =
                                    `[PDF text, ${extracted.pageCount} page${extracted.pageCount === 1 ? '' : 's'}` +
                                    `${extracted.truncated ? ', truncated' : ''}]\n${extracted.text}`;
                            } else if (extracted.pageCount > 0) {
                                textContent =
                                    `[This PDF has ${extracted.pageCount} pages but no text layer — it is most likely a scan. ` +
                                    'Its contents cannot be read as text. Ask the user to paste the relevant part, or upload a text-based PDF.]';
                            }
                        } catch (e) {
                            console.error('Failed to extract PDF text:', e);
                        }
                        resolve({ file, name: file.name, type: file.type, base64: finalBase64, previewUrl: finalPreviewUrl, textContent });
                        return;
                    } else if (file.name.toLowerCase().endsWith('.xlsx')) {
                        // Workbooks are zips: extract the sheet text so the model
                        // reads the data instead of receiving opaque bytes.
                        try {
                            const extracted = await extractWorkbookText(
                                new Uint8Array(await file.arrayBuffer())
                            );
                            if (extracted.text) textContent = extracted.text;
                        } catch (e) {
                            console.error('Failed to extract spreadsheet text:', e);
                        }
                        resolve({ file, name: file.name, type: file.type, base64: finalBase64, previewUrl: finalPreviewUrl, textContent });
                        return;
                    } else if (
                        file.type.startsWith('text/') ||
                        file.name.toLowerCase().endsWith('.docx') ||
                        TEXT_FILE_EXT_RE.test(file.name)
                    ) {
                        try {
                            if (file.name.toLowerCase().endsWith('.docx')) {
                                // Word files are ZIP archives — extract readable text
                                // so the model can actually read the document.
                                const buf = await file.arrayBuffer();
                                textContent = await extractDocxText(buf);
                                resolve({ file, name: file.name, type: file.type, base64: finalBase64, previewUrl: finalPreviewUrl, textContent });
                                return;
                            }
                            const textReader = new FileReader();
                            textReader.onerror = () => resolve(null);
                            textReader.onload = () => {
                                textContent = capExtractedText(
                                    typeof textReader.result === 'string' ? textReader.result : ''
                                ).text;
                                resolve({ file, name: file.name, type: file.type, base64: finalBase64, previewUrl: finalPreviewUrl, textContent });
                            };
                            textReader.readAsText(file);
                            return;
                        } catch (e) {
                            console.error('Failed to read text file:', e);
                        }
                    }

                    resolve({ file, name: file.name, type: file.type, base64: finalBase64, previewUrl: finalPreviewUrl, width, height, duration, textContent });
                };
                reader.readAsDataURL(file);
            });
        },
        []
    );

    const processSelectedFiles = useCallback(async (files: File[]) => {
        // A cancelled file dialog passes an empty list; don't flash the spinner.
        if (files.length === 0) return;
        setIsUploading(true);
        try {
            const currentTotal = (uploadedFile ? 1 : 0) + additionalUploadedFiles.length;
            const remaining = MAX_FILE_UPLOAD_COUNT - currentTotal;

            // Any file type is accepted (raw file input — the Heavy model reads
            // the bytes); only the size and count limits apply.
            const validFiles = files.filter(file => {
                if (file.size > MAX_FILE_SIZE_MB * 1024 * 1024) {
                    showToast(`"${file.name}" exceeds the ${MAX_FILE_SIZE_MB} MB size limit.`, 'error');
                    return false;
                }
                return true;
            });

            const filesToProcess = validFiles.slice(0, remaining);

            if (validFiles.length > remaining) {
                showToast(`You can only upload up to ${MAX_FILE_UPLOAD_COUNT} files.`, 'info');
            }
            if (filesToProcess.length === 0) return;

            const readFiles = await Promise.all(
                filesToProcess.map(file => readFileAsBase64(file))
            );
            const newUploadedFiles = readFiles.filter(
                (item): item is UploadedAttachment => item !== null
            );
            if (newUploadedFiles.length < readFiles.length) {
                showToast('One or more files could not be read.', 'error');
            }
            if (newUploadedFiles.length === 0) return;

            if (!uploadedFile) {
                setUploadedFile(newUploadedFiles[0]);
                setAdditionalUploadedFiles(prev => [...prev, ...newUploadedFiles.slice(1)]);
            } else {
                setAdditionalUploadedFiles(prev => [...prev, ...newUploadedFiles]);
            }
        } finally {
            setIsUploading(false);
        }
    }, [readFileAsBase64, uploadedFile, additionalUploadedFiles, showToast]);

    // Stable handler for ChatInput's memo: an inline arrow here would be a
    // fresh identity every render and defeat memo(ChatInput), re-rendering
    // the composer on every streamed token batch.
    const handleRemoveAttachment = useCallback((index: number) => {
        const urls = blobUrlsRef.current;
        if (index === 0) {
            if (uploadedFile?.previewUrl) {
                const i = urls.indexOf(uploadedFile.previewUrl);
                if (i !== -1) {
                    URL.revokeObjectURL(urls[i]);
                    urls.splice(i, 1);
                }
            }
            if (additionalUploadedFiles.length > 0) {
                setUploadedFile(additionalUploadedFiles[0]);
                setAdditionalUploadedFiles(prev => prev.slice(1));
            } else {
                setUploadedFile(null);
            }
        } else {
            const removedFile = additionalUploadedFiles[index - 1];
            if (removedFile?.previewUrl) {
                const i = urls.indexOf(removedFile.previewUrl);
                if (i !== -1) {
                    URL.revokeObjectURL(urls[i]);
                    urls.splice(i, 1);
                }
            }
            setAdditionalUploadedFiles(prev => prev.filter((_, i) => i !== index - 1));
        }
    }, [uploadedFile, additionalUploadedFiles]);

    const handleFileChange = useCallback(async (event: React.ChangeEvent<HTMLInputElement>) => {
        const input = event.target;
        const selectedFiles = input.files ? Array.from(input.files) : [];
        // Clear the value so picking the same file again (after removing the
        // attachment) still fires a change event.
        input.value = '';
        await processSelectedFiles(selectedFiles);
    }, [processSelectedFiles]);

    const handlePaste = useCallback(async (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
        const clipboardFiles = event.clipboardData.files ? Array.from(event.clipboardData.files) : [];
        if (clipboardFiles.length > 0) {
            await processSelectedFiles(clipboardFiles);
        }
    }, [processSelectedFiles]);

    const handleQuote = useCallback((text: string) => {
        const quote: MessageQuote = { text, author: 'Assistant' };
        // A second selection adds to the reply instead of replacing the first,
        // so several passages can be answered together. Re-quoting the same
        // text is a no-op rather than a duplicate card.
        setPendingQuotes((prev) => (prev.some((item) => item.text === text) ? prev : [...prev, quote]));
        setTimeout(() => {
            if (textareaRef.current) {
                textareaRef.current.focus();
                textareaRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            }
        }, 50);
    }, []);

    const handleRemoveQuote = useCallback((index: number) => {
        setPendingQuotes((prev) => prev.filter((_, i) => i !== index));
    }, []);

    const handleToggleWorkspace = useCallback(() => {
        setIsWorkspaceOpen((open) => !open);
    }, []);

    const handleSend = useCallback((textOverride?: string) => {
        const effectiveInput = typeof textOverride === 'string' ? textOverride : input;
        if (!effectiveInput.trim() && !uploadedFile && pendingQuotes.length === 0) return;

        const attachments = uploadedFile ? [toMessageAttachment(uploadedFile)] : [];
        const additionalAttachments = additionalUploadedFiles.map(toMessageAttachment);

        const enabledTools = useChatStore.getState().enabledTools;

        onSendMessage({
            id: crypto.randomUUID(),
            sender: Sender.USER,
            text: effectiveInput.trim(),
            model: undefined,
            timestamp: Date.now(),
            file: attachments[0],
            additionalFiles: additionalAttachments.length > 0 ? additionalAttachments : undefined,
            quotes: pendingQuotes.length > 0 ? [...pendingQuotes] : undefined,
            enabledTools: enabledTools.length > 0 ? [...enabledTools] : undefined,
        });

        if (!embedded && visibleMessages.length === 0) {
            useChatStore.getState().incrementSessionCount();
        }

        setInput('');
        setPendingQuotes([]);
        clearAttachments();

        // Keyboard bounce fix: do NOT force a delayed refocus on mobile. The
        // send button already prevents pointerdown-default, so focus never
        // left the textarea — the keyboard stays up. A forced focus here
        // (especially ~50ms after send) re-triggers keyboard show/hide churn
        // while the composer re-renders and the visual viewport is still
        // resizing, which read as keyboard down→up→down. On desktop, refocus
        // is still a cheap safety net for keyboard-send paths.
        if (typeof window !== 'undefined' && window.matchMedia('(pointer: fine)').matches) {
            setTimeout(() => {
                if (document.activeElement !== textareaRef.current) {
                    textareaRef.current?.focus();
                }
            }, 50);
        }
    }, [embedded, input, pendingQuotes, uploadedFile, additionalUploadedFiles, onSendMessage, clearAttachments, visibleMessages.length]);

    // Interactive options card (OptionsRenderer): tapping an answer SENDS it
    // immediately as the user's message; the "type your own answer" row
    // dispatches an empty string and just focuses the input.
    const handleSendRef = useRef(handleSend);
    handleSendRef.current = handleSend;
    useEffect(() => {
        const onOptionsPick = (e: Event) => {
            // Every mounted instance listens (views stay mounted but hidden in
            // an LRU); only the one on screen may answer the card, or a cached
            // view sends a second copy into the wrong chat.
            const node = workspaceHostRef.current;
            if (node && typeof node.getClientRects === 'function' && node.getClientRects().length === 0) {
                return;
            }
            const detail = (e as CustomEvent<{ text: string }>).detail;
            const text = (detail?.text || '').trim();
            if (text) {
                handleSendRef.current(text);
            } else {
                setTimeout(() => {
                    textareaRef.current?.focus();
                }, 50);
            }
        };
        window.addEventListener('aetheio-options-pick', onOptionsPick);
        return () => window.removeEventListener('aetheio-options-pick', onOptionsPick);
    }, [embedded]);

    // Global shortcut landing pads — useKeyboardShortcuts (app shell)
    // dispatches these; the composer lives here, so this is where focus happens.
    useEffect(() => {
        if (embedded) return;
        const focusComposer = () => {
            // Ignore while a dialog owns the screen — the shortcut would
            // silently fight the modal for focus.
            if (document.querySelector('[role="dialog"], [aria-modal="true"]')) return;
            textareaRef.current?.focus();
        };
        window.addEventListener('aetheio-focus-composer', focusComposer);
        return () => window.removeEventListener('aetheio-focus-composer', focusComposer);
    }, [embedded]);

    const effectiveWorkspaceOpen = embedded ? Boolean(externalWorkspaceOpen) : isWorkspaceOpen;
    const overviewPresence = useCssPresence(effectiveWorkspaceOpen, 220);
    const handleCloseWorkspacePanel = useCallback(() => {
        if (embedded) onExternalWorkspaceClose?.();
        else {
            setIsWorkspaceOpen(false);
            useWorkspaceStore.getState().setPanelOpen(false);
        }
    }, [embedded, onExternalWorkspaceClose]);

    useEffect(() => {
        if (embedded || !activeChatId) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.ctrlKey && event.altKey && event.key.toLowerCase() === 'o') {
                event.preventDefault();
                setIsWorkspaceOpen((open) => !open);
            }
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [embedded, activeChatId]);

    return (
        <div ref={workspaceHostRef} className="flex h-full w-full min-h-0">
        <div className="flex flex-col h-full bg-transparent relative flex-1 min-w-0">

            {!embedded && (
                <div className="absolute top-0 left-0 right-0 z-30 pointer-events-none bg-transparent">
                    <ChatHeader
                        onNewChat={onNewChat}
                        onToggleSidebar={onToggleSidebar}
                        activeSession={activeSession}
                        projectName={projectName}
                        onBackToProjects={onBackToProjects}
                        onToggleProjectDetails={onToggleProjectDetails}
                        onToggleWorkspace={activeChatId ? handleToggleWorkspace : undefined}
                        workspaceOpen={isWorkspaceOpen}
                    />
                </div>
            )}

            <div className="flex-1 flex flex-col relative min-h-0 h-full overflow-hidden">
                {/* `chat-canvas` is only named during the new-chat crossfade
                    (see App.startNewChat + index.css), so the composer below
                    stays put while the conversation swaps. */}
                <div className="chat-canvas flex-1 flex flex-col min-h-0 relative overflow-hidden h-full">
                    {visibleMessages.length > 0 ? (
                        <MessageList
                            messages={visibleMessages} isLoading={isLoading} isFetchingHistory={isFetchingHistory}
                            onRetry={onRetry}
                            onEditMessage={onEditMessage} activeChatId={activeChatId}
                            messagesEndRef={messagesEndRef}
                            onQuote={handleQuote}
                        />
                    ) : embedded ? (
                        <div className="flex-1" />
                    ) : (
                        /* Optical centering: the header is an overlay (no layout
                           space) and the composer eats ~90px at the bottom, so
                           plain justify-center rides high — pad the top by the
                           header height and the bottom by the composer zone to
                           land the greeting midway between the two. */
                        <div className="flex-1 flex flex-col justify-center px-4 sm:px-6 overflow-y-auto custom-scrollbar pt-14 sm:pt-16 pb-10 sm:pb-14">
                            <div className="w-full max-w-3xl mx-auto">
                                {!input.trim() && (
                                    // Remount per chat so the typewriter greeting
                                    // replays on every new chat, not just the first.
                                    <div key={activeChatId ?? 'new-chat'}>
                                        <WelcomeView
                                            userName={userProfile?.name}
                                        />
                                    </div>
                                )}
                            </div>
                        </div>
                    )}
                </div>

                {/* NOT keyed per chat: sending the first message of a fresh chat
                    assigns a session id mid-send (null → id), so a per-chat key
                    remounted the whole composer and replayed rise-in exactly on
                    top of the message list entrance + scroll glide — the visible
                    "jump out of the animations". The composer looks identical in
                    every chat, so it needs no remount; anim-composer-in still runs
                    once when the chat view mounts, and the plus/model popovers
                    already close via their outside-click handler. */}
                {/* Floating disconnected composer container */}
                <div className="anim-composer-in w-full flex flex-col items-center shrink-0 z-10 bg-gradient-to-t from-[var(--color-bg-primary)] via-[var(--color-bg-primary)]/90 to-transparent pt-1 pb-[max(10px,env(safe-area-inset-bottom))] sm:pt-2 sm:pb-3.5 px-3 sm:px-6">
                    <div className="max-w-3xl mx-auto w-full flex flex-col items-center">
                        {compactionNotice && (
                            <div
                                className="w-full mb-2 rounded-2xl border border-[var(--color-border-subtle)] bg-[var(--color-bg-secondary)]/70 px-3.5 py-2 sm:py-2.5 flex items-center gap-2.5"
                            >
                                <div className="w-7 h-7 rounded-lg bg-[var(--color-accent)]/10 text-[var(--color-accent)] flex items-center justify-center shrink-0 border border-[var(--color-accent)]/25">
                                    <Layers size={14} />
                                </div>
                                <div className="flex-1 min-w-0">
                                    <p className="text-[11px] font-semibold text-[var(--color-text-primary)] leading-tight">
                                        Context compacted
                                    </p>
                                    <p className="text-[10px] text-[var(--color-text-tertiary)] mt-0.5 leading-snug truncate sm:whitespace-normal">
                                        Earlier messages were summarized to keep conversation in context.
                                    </p>
                                </div>
                                <button
                                    type="button"
                                    onClick={onDismissCompactionNotice}
                                    aria-label="Dismiss compaction notice"
                                    title="Dismiss"
                                    className="p-1.5 -m-1 rounded-md text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer shrink-0"
                                >
                                    <X size={13} />
                                </button>
                            </div>
                        )}
                        <div className="relative z-10 w-full">
                            <ChatInput
                                input={input} setInput={setInput} handleSend={handleSend}
                                handleFileChange={handleFileChange} handlePaste={handlePaste}
                                onDropFiles={processSelectedFiles}
                                isLoading={isLoading} onStopGeneration={onStopGeneration}
                                isUploading={isUploading}
                                uploadedFile={uploadedFile} additionalFiles={additionalUploadedFiles}
                                attachmentCount={(uploadedFile ? 1 : 0) + additionalUploadedFiles.length}
                                onRemoveAttachment={handleRemoveAttachment}
                                fileInputRef={fileInputRef} textareaRef={textareaRef}
                                placeholder={embedded ? 'Message sub-agent…' : 'Ask anything, @ to mention'}
                                pendingQuotes={pendingQuotes}
                                onRemoveQuote={handleRemoveQuote}
                                activeChatId={activeChatId}
                                projectFiles={projectFiles}
                                onCompactChat={onCompactChat}
                                isCompacting={isCompacting}
                                isEmptyChat={visibleMessages.length === 0}
                                embedded={embedded}
                            />
                        </div>
                    </div>
                </div>
            </div>

        </div>
        {overviewPresence.mounted && activeChatId && (
            <OverviewPanel
                sessionId={activeChatId}
                exiting={overviewPresence.exiting}
                onClose={handleCloseWorkspacePanel}
            />
        )}
        </div>
    );
};
export default memo(ChatInterface);
