import { create } from 'zustand';
import { createJSONStorage, persist, type StateStorage } from 'zustand/middleware';
import type { Project } from '../types';
import { isQuotaError } from '../utils/quotaErrors';

const quotaSafeProjectStorage: StateStorage = {
  getItem: (name) => {
    if (typeof localStorage === 'undefined') return null;
    try {
      return localStorage.getItem(name);
    } catch {
      return null;
    }
  },
  setItem: (name, value) => {
    if (typeof localStorage === 'undefined') return;
    try {
      localStorage.setItem(name, value);
    } catch (err) {
      if (isQuotaError(err)) {
        console.warn('[useProjectStore] Quota exceeded while saving projects:', err);
      } else {
        console.warn('[useProjectStore] Failed to persist projects:', err);
      }
    }
  },
  removeItem: (name) => {
    if (typeof localStorage === 'undefined') return;
    try {
      localStorage.removeItem(name);
    } catch {}
  },
};

function sanitizePersistedProjects(raw: unknown): Project[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (p): p is Project =>
      Boolean(p) &&
      typeof p === 'object' &&
      typeof (p as Project).id === 'string' &&
      typeof (p as Project).name === 'string' &&
      Array.isArray((p as Project).files)
  );
}

import type { ProjectFile } from '../types';

interface CreateProjectInput {
  userId: string;
  name: string;
  objective: string;
  instructions?: string;
}

interface ProjectStore {
  projects: Project[];
  createProject: (input: CreateProjectInput) => Project;
  updateProject: (
    id: string,
    patch: Partial<Pick<Project, 'name' | 'objective' | 'instructions'>>
  ) => void;
  addProjectFile: (projectId: string, file: ProjectFile) => void;
  removeProjectFile: (projectId: string, fileId: string) => void;
  deleteProject: (id: string) => void;
  clearProjectsForUser: (userId: string) => void;
}

function mapProject(
  projects: Project[],
  id: string,
  updater: (project: Project) => Partial<Project>
): Project[] {
  const now = Date.now();
  return projects.map((project) =>
    project.id === id ? { ...project, ...updater(project), updatedAt: now } : project
  );
}

export const useProjectStore = create<ProjectStore>()(
  persist(
    (set) => ({
      projects: [],

      createProject: ({ userId, name, objective, instructions = '' }) => {
        const now = Date.now();
        const project: Project = {
          id: crypto.randomUUID(),
          userId,
          name: name.trim(),
          objective: objective.trim(),
          instructions: instructions.trim(),
          files: [],
          createdAt: now,
          updatedAt: now,
        };
        set((state) => ({ projects: [project, ...state.projects] }));
        return project;
      },

      updateProject: (id, patch) =>
        set((state) => ({
          projects: mapProject(state.projects, id, (project) => ({
            name: patch.name !== undefined ? patch.name.trim() : project.name,
            objective: patch.objective !== undefined ? patch.objective.trim() : project.objective,
            instructions:
              patch.instructions !== undefined ? patch.instructions.trim() : project.instructions,
          })),
        })),

      addProjectFile: (projectId, file) =>
        set((state) => ({
          projects: mapProject(state.projects, projectId, (project) => ({
            files: [...project.files, file],
          })),
        })),

      removeProjectFile: (projectId, fileId) =>
        set((state) => ({
          projects: mapProject(state.projects, projectId, (project) => ({
            files: project.files.filter((file) => file.id !== fileId),
          })),
        })),

      deleteProject: (id) =>
        set((state) => ({ projects: state.projects.filter((project) => project.id !== id) })),

      clearProjectsForUser: (userId) =>
        set((state) => ({ projects: state.projects.filter((p) => p.userId !== userId) })),
    }),
    {
      name: 'aetheio-projects',
      storage: createJSONStorage(() => quotaSafeProjectStorage),
      partialize: (state) => ({ projects: state.projects }),
      version: 1,
      migrate: (persisted: any, _version: number) => ({
        projects: sanitizePersistedProjects(persisted?.projects),
      }),
    }
  )
);

export function getProjectById(projectId?: string | null): Project | undefined {
  if (!projectId) return undefined;
  return useProjectStore.getState().projects.find((project) => project.id === projectId);
}
