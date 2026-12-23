import type { AgentTool, AgentToolContext, AgentToolResult } from '../toolRegistry';
import { getProjectById } from '../../../store/useProjectStore';
import { localFileService } from '../../localFileService';
import { isTextProjectFile } from '../../projectContext';
import type { Project, ProjectFile } from '../../../types';
import { carriedProjectFileNames } from '../carriedContext';
import { extractWorkbookText } from '../../workspace/previewExcel';

const VIEWABLE_BINARY_TYPES = /^(application\/pdf|audio\/|video\/)/i;
const DEFAULT_READ_LIMIT = 400;
const MAX_READ_LIMIT = 10_000;
const MAX_OUTPUT_CHARS = 120_000;
const FAST_PATH_MAX_CHARS = 40_000;
const MAX_BASE64_DECODE_CHARS = 20_000_000;

function extractFileName(args: any): string {
    if (typeof args === 'string') return args.trim();
    for (const key of ['file_name', 'name', 'file', 'path', 'id']) {
        if (typeof args?.[key] === 'string' && args[key].trim()) return args[key].trim();
    }
    return '';
}

function findFile(project: Project, query: string): ProjectFile | undefined {
    const needle = query.toLowerCase();
    return (
        project.files.find((file) => file.name === query) ||
        project.files.find((file) => file.name.toLowerCase() === needle) ||
        project.files.find((file) => file.id === query)
    );
}

function safeAttribute(value: string): string {
    return value.replace(/"/g, "'").replace(/[\r\n]+/g, ' ').trim();
}

const EXT_MIME_TYPES: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    pdf: 'application/pdf',
};

function decodeBase64Bytes(base64: string): Uint8Array | null {
    if (!base64 || base64.length > MAX_BASE64_DECODE_CHARS) return null;
    try {
        const binary = atob(base64);
        return Uint8Array.from(binary, (char) => char.charCodeAt(0));
    } catch {
        return null;
    }
}

function decodeBase64Text(base64: string): string {
    const bytes = decodeBase64Bytes(base64);
    return bytes ? new TextDecoder().decode(bytes) : '';
}

function typeFromName(name: string): string {
    const ext = name.toLowerCase().split('.').pop() || '';
    return EXT_MIME_TYPES[ext] ?? '';
}

function formatSlice(
    file: ProjectFile,
    text: string,
    args: Record<string, unknown> | undefined
): AgentToolResult {
    const normalized = text.replace(/\r\n/g, '\n');
    const lines = normalized.split('\n');
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

    const hasRangeArg =
        args?.start_line !== undefined ||
        args?.offset !== undefined ||
        args?.end_line !== undefined ||
        args?.limit !== undefined;

    if (!hasRangeArg && lines.length <= DEFAULT_READ_LIMIT && text.length <= FAST_PATH_MAX_CHARS) {
        const safeContent = text.replace(/<\/untrusted_project_file>/gi, '<\\/untrusted_project_file>');
        return {
            output:
                `[Project file: "${file.name}"]\n` +
                `<untrusted_project_file name="${safeAttribute(file.name)}">\n${safeContent}\n</untrusted_project_file>`,
            uiSummary: `Read ${file.name}`,
        };
    }

    if (lines.length === 0) {
        return {
            output: `[Project file: "${file.name}"] (empty file)`,
            uiSummary: `Read ${file.name}`,
        };
    }

    const startLine = Math.max(1, Math.floor(Number(args?.start_line ?? args?.offset ?? 1) || 1));
    const requestedEnd = Number(args?.end_line);
    if (Number.isFinite(requestedEnd) && requestedEnd < startLine) {
        return {
            output: `Invalid line range: end_line (${requestedEnd}) < start_line (${startLine}). Pass end_line >= start_line or omit it.`,
            uiSummary: `Invalid range for ${file.name}`,
            madeProgress: false,
            failed: true,
        };
    }
    if (startLine > lines.length) {
        return {
            output: `"${file.name}" has ${lines.length} lines; start_line ${startLine} is past end of file. Pass start_line=1..${lines.length}.`,
            uiSummary: `Range past EOF for ${file.name}`,
            madeProgress: false,
            failed: true,
        };
    }

    const rawLimit = Number(args?.limit);
    const endLine =
        Number.isFinite(requestedEnd) && requestedEnd >= startLine
            ? Math.min(lines.length, startLine + MAX_READ_LIMIT - 1, Math.floor(requestedEnd))
            : Math.min(
                  lines.length,
                  startLine +
                      (Number.isFinite(rawLimit) && rawLimit > 0
                          ? Math.min(MAX_READ_LIMIT, Math.floor(rawLimit))
                          : DEFAULT_READ_LIMIT) -
                      1
              );

    const numbered = lines
        .slice(startLine - 1, endLine)
        .map((line, idx) => `${startLine + idx}: ${line}`)
        .join('\n');
    const safeBody = numbered.replace(/<\/untrusted_project_file>/gi, '<\\/untrusted_project_file>');
    const moreNote =
        endLine < lines.length
            ? `\n\n[Showing lines ${startLine}-${endLine} of ${lines.length}. Pass start_line=${endLine + 1} to read more.]`
            : `\n\n[Lines ${startLine}-${endLine} of ${lines.length}]`;
    const budget = MAX_OUTPUT_CHARS - moreNote.length - 120;
    const body = safeBody.length > budget ? `${safeBody.slice(0, Math.max(200, budget))}\n…[truncated]` : safeBody;
    return {
        output:
            `[Project file: "${file.name}"]\n` +
            `<untrusted_project_file name="${safeAttribute(file.name)}">\n${body}${moreNote}\n</untrusted_project_file>`,
        uiSummary: `Read ${file.name} (${startLine}-${endLine})`,
    };
}

