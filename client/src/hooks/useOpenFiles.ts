import { useState, useCallback, useRef, useEffect } from 'react';
import { fetchFileContent, putFileContent, fetchExternalFileContent, putExternalFileContent } from '../api/files';
import type { FileNode, OpenFile } from '../types';
import { SETTINGS_TAB_PATH } from '../settings/constants';

const EXT_TO_LANGUAGE: Record<string, string> = {
  ts: 'typescript', tsx: 'typescript',
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  json: 'json', jsonc: 'json',
  css: 'css', scss: 'scss', sass: 'sass', less: 'less',
  html: 'html', htm: 'html',
  md: 'markdown', mdx: 'markdown',
  py: 'python',
  rs: 'rust',
  go: 'go',
  java: 'java',
  c: 'c', h: 'c',
  cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp',
  sh: 'shell', bash: 'shell', zsh: 'shell',
  yaml: 'yaml', yml: 'yaml',
  toml: 'toml',
  xml: 'xml',
  sql: 'sql',
  graphql: 'graphql', gql: 'graphql',
  dockerfile: 'dockerfile',
};

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg']);
const PDF_EXTENSIONS = new Set(['pdf']);

function detectLanguage(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower === 'dockerfile') return 'dockerfile';
  const ext = filename.split('.').pop()?.toLowerCase() ?? '';
  return EXT_TO_LANGUAGE[ext] ?? 'plaintext';
}

function isImageFile(filename: string): boolean {
  const ext = filename.split('.').pop()?.toLowerCase() ?? '';
  return IMAGE_EXTENSIONS.has(ext);
}

function isPdfFile(filename: string): boolean {
  const ext = filename.split('.').pop()?.toLowerCase() ?? '';
  return PDF_EXTENSIONS.has(ext);
}

/** Insert a file beside its closest path match, preserving path order within that group. */
function insertFileByStructure(files: OpenFile[], file: OpenFile): OpenFile[] {
  const next = [...files];
  let insertAt = -1;
  let bestScore = -1;
  const fileParts = file.path.split(/[/\\]/);

  for (let i = 0; i < next.length; i++) {
    const parts = next[i].path.split(/[/\\]/);
    let score = 0;
    while (score < fileParts.length && score < parts.length && fileParts[score] === parts[score]) score++;
    if (score > bestScore) {
      bestScore = score;
      insertAt = i + (file.path.localeCompare(next[i].path, undefined, { sensitivity: 'base', numeric: true }) > 0 ? 1 : 0);
    }
  }

  if (insertAt < 0) next.push(file);
  else next.splice(insertAt, 0, file);
  return next;
}

