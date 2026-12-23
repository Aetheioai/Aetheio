/**
 * carriedContext.ts — the index of what the loaded-context block actually holds.
 *
 * Tool results live only in the turn that produced them: history replay sends
 * message text, not tool output. When carried context is supplied for a turn,
 * this module indexes it so read tools can answer redundant calls with a short
 * pointer instead of fetching the same bytes again. Keys are lower-cased so
 * path/name matching is case-insensitive.
 */
import type { AgentTurnState } from './toolRegistry';

const CARRIED_SKILLS_KEY = 'carried.skillIds';
export const CARRIED_FILES_KEY = 'carried.workspaceFiles';
const CARRIED_PROJECT_FILES_KEY = 'carried.projectFiles';

/** The lines of a workspace file that the injected copy actually contains. */
interface CarriedFileRange {
    /** First line present in the carried copy. */
    start: number;
    /** Last line present; the copy may stop mid-line when it was truncated. */
    end: number;
    /** Total lines in the file when the block was built. */
    total: number;
    /** True only when the entire file is present. */
    complete: boolean;
}

interface CarriedWorkspaceFile extends CarriedFileRange {
    path: string;
}

/**
 * Items carried in the prompt this turn. Only complete or bounded entries
 * actually present are listed — truncated/dropped entries stay re-readable.
 */
export interface CarriedContextManifest {
    /** Catalog ids of skills whose full body is in the block. */
    skills: string[];
    workspaceFiles: CarriedWorkspaceFile[];
    /** Project file names/aliases whose full text is in the block. */
    projectFiles: string[];
}

function stringSet(value: unknown): Set<string> {
    return value instanceof Set ? (value as Set<string>) : new Set<string>();
}

export function carriedSkillIds(turn?: AgentTurnState): Set<string> {
    return turn ? stringSet(turn.get(CARRIED_SKILLS_KEY)) : new Set<string>();
}

export function carriedProjectFileNames(turn?: AgentTurnState): Set<string> {
    return turn ? stringSet(turn.get(CARRIED_PROJECT_FILES_KEY)) : new Set<string>();
}

export function seedCarriedContext(
    turn: AgentTurnState | undefined,
    manifest: CarriedContextManifest | undefined
): void {
    if (!turn || !manifest) return;

    if (manifest.skills.length > 0) {
        turn.set(CARRIED_SKILLS_KEY, new Set(manifest.skills.map((id) => id.toLowerCase())));
    }
    if (manifest.projectFiles.length > 0) {
        turn.set(
            CARRIED_PROJECT_FILES_KEY,
            new Set(manifest.projectFiles.map((name) => name.toLowerCase()))
        );
    }
    if (manifest.workspaceFiles.length > 0) {
        const files = new Map<string, CarriedFileRange>();
        for (const file of manifest.workspaceFiles) {
            files.set(file.path.toLowerCase(), {
                start: file.start,
                end: file.end,
                total: file.total,
                complete: file.complete,
            });
        }
        turn.set(CARRIED_FILES_KEY, files);
    }
}