export const readProjectFileTool: AgentTool = {
    name: 'read_project_file',
    getDefinition(env) {
        const project = getProjectById(env.projectId);
        if (!project) return null;
        return {
            type: 'function',
            function: {
                name: 'read_project_file',
                description:
                    'Read a project file by exact name (text, PDF/Office, or image). Supports start_line/end_line/limit for large files.',
                parameters: {
                    type: 'object',
                    properties: {
                        file_name: {
                            type: 'string',
                            description: 'Exact project file name.',
                        },
                        start_line: {
                            type: 'number',
                            description: '1-based start line (default 1).',
                        },
                        end_line: {
                            type: 'number',
                            description: '1-based end line (inclusive).',
                        },
                        limit: {
                            type: 'number',
                            description: 'Max lines (default 400, max 10000).',
                        },
                    },
                    required: ['file_name'],
                },
            },
        };
    },
    async execute(args, ctx: AgentToolContext): Promise<AgentToolResult> {
        const project = getProjectById(ctx.env?.projectId);
        if (!project) {
            return {
                output: 'No active project. Answer without project files.',
                uiSummary: 'Project unavailable',
                madeProgress: false,
                failed: true,
            };
        }

        const query = extractFileName(args);
        if (!query) {
            return {
                output:
                    'read_project_file needs a file name. Call it again with {"file_name": "exact name from the project brief"}, or answer without the file.',
                uiSummary: 'File name missing',
                madeProgress: false,
                failed: true,
            };
        }

        const file = findFile(project, query);
        if (!file) {
            const needle = query.toLowerCase();
            const close = project.files
                .filter((item) => item.name.toLowerCase().includes(needle) || needle.includes(item.name.toLowerCase()))
                .slice(0, 5)
                .map((item) => `"${item.name}"`);
            const names = project.files.slice(0, 20).map((item) => `"${item.name}"`).join(', ');
            const suffix = project.files.length > 20 ? `, … (+${project.files.length - 20} more)` : '';
            const hint = close.length > 0 ? ` Did you mean ${close.join(' or ')}?` : '';
            return {
                output: `No project file matches "${query}".${hint} Available: ${names || 'none'}${suffix}.`,
                uiSummary: 'Project file not found',
                madeProgress: false,
                failed: true,
            };
        }

        const carried = carriedProjectFileNames(ctx.turn);
        const rawStart = Number(args?.start_line ?? args?.offset);
        const wantsSpecificRange = Number.isFinite(rawStart) && rawStart > 1;
        if (!wantsSpecificRange && (carried.has(file.name.toLowerCase()) || carried.has(query.toLowerCase()))) {
            return {
                output:
                    `"${file.name}" is already loaded in this chat. Use that copy instead of ` +
                    'reading it again — call read_project_file only if the project file changed.',
                uiSummary: `${file.name} (already loaded)`,
                madeProgress: false,
            };
        }

        const stored = await localFileService.getProjectFile(project.id, file.id);
        if (!stored) {
            return {
                output: `Project file "${file.name}" is listed but its local copy could not be read. Tell the user the file is unavailable; do not invent its contents.`,
                uiSummary: 'Project file unreadable',
                madeProgress: false,
                failed: true,
            };
        }

        const text =
            typeof stored.textContent === 'string' && stored.textContent.length > 0
                ? stored.textContent
                : isTextProjectFile(file) || file.type === 'image/svg+xml'
                  ? decodeBase64Text(stored.base64)
                  : '';

        if (text) {
            return formatSlice(file, text, args as Record<string, unknown> | undefined);
        }

        // Workbooks added before text extraction existed (or whose upload-time
        // extraction failed) only carry their zip bytes; read them here so the
        // model is not blocked on a file the user can already see.
        if (/\.xlsx$/i.test(file.name)) {
            const bytes = decodeBase64Bytes(stored.base64);
            if (bytes) {
                try {
                    const extracted = await extractWorkbookText(bytes);
                    if (extracted.text) return formatSlice(file, extracted.text, args as Record<string, unknown> | undefined);
                } catch {
                    // Fall through to the unreadable-format notice.
                }
            }
        }

        const mime = file.type || typeFromName(file.name);
        if (mime.startsWith('image/')) {
            return {
                output: `Project image "${file.name}" is attached for viewing in this turn. Examine it and use what it shows to answer the user.`,
                uiSummary: `Viewed ${file.name}`,
                modelFiles: [{ base64: stored.base64, type: mime, name: file.name }],
            };
        }

        if (VIEWABLE_BINARY_TYPES.test(mime)) {
            return {
                output: `Project file "${file.name}" (${mime}) is attached for viewing in this turn. Read it and use it to answer the user.`,
                uiSummary: `Viewed ${file.name}`,
                modelFiles: [{ base64: stored.base64, type: mime, name: file.name }],
            };
        }

        return {
            output: `Project file "${file.name}" has a format this tool cannot read (${file.type || 'unknown type'}). Tell the user the file is attached to the project but cannot be opened directly, and answer with what you know.`,
            uiSummary: `Cannot read ${file.name}`,
            madeProgress: false,
            failed: true,
        };
    },
};