export function useOpenFiles() {
  const [openFiles, setOpenFiles] = useState<OpenFile[]>([]);
  const [activeFilePath, setActiveFilePath] = useState<string | null>(null);
  // Track in-flight opens to prevent duplicate fetches
  const openingPaths = useRef<Set<string>>(new Set());
  const pendingSaves = useRef(new Map<string, Promise<void>>());
  // Monotonic per-file version counter; bumped on every edit, save, open, close, or refresh
  // so an in-flight refresh that started earlier can never overwrite newer edits/saves.
  const fileVersions = useRef(new Map<string, number>());
  const bumpFileVersion = useCallback((filePath: string): number => {
    const next = (fileVersions.current.get(filePath) ?? 0) + 1;
    fileVersions.current.set(filePath, next);
    return next;
  }, []);
  // Holds local File objects when a project was opened via the directory picker.
  // Using a ref avoids recreating openFile/saveFile callbacks when the map changes.
  const localFileMapRef = useRef<Map<string, File> | null>(null);
  // Mirror of openFiles for stable callbacks that don't need it as a dependency
  const openFilesRef = useRef<OpenFile[]>([]);
  openFilesRef.current = openFiles;

  /** Called from WorkbenchLayout when the user opens a local project via the menu bar. */
  const setLocalFileMap = useCallback((map: Map<string, File> | null) => {
    localFileMapRef.current = map;
  }, []);

  const openDirectory = useCallback((node: FileNode) => {
    if (node.type !== 'directory') return;
    // If already open just activate it
    if (openFilesRef.current.some(f => f.path === node.path)) {
      setActiveFilePath(node.path);
      return;
    }
    const entry: OpenFile = {
      path: node.path,
      name: node.name,
      content: '',
      savedContent: '',
      isDirty: false,
      language: 'plaintext',
      isDirectory: true,
    };
    setOpenFiles(prev => [...prev, entry]);
    setActiveFilePath(node.path);
  }, []);

  const openFile = useCallback(async (node: FileNode) => {
    if (node.type === 'directory') return;

    // If already open, just activate it
    setOpenFiles(prev => {
      if (prev.some(f => f.path === node.path)) {
        setActiveFilePath(node.path);
        return prev;
      }
      return prev;
    });

    // Check current state synchronously via ref pattern
    if (openingPaths.current.has(node.path)) return;
    openingPaths.current.add(node.path);

    try {
      // Image files are rendered directly via URL — no text content needed
      if (isImageFile(node.name)) {
        const newFile: OpenFile = {
          path: node.path,
          name: node.name,
          content: '',
          savedContent: '',
          isDirty: false,
          language: 'plaintext',
          isImage: true,
        };
        setOpenFiles(prev => {
          if (prev.some(f => f.path === node.path)) return prev;
          return insertFileByStructure(prev, newFile);
        });
        setActiveFilePath(node.path);
        return;
      }

      // PDF files are rendered directly via URL — no text content needed
      if (isPdfFile(node.name)) {
        const newFile: OpenFile = {
          path: node.path,
          name: node.name,
          content: '',
          savedContent: '',
          isDirty: false,
          language: 'plaintext',
          isPdf: true,
        };
        setOpenFiles(prev => {
          if (prev.some(f => f.path === node.path)) return prev;
          return insertFileByStructure(prev, newFile);
        });
        setActiveFilePath(node.path);
        return;
      }

      let content: string;
      const localFile = localFileMapRef.current?.get(node.path);
      if (localFile) {
        // Local project opened via browser directory picker — read from File object
        content = await localFile.text();
      } else {
        // Server-backed workspace — read from Express API
        content = await fetchFileContent(node.path);
      }

      const newFile: OpenFile = {
        path: node.path,
        name: node.name,
        content,
        savedContent: content,
        isDirty: false,
        language: detectLanguage(node.name),
      };
      setOpenFiles(prev => {
        if (prev.some(f => f.path === node.path)) return prev;
        return insertFileByStructure(prev, newFile);
      });
      setActiveFilePath(node.path);
    } catch (err) {
      console.error('Failed to open file:', err);
    } finally {
      openingPaths.current.delete(node.path);
    }
  }, []); // stable — localFileMapRef is accessed via ref, not closure

  /** Open any absolute path that lives outside the current workspace. */
  const openExternalFile = useCallback(async (absolutePath: string) => {
    if (openFilesRef.current.some(f => f.path === absolutePath)) {
      setActiveFilePath(absolutePath);
      return;
    }
    if (openingPaths.current.has(absolutePath)) return;
    openingPaths.current.add(absolutePath);
    try {
      const content = await fetchExternalFileContent(absolutePath);
      const name = absolutePath.split(/[/\\]/).pop() ?? absolutePath;
      const newFile: OpenFile = {
        path: absolutePath,
        name,
        content,
        savedContent: content,
        isDirty: false,
        language: detectLanguage(name),
        isExternal: true,
      };
      setOpenFiles(prev => {
        if (prev.some(f => f.path === absolutePath)) return prev;
        return insertFileByStructure(prev, newFile);
      });
      setActiveFilePath(absolutePath);
    } catch (err) {
      console.error('Failed to open external file:', err);
    } finally {
      openingPaths.current.delete(absolutePath);
    }
  }, []);

  const updateContent = useCallback((filePath: string, newContent: string) => {
    bumpFileVersion(filePath);
    setOpenFiles(prev =>
      prev.map(f =>
        f.path === filePath
          ? { ...f, content: newContent, isDirty: newContent !== f.savedContent }
          : f
      )
    );
  }, [bumpFileVersion]);

  const saveFile = useCallback(async (filePath: string | null) => {
    if (!filePath) return;
    const file = openFilesRef.current.find(f => f.path === filePath);
    const previousSave = pendingSaves.current.get(filePath);
    if (!file || (!file.isDirty && !previousSave)) return;

    bumpFileVersion(filePath);
    const { content } = file;
    const markSaved = () => {
      bumpFileVersion(filePath);
      setOpenFiles(current => current.map(f =>
        f.path === filePath ? { ...f, savedContent: content, isDirty: f.content !== content } : f
      ));
    };

    if (localFileMapRef.current?.has(filePath)) {
      // The browser directory picker provides read-only File objects.
      markSaved();
      return;
    }

    const write = file.isExternal ? putExternalFileContent : putFileContent;
    const pending = (previousSave ?? Promise.resolve())
      .then(() => write(filePath, content))
      .then(markSaved)
      .catch(err => console.error('Save failed:', err));

    pendingSaves.current.set(filePath, pending);
    await pending;
    if (pendingSaves.current.get(filePath) === pending) {
      pendingSaves.current.delete(filePath);
    }
  }, [bumpFileVersion]);

  const openUrl = useCallback((url: string) => {
    const path = `__url__:${url}`;
    if (openFilesRef.current.some(f => f.path === path)) {
      setActiveFilePath(path);
      return;
    }
    let name = url;
    try { name = new URL(url).hostname || url; } catch { /* use raw url */ }
    const entry: OpenFile = {
      path,
      name,
      content: '',
      savedContent: '',
      isDirty: false,
      language: 'plaintext',
      isUrl: true,
      url,
    };
    setOpenFiles(prev => [...prev, entry]);
    setActiveFilePath(path);
  }, []);

  useEffect(() => {
    const path = 'iodine://plan';
    function update(event: Event) {
      const { body, revision, focus, previous } = (event as CustomEvent).detail;
      const plan = { body, revision };
      setOpenFiles(files => {
        const existing = files.find(f => f.path === path);
        if (previous && existing?.plan?.revision !== previous) return files;
        if (existing) return files.map(f => f === existing ? { ...f, plan } : f);
        if (!focus) return files;
        return [...files, { path, name: 'Plan', content: '', savedContent: '', isDirty: false, language: 'plaintext', plan }];
      });
      if (focus) setActiveFilePath(path);
    }
    window.addEventListener('iodine:plan', update);
    return () => window.removeEventListener('iodine:plan', update);
  }, []);

  /** Open (or focus) the built-in Settings tab. */
  const openSettings = useCallback(() => {
    if (!openFilesRef.current.some(f => f.path === SETTINGS_TAB_PATH)) {
      const entry: OpenFile = {
        path: SETTINGS_TAB_PATH,
        name: 'Settings',
        content: '',
        savedContent: '',
        isDirty: false,
        language: 'plaintext',
        isSettings: true,
      };
      setOpenFiles(prev => [...prev, entry]);
    }
    setActiveFilePath(SETTINGS_TAB_PATH);
  }, []);

  /** Re-fetches a file from disk if it's open and not dirty (called by file watcher). */
  const refreshFile = useCallback((absPath: string) => {
    if (pendingSaves.current.has(absPath)) return;
    const file = openFilesRef.current.find(f => f.path === absPath);
    if (!file || file.isDirty || file.isImage || file.isPdf || file.isUrl || file.isExternal || localFileMapRef.current?.has(absPath)) return;
    const requestVersion = bumpFileVersion(absPath);
    fetchFileContent(absPath)
      .then(content => {
        // Discard stale responses if the file was edited, saved, closed, or refreshed again while in flight.
        if (pendingSaves.current.has(absPath)) return;
        if (fileVersions.current.get(absPath) !== requestVersion) return;
        setOpenFiles(prev =>
          prev.map(f =>
            f.path === absPath && !f.isDirty
              ? { ...f, content, savedContent: content }
              : f
          )
        );
      })
      .catch(() => { /* file deleted or unreadable — leave editor as-is */ });
  }, [bumpFileVersion]); // stable: reads state via ref, writes via functional setState

  const closeFile = useCallback((filePath: string) => {
    bumpFileVersion(filePath);
    setOpenFiles(prev => {
      const idx = prev.findIndex(f => f.path === filePath);
      const next = prev.filter(f => f.path !== filePath);

      setActiveFilePath(current => {
        if (current !== filePath) return current;
        if (next.length === 0) return null;
        return next[Math.max(0, idx - 1)]?.path ?? next[0].path;
      });

      return next;
    });
  }, [bumpFileVersion]);

  const closeAllFiles = useCallback(() => {
    for (const f of openFilesRef.current) bumpFileVersion(f.path);
    setOpenFiles([]);
    setActiveFilePath(null);
  }, [bumpFileVersion]);

  /** Close all files that are NOT dirty (unedited). Keep files that have unsaved changes. */
  const closeUneditedFiles = useCallback(() => {
    setOpenFiles(prev => {
      // Keep only files that ARE dirty (have unsaved changes)
      // Close all files that are NOT dirty (!isDirty)
      const next = prev.filter(f => f.isDirty);

      // Update active file if the currently active file was closed
      setActiveFilePath(current => {
        // If active file is still open, keep it
        if (current && next.find(f => f.path === current)) return current;
        // If no files remain, clear active
        if (next.length === 0) return null;
        // Otherwise activate the first remaining file
        return next[0].path;
      });

      return next;
    });
  }, []);

  /** Replace the open files array with a pre-sorted copy (used by sort-by-structure). */
  const setSortedFiles = useCallback((sorted: OpenFile[]) => {
    setOpenFiles(sorted);
  }, []);

  /** Move the tab at `fromIndex` so it sits at `toIndex` (drag-to-reorder). */
  const reorderFiles = useCallback((fromIndex: number, toIndex: number) => {
    setOpenFiles(prev => {
      if (
        fromIndex === toIndex ||
        fromIndex < 0 || fromIndex >= prev.length ||
        toIndex < 0 || toIndex >= prev.length
      ) {
        return prev;
      }
      const next = [...prev];
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved);
      return next;
    });
  }, []);

  const activeFile = openFiles.find(f => f.path === activeFilePath) ?? null;

  return {
    openFiles,
    activeFile,
    activeFilePath,
    setActiveFilePath,
    openFile,
    openDirectory,
    openUrl,
    openSettings,
    openExternalFile,
    updateContent,
    saveFile,
    closeFile,
    closeAllFiles,
    closeUneditedFiles,
    reorderFiles,
    refreshFile,
    setLocalFileMap,
    setSortedFiles,
  };
}

/**
 * Sort open files to match the file-explorer tree order:
 * segment-by-segment alphabetical comparison so files in the same directory
 * are grouped together, matching the visual order in the sidebar.
 */
export function sortOpenFilesByStructure(files: OpenFile[]): OpenFile[] {
  return [...files].sort((a, b) => {
    const ap = a.path.split('/');
    const bp = b.path.split('/');
    const len = Math.min(ap.length, bp.length);
    for (let i = 0; i < len; i++) {
      const cmp = ap[i].localeCompare(bp[i], undefined, { sensitivity: 'base', numeric: true });
      if (cmp !== 0) return cmp;
    }
    return ap.length - bp.length;
  });
}
