import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import type {
  WorkspaceFsEntry,
  WorkspaceFsReadResult,
  WorkspaceFsSearchMatch,
  WorkspaceFsSource,
} from "@mare-gui/contracts";
import {
  AlertCircle,
  ArrowLeft,
  Check,
  ChevronRight,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  File as FileIcon,
  FileCode2,
  FileImage,
  FileText,
  Folder,
  FolderOpen,
  MessageSquarePlus,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { cn, IconButton, Tooltip } from "../primitives/index.js";
import {
  getCachedHljs,
  inferLanguageFromPath,
  loadHljs,
  type HljsApi,
} from "../conversation/highlight.js";
import { MarkdownView } from "../conversation/MarkdownView.js";
import {
  buildFallbackFileCandidates,
  buildSiblingRepoCandidates,
  classifyFileReadError,
  findFileBySuffixBfs,
  getDefaultMarkdownViewMode,
  getSafeParentForSiblingLookup,
  highlightFileLines,
  isFileNotFoundError,
  isMarkdownFilePath,
  MAX_FILE_HIGHLIGHT_CHARS,
  parseFileFilterQuery,
  parseMarkdownFrontmatter,
  resolveMarkdownRelativeLink,
  type ClassifiedFileReadError,
  type MarkdownFileViewMode,
  type MarkdownFrontmatterEntry,
} from "./markdownFilePreview.js";

export interface RequestedFileSpec {
  path: string;
  line?: number;
  nonce: number;
}

export interface FilesPreviewViewProps {
  workspaceRoot: string | null;
  fs?: WorkspaceFsSource;
  /** True when the Files tab is currently visible (used to auto-focus filter input). */
  active?: boolean;
  /** Optional file path to open directly (legacy prop). */
  initialFilePath?: string | null;
  /** File jump request with optional target line & nonce for re-triggering. */
  requestedFile?: RequestedFileSpec | null;
  onOpenInEditor?: (filePath: string, line?: number) => void;
  onOpenExternal?: (url: string) => void;
}

const DEFAULT_HIDDEN_NAMES = new Set([
  ".git",
  "node_modules",
  "dist",
  "dist-types",
  "dist-server",
  "target",
  ".DS_Store",
]);

const MAX_READ_BYTES = 512 * 1024;

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  bmp: "image/bmp",
  avif: "image/avif",
};

function getExtension(filePath: string): string {
  const base = filePath.split("/").pop()?.toLowerCase() ?? "";
  if (base === "dockerfile") return "dockerfile";
  if (base === "makefile") return "makefile";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1) : "";
}

function getRelativePath(root: string, target: string): string {
  const normRoot = root.replace(/\/+$/, "");
  if (target === normRoot) return "";
  if (target.startsWith(`${normRoot}/`)) {
    return target.slice(normRoot.length + 1);
  }
  return target;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function isHiddenEntry(entry: WorkspaceFsEntry): boolean {
  return DEFAULT_HIDDEN_NAMES.has(entry.name) || entry.name.startsWith(".");
}

function sortEntries(entries: WorkspaceFsEntry[]): WorkspaceFsEntry[] {
  return [...entries].sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
}

function encodeUtf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return window.btoa(binary);
}

function FileKindIcon({ name }: { name: string }) {
  const ext = getExtension(name);
  if (IMAGE_MIME_BY_EXT[ext]) {
    return <FileImage className="h-3.5 w-3.5 shrink-0 text-muted" />;
  }
  if (isMarkdownFilePath(name) || ext === "txt" || ext === "log") {
    return <FileText className="h-3.5 w-3.5 shrink-0 text-muted" />;
  }
  if (inferLanguageFromPath(name)) {
    return <FileCode2 className="h-3.5 w-3.5 shrink-0 text-muted" />;
  }
  return <FileIcon className="h-3.5 w-3.5 shrink-0 text-muted" />;
}

function FrontmatterStrip({
  entries,
}: {
  entries: MarkdownFrontmatterEntry[];
}) {
  const [expanded, setExpanded] = useState(() => entries.length <= 6);

  useEffect(() => {
    setExpanded(entries.length <= 6);
  }, [entries]);

  return (
    <div
      data-testid="markdown-frontmatter"
      className="mb-5 overflow-hidden rounded-[var(--cds-radius)] bg-surface-2/60"
      style={{ border: "0.5px solid var(--cds-border)" }}
    >
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
        className="cds-focus-ring flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-1.5 text-left text-[11px] text-muted transition-colors hover:bg-fill-ghost-hover/60 hover:text-secondary"
      >
        <span className="inline-flex items-center gap-1.5 font-mono uppercase tracking-[0.04em]">
          <ChevronRight
            className={cn(
              "h-3 w-3 shrink-0 transition-transform duration-150",
              expanded && "rotate-90",
            )}
          />
          <span>Frontmatter</span>
        </span>
        <span className="font-mono text-[10.5px] tabular-nums">
          {entries.length} {entries.length === 1 ? "field" : "fields"}
        </span>
      </button>
      {expanded && (
        <dl
          className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 px-3 py-2 text-[11.5px]"
          style={{ borderTop: "0.5px solid var(--cds-border)" }}
        >
          {entries.map((entry, idx) => (
            <div key={`${entry.key}-${idx}`} className="contents">
              <dt className="font-mono text-[11px] text-muted">{entry.key}</dt>
              <dd className="m-0 min-w-0 break-words text-secondary">
                {entry.value}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

function highlightSearchSnippet(text: string, term: string) {
  const needle = term.trim();
  if (!needle) return text;
  const lowerText = text.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  const parts: Array<{ text: string; hit: boolean }> = [];
  let pos = 0;
  while (pos < text.length) {
    const idx = lowerText.indexOf(lowerNeedle, pos);
    if (idx === -1) {
      parts.push({ text: text.slice(pos), hit: false });
      break;
    }
    if (idx > pos) {
      parts.push({ text: text.slice(pos, idx), hit: false });
    }
    parts.push({ text: text.slice(idx, idx + needle.length), hit: true });
    pos = idx + needle.length;
  }
  return parts.map((part, i) =>
    part.hit ? (
      <mark
        key={i}
        className="rounded-[2px] bg-[color-mix(in_srgb,var(--cds-clay,#d97757)_26%,transparent)] px-0.5 text-primary"
      >
        {part.text}
      </mark>
    ) : (
      <span key={i}>{part.text}</span>
    ),
  );
}

const SKELETON_WIDTHS = ["68%", "82%", "54%", "76%", "62%"];

export function FilesPreviewView({
  workspaceRoot,
  fs,
  active = true,
  initialFilePath,
  requestedFile,
  onOpenInEditor,
  onOpenExternal,
}: FilesPreviewViewProps) {
  const [showHidden, setShowHidden] = useState(false);
  const [filterText, setFilterText] = useState("");
  const [searchMatches, setSearchMatches] = useState<WorkspaceFsSearchMatch[]>(
    [],
  );
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [dirEntries, setDirEntries] = useState<
    Record<string, WorkspaceFsEntry[]>
  >({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [treeError, setTreeError] = useState<string | null>(null);

  const [selectedFile, setSelectedFile] = useState<WorkspaceFsEntry | null>(
    null,
  );
  const [targetLine, setTargetLine] = useState<number | null>(null);
  const [markdownMode, setMarkdownMode] =
    useState<MarkdownFileViewMode>("preview");
  const [fileData, setFileData] = useState<WorkspaceFsReadResult | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<ClassifiedFileReadError | null>(
    null,
  );
  const [fallbackResolvedPath, setFallbackResolvedPath] = useState<string | null>(
    null,
  );
  const [hljsApi, setHljsApi] = useState<HljsApi | null>(() => getCachedHljs());
  const [copiedPath, setCopiedPath] = useState(false);

  const copyTimerRef = useRef<number | null>(null);
  const readVersionRef = useRef(0);
  const dirVersionRef = useRef(0);
  const searchVersionRef = useRef(0);
  const filterInputRef = useRef<HTMLInputElement | null>(null);
  const targetLineRef = useRef<HTMLDivElement | null>(null);
  const dirEntriesRef = useRef(dirEntries);
  dirEntriesRef.current = dirEntries;

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const loadDir = useCallback(
    async (dirPath: string) => {
      if (!fs) return;
      const dirVersion = dirVersionRef.current;
      setLoadingDirs((prev) => ({ ...prev, [dirPath]: true }));
      setTreeError(null);
      try {
        const entries = await fs.listDir(dirPath);
        if (dirVersionRef.current !== dirVersion) return;
        setDirEntries((prev) => ({ ...prev, [dirPath]: sortEntries(entries) }));
      } catch (err) {
        if (dirVersionRef.current !== dirVersion) return;
        setTreeError(
          err instanceof Error ? err.message : "Failed to list directory",
        );
      } finally {
        if (dirVersionRef.current === dirVersion) {
          setLoadingDirs((prev) => ({ ...prev, [dirPath]: false }));
        }
      }
    },
    [fs],
  );

  // Reset and load root directory when workspaceRoot changes (invalidate stale reads & dir listings)
  useEffect(() => {
    readVersionRef.current += 1;
    dirVersionRef.current += 1;
    searchVersionRef.current += 1;
    setDirEntries({});
    setExpandedDirs({});
    setSelectedFile(null);
    setTargetLine(null);
    setMarkdownMode("preview");
    setFallbackResolvedPath(null);
    setFileData(null);
    setFileLoading(false);
    setFileError(null);
    setTreeError(null);
    setSearchMatches([]);
    setSearchLoading(false);
    setSearchError(null);
    if (workspaceRoot && fs) {
      void loadDir(workspaceRoot);
    }
  }, [workspaceRoot, fs, loadDir]);

  // C-4: Auto-focus filter input whenever FilesPreviewView opens/activates in tree mode
  useEffect(() => {
    if (!active || selectedFile || !workspaceRoot || !fs) return;
    const raf = window.requestAnimationFrame(() => {
      filterInputRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [active, selectedFile, workspaceRoot, fs]);

  const parsedFilter = useMemo(
    () => parseFileFilterQuery(filterText),
    [filterText],
  );

  // C-4: Debounced `? <query>` in-file content search via `fs.searchFiles`
  useEffect(() => {
    const version = ++searchVersionRef.current;
    if (
      parsedFilter.mode !== "content" ||
      !workspaceRoot ||
      !fs?.searchFiles ||
      parsedFilter.term.length === 0
    ) {
      setSearchMatches([]);
      setSearchLoading(false);
      setSearchError(null);
      return;
    }

    setSearchLoading(true);
    setSearchError(null);
    const timer = window.setTimeout(() => {
      void fs
        .searchFiles!(workspaceRoot, parsedFilter.term, { limit: 100 })
        .then((matches) => {
          if (searchVersionRef.current !== version) return;
          setSearchMatches(matches);
          setSearchLoading(false);
        })
        .catch((err) => {
          if (searchVersionRef.current !== version) return;
          setSearchError(
            err instanceof Error ? err.message : "Failed to search files",
          );
          setSearchMatches([]);
          setSearchLoading(false);
        });
    }, 200);

    return () => {
      window.clearTimeout(timer);
    };
  }, [fs, parsedFilter.mode, parsedFilter.term, workspaceRoot]);

  const handleRefresh = useCallback(() => {
    if (!workspaceRoot || !fs) return;
    setDirEntries({});
    const openPaths = Object.keys(expandedDirs).filter((p) => expandedDirs[p]);
    void loadDir(workspaceRoot);
    for (const dir of openPaths) {
      void loadDir(dir);
    }
  }, [workspaceRoot, fs, expandedDirs, loadDir]);

  const handleToggleDir = useCallback(
    (entry: WorkspaceFsEntry) => {
      const nextOpen = !expandedDirs[entry.path];
      setExpandedDirs((prev) => ({ ...prev, [entry.path]: nextOpen }));
      if (nextOpen && !dirEntries[entry.path]) {
        void loadDir(entry.path);
      }
    },
    [expandedDirs, dirEntries, loadDir],
  );

  const handleSelectFile = useCallback(
    async (
      entry: WorkspaceFsEntry,
      requestedLine?: number | null,
      options?: { allowFallback?: boolean },
    ) => {
      if (!fs) return;
      const allowFallback = options?.allowFallback === true;
      const version = ++readVersionRef.current;
      setSelectedFile(entry);
      setFallbackResolvedPath(null);
      setFileData(null);
      setFileError(null);
      setFileLoading(true);
      try {
        let resolvedEntry = entry;
        let result: WorkspaceFsReadResult;
        try {
          result = await fs.readFile(entry.path, {
            maxBytes: MAX_READ_BYTES,
          });
        } catch (primaryErr) {
          if (readVersionRef.current !== version) return;
          if (!allowFallback || !isFileNotFoundError(primaryErr) || !workspaceRoot) {
            throw primaryErr;
          }

          // 1. Try ancestor candidates first + any already-loaded root subdirs
          const cachedRootEntries = dirEntriesRef.current[workspaceRoot];
          const cachedSubdirs = cachedRootEntries
            ?.filter((e) => e.isDirectory && !isHiddenEntry(e))
            .map((e) => e.name);
          const initialCandidates = buildFallbackFileCandidates(
            entry.path,
            workspaceRoot,
            cachedSubdirs,
            "relative",
          );

          let matched: { path: string; data: WorkspaceFsReadResult } | null =
            null;
          const tried = new Set<string>([entry.path]);

          const tryCandidates = async (paths: string[]) => {
            for (const candidatePath of paths) {
              if (readVersionRef.current !== version) return;
              if (tried.has(candidatePath)) continue;
              tried.add(candidatePath);
              try {
                const candidateData = await fs.readFile(candidatePath, {
                  maxBytes: MAX_READ_BYTES,
                });
                if (readVersionRef.current !== version) return;
                matched = { path: candidatePath, data: candidateData };
                return;
              } catch {
                // Keep probing remaining candidates
              }
            }
          };

          await tryCandidates(initialCandidates);
          if (readVersionRef.current !== version) return;

          // 2. If root directory wasn't listed yet (e.g. direct jump from chat),
          // fetch root subdirs once so umbrella workspaces resolve 1-level child repos
          if (!matched && !cachedRootEntries) {
            try {
              const listed = await fs.listDir(workspaceRoot);
              if (readVersionRef.current !== version) return;
              const subdirs = sortEntries(listed)
                .filter((e) => e.isDirectory && !isHiddenEntry(e))
                .map((e) => e.name);
              const subdirCandidates = buildFallbackFileCandidates(
                entry.path,
                workspaceRoot,
                subdirs,
                "relative",
              );
              await tryCandidates(subdirCandidates);
              if (readVersionRef.current !== version) return;
            } catch {
              // Ignore directory listing failure and continue fallback chain
            }
          }

          // 3. Fix A: Deep workspace BFS fallback for bare basenames or partial suffix paths
          // (e.g. `liveController.ts` -> `packages/web/src/store/liveController.ts`)
          const normRoot = workspaceRoot.replace(/\\/g, "/").replace(/\/+$/, "");
          const normEntryPath = entry.path.replace(/\\/g, "/").replace(/\/+$/, "");
          if (!matched && normEntryPath.startsWith(`${normRoot}/`)) {
            const relSuffix = normEntryPath.slice(normRoot.length + 1);
            if (relSuffix) {
              const bfsPath = await findFileBySuffixBfs(
                workspaceRoot,
                relSuffix,
                (dir) => fs.listDir(dir),
                {
                  isCancelled: () => readVersionRef.current !== version,
                },
              );
              if (readVersionRef.current !== version) return;
              if (bfsPath) {
                await tryCandidates([bfsPath]);
                if (readVersionRef.current !== version) return;
              }
            }
          }

          // 4. Fix B: Sibling-repo fallback under safe parent container (e.g. `../mare/crates/...`)
          if (!matched) {
            const safeParent = getSafeParentForSiblingLookup(workspaceRoot);
            if (safeParent) {
              try {
                const parentEntries = await fs.listDir(safeParent);
                if (readVersionRef.current !== version) return;
                const siblingDirs = sortEntries(parentEntries)
                  .filter((e) => e.isDirectory && !isHiddenEntry(e))
                  .map((e) => e.name);
                const siblingCandidates = buildSiblingRepoCandidates(
                  entry.path,
                  workspaceRoot,
                  siblingDirs,
                );
                await tryCandidates(siblingCandidates);
                if (readVersionRef.current !== version) return;
              } catch {
                // Parent directory not readable/authorized -> ignore cleanly
              }
            }
          }

          if (!matched) {
            throw primaryErr;
          }

          const { path: matchedPath, data: matchedData } = matched as {
            path: string;
            data: WorkspaceFsReadResult;
          };
          const matchedName = matchedPath.split("/").pop() ?? entry.name;
          resolvedEntry = {
            ...entry,
            path: matchedPath,
            name: matchedName,
          };
          result = matchedData;
          setSelectedFile(resolvedEntry);
          // Show external-resolved badge when file resolved outside the active workspace root
          const resolvedInsideWorkspace = matchedPath
            .replace(/\\/g, "/")
            .startsWith(`${normRoot}/`);
          setFallbackResolvedPath(resolvedInsideWorkspace ? null : matchedPath);
          setMarkdownMode(
            getDefaultMarkdownViewMode(matchedPath, requestedLine ?? null),
          );
        }

        if (readVersionRef.current !== version) return;
        setFileData(result);
      } catch (err) {
        if (readVersionRef.current !== version) return;
        setFileError(classifyFileReadError(err));
      } finally {
        if (readVersionRef.current === version) {
          setFileLoading(false);
        }
      }
    },
    [fs, workspaceRoot],
  );

  // Open requested file directly when triggered externally (chat links, tools, terminal, overview)
  useEffect(() => {
    if (!fs) return;
    if (requestedFile) {
      const base = requestedFile.path.split("/").pop() ?? requestedFile.path;
      const resolvedLine =
        typeof requestedFile.line === "number" && requestedFile.line > 0
          ? requestedFile.line
          : null;
      setTargetLine(resolvedLine);
      setMarkdownMode(
        getDefaultMarkdownViewMode(requestedFile.path, resolvedLine),
      );
      void handleSelectFile(
        {
          name: base,
          path: requestedFile.path,
          isFile: true,
          isDirectory: false,
        },
        resolvedLine,
        { allowFallback: true },
      );
      return;
    }
    if (!initialFilePath) return;
    const base = initialFilePath.split("/").pop() ?? initialFilePath;
    setTargetLine(null);
    setMarkdownMode(getDefaultMarkdownViewMode(initialFilePath, null));
    void handleSelectFile(
      {
        name: base,
        path: initialFilePath,
        isFile: true,
        isDirectory: false,
      },
      null,
      { allowFallback: true },
    );
  }, [
    requestedFile?.nonce,
    requestedFile?.path,
    requestedFile?.line,
    initialFilePath,
    fs,
    handleSelectFile,
  ]);

  const handleOpenMarkdownFileLink = useCallback(
    (rawHref: string, explicitLine?: number) => {
      if (!selectedFile) return;
      const resolved = resolveMarkdownRelativeLink(
        selectedFile.path,
        rawHref,
        workspaceRoot,
      );
      if (!resolved) return;
      const nextLine =
        typeof explicitLine === "number" && explicitLine > 0
          ? explicitLine
          : (resolved.line ?? null);
      const base = resolved.path.split("/").pop() ?? resolved.path;
      setTargetLine(nextLine);
      setMarkdownMode(getDefaultMarkdownViewMode(resolved.path, nextLine));
      void handleSelectFile(
        {
          name: base,
          path: resolved.path,
          isFile: true,
          isDirectory: false,
        },
        nextLine,
        { allowFallback: true },
      );
    },
    [selectedFile, workspaceRoot, handleSelectFile],
  );

  const handleOpenExternalLink = useCallback(
    (url: string) => {
      if (onOpenExternal) {
        onOpenExternal(url);
        return;
      }
      if (typeof window !== "undefined") {
        window.open(url, "_blank", "noopener,noreferrer");
      }
    },
    [onOpenExternal],
  );

  const handleCopyPath = useCallback(() => {
    if (!selectedFile) return;
    const text = workspaceRoot
      ? getRelativePath(workspaceRoot, selectedFile.path) || selectedFile.path
      : selectedFile.path;
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedPath(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedPath(false);
      }, 2500);
    });
  }, [selectedFile, workspaceRoot]);

  const normalizedFilter =
    parsedFilter.mode === "filter" ? parsedFilter.term.toLowerCase() : "";

  const isMarkdownFile = Boolean(
    selectedFile && isMarkdownFilePath(selectedFile.name),
  );
  const isMarkdownPreview =
    isMarkdownFile &&
    markdownMode === "preview" &&
    Boolean(fileData && !fileData.isBinary);

  const parsedMarkdown = useMemo(() => {
    if (!isMarkdownPreview || !fileData) return null;
    return parseMarkdownFrontmatter(fileData.content);
  }, [isMarkdownPreview, fileData]);

  const isCodeViewActive = Boolean(
    selectedFile &&
      fileData &&
      !fileData.isBinary &&
      !isMarkdownPreview &&
      !IMAGE_MIME_BY_EXT[getExtension(selectedFile.name)],
  );

  // Lazy-load `highlight.js` whenever code view becomes active (including Markdown Preview -> Code)
  // and sync immediately if another component (e.g. MarkdownView) already cached it.
  useEffect(() => {
    if (!isCodeViewActive || !selectedFile || !fileData) return;
    if (hljsApi) return;
    const cached = getCachedHljs();
    if (cached) {
      setHljsApi(cached);
      return;
    }
    if (
      fileData.content.length === 0 ||
      fileData.content.length > MAX_FILE_HIGHLIGHT_CHARS
    ) {
      return;
    }
    if (!inferLanguageFromPath(selectedFile.path)) return;
    let cancelled = false;
    void loadHljs().then((api) => {
      if (!cancelled && api) setHljsApi(api);
    });
    return () => {
      cancelled = true;
    };
  }, [isCodeViewActive, selectedFile, fileData, hljsApi]);

  const highlightedLines = useMemo(() => {
    if (!isCodeViewActive || !selectedFile || !fileData) return null;
    const activeHljs = hljsApi ?? getCachedHljs();
    return highlightFileLines(activeHljs, selectedFile.path, fileData.content);
  }, [isCodeViewActive, selectedFile, fileData, hljsApi]);

  // Smoothly scroll highlighted target line into view when loaded or switched to Code mode
  useEffect(() => {
    if (!targetLine || isMarkdownPreview || !highlightedLines) return;
    const raf = window.requestAnimationFrame(() => {
      targetLineRef.current?.scrollIntoView({
        block: "center",
        behavior: "smooth",
      });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [targetLine, isMarkdownPreview, highlightedLines, requestedFile?.nonce]);

  const imageDataUri = useMemo(() => {
    if (!selectedFile || !fileData) return null;
    const ext = getExtension(selectedFile.name);
    const mime = IMAGE_MIME_BY_EXT[ext];
    if (!mime) return null;
    const b64 =
      fileData.base64 && fileData.base64.length > 0
        ? fileData.base64
        : ext === "svg" && fileData.content
          ? encodeUtf8Base64(fileData.content)
          : null;
    return b64 ? `data:${mime};base64,${b64}` : null;
  }, [selectedFile, fileData]);

  const renderTreeNodes = (dirPath: string, depth: number) => {
    const entries = dirEntries[dirPath];
    if (!entries) {
      if (loadingDirs[dirPath]) {
        return (
          <div
            className="flex flex-col gap-1.5 py-1.5"
            style={{ paddingLeft: `${depth * 14 + 10}px`, paddingRight: "10px" }}
          >
            {SKELETON_WIDTHS.slice(0, 3).map((w, i) => (
              <div
                key={i}
                data-motion="wave"
                className="cds-skeleton h-4"
                style={{ width: w, "--cds-skel-i": i } as CSSProperties}
              />
            ))}
          </div>
        );
      }
      return null;
    }

    const visible = entries.filter((entry) => {
      if (!showHidden && isHiddenEntry(entry)) return false;
      if (!normalizedFilter) return true;
      if (entry.name.toLowerCase().includes(normalizedFilter)) return true;
      // Keep expanded directories visible when filtering so nested matches stay reachable
      if (entry.isDirectory && expandedDirs[entry.path]) return true;
      return false;
    });

    if (visible.length === 0 && depth === 0) {
      return (
        <div className="px-4 py-8 text-center text-[12px] text-muted">
          {normalizedFilter
            ? "No matching files in loaded folders"
            : "This workspace directory is empty"}
        </div>
      );
    }

    return visible.map((entry) => {
      const isOpen = !!expandedDirs[entry.path];
      const isSelected = selectedFile?.path === entry.path;

      if (entry.isDirectory) {
        return (
          <div key={entry.path}>
            <button
              type="button"
              onClick={() => handleToggleDir(entry)}
              style={{ paddingLeft: `${depth * 14 + 6}px` }}
              className="cds-focus-ring flex h-[var(--df-row-h,28px)] w-full cursor-pointer items-center gap-1.5 rounded-[var(--cds-radius)] pr-2 text-left text-[12px] text-secondary transition-colors hover:bg-fill-ghost-hover hover:text-primary"
            >
              <ChevronRight
                className={cn(
                  "h-3 w-3 shrink-0 text-muted transition-transform duration-[140ms] ease-[var(--cds-ease-out)]",
                  isOpen && "rotate-90",
                )}
              />
              {isOpen ? (
                <FolderOpen className="h-3.5 w-3.5 shrink-0 text-muted" />
              ) : (
                <Folder className="h-3.5 w-3.5 shrink-0 text-muted" />
              )}
              <span className="min-w-0 flex-1 truncate">{entry.name}</span>
              {entry.isSymlink && (
                <span
                  data-symlink="true"
                  title="Symbolic link"
                  aria-label="Symlink"
                  className="shrink-0 text-[10.5px] leading-none text-muted opacity-80"
                >
                  ↗
                </span>
              )}
            </button>
            {isOpen && renderTreeNodes(entry.path, depth + 1)}
          </div>
        );
      }

      return (
        <button
          key={entry.path}
          type="button"
          onClick={() => {
            setTargetLine(null);
            setMarkdownMode(getDefaultMarkdownViewMode(entry.path, null));
            void handleSelectFile(entry);
          }}
          style={{ paddingLeft: `${depth * 14 + 22}px` }}
          className={cn(
            "cds-focus-ring flex h-[var(--df-row-h,28px)] w-full cursor-pointer items-center gap-1.5 rounded-[var(--cds-radius)] pr-2 text-left text-[12px] transition-colors",
            isSelected
              ? "bg-fill-ghost-selected text-primary cds-weight-medium"
              : "text-secondary hover:bg-fill-ghost-hover hover:text-primary",
          )}
        >
          <FileKindIcon name={entry.name} />
          <span className="min-w-0 flex-1 truncate">{entry.name}</span>
          {entry.isSymlink && (
            <span
              data-symlink="true"
              title="Symbolic link"
              aria-label="Symlink"
              className="shrink-0 text-[10.5px] leading-none text-muted opacity-80"
            >
              ↗
            </span>
          )}
        </button>
      );
    });
  };

  if (!workspaceRoot) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-center text-[12.5px] text-muted">
        Select or add a workspace to browse files.
      </div>
    );
  }

  if (!fs) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
        <Folder className="h-6 w-6 text-muted opacity-60" />
        <p className="m-0 text-[12.5px] font-medium text-secondary">
          File browser unavailable
        </p>
        <p className="m-0 max-w-[260px] text-[11.5px] text-muted">
          Connect to a live mare host to browse workspace files directly.
        </p>
      </div>
    );
  }

  // File detail preview mode
  if (selectedFile) {
    const relPath =
      getRelativePath(workspaceRoot, selectedFile.path) || selectedFile.name;
    const isTruncated = (fileData?.size ?? 0) >= MAX_READ_BYTES;

    return (
      <div
        data-cds="FilesPreviewView"
        className="@container flex h-full flex-col overflow-hidden bg-surface-1"
      >
        {/* File Preview Header */}
        <div
          className="flex h-[34px] shrink-0 items-center justify-between gap-2 bg-surface-1 px-2"
          style={{ borderBottom: "0.5px solid var(--cds-border)" }}
        >
          <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
            <IconButton
              icon={<ArrowLeft className="h-3.5 w-3.5" />}
              label="Back to file tree"
              tooltip="Back to files"
              size="xs"
              className="shrink-0"
              onClick={() => {
                setSelectedFile(null);
                setTargetLine(null);
              }}
            />
            <Tooltip content={selectedFile.path} side="bottom" align="start">
              <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-primary">
                {relPath}
              </span>
            </Tooltip>
            {fallbackResolvedPath && (
              <Tooltip
                content={`Resolved outside workspace root: ${fallbackResolvedPath}`}
                side="bottom"
                align="start"
              >
                <span
                  data-testid="fallback-resolved-badge"
                  className="hidden shrink-0 rounded-[4px] border border-[var(--cds-border)] bg-alpha-1 px-1.5 py-px font-mono text-[10px] text-muted @[460px]:inline"
                >
                  Resolved
                </span>
              </Tooltip>
            )}
            {fileData && (
              <span
                className={cn(
                  "hidden shrink-0 font-mono text-[10.5px] whitespace-nowrap text-muted tabular-nums",
                  isMarkdownFile ? "@[480px]:inline" : "@[360px]:inline",
                )}
              >
                {formatBytes(fileData.size)}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {isMarkdownFile && (
              <div
                role="tablist"
                aria-label="Markdown view mode"
                data-testid="markdown-view-toggle"
                className="inline-flex shrink-0 items-center gap-[2px] rounded-[7px] bg-alpha-1 p-[2px]"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={markdownMode === "preview"}
                  onClick={() => setMarkdownMode("preview")}
                  className={cn(
                    "cds-focus-ring inline-flex h-[22px] cursor-pointer items-center gap-1 rounded-[5px] px-2 text-[11px] leading-none font-medium transition-all duration-150 cds-weight-medium",
                    markdownMode === "preview"
                      ? "bg-[var(--cds-segmented-thumb,var(--cds-surface-0))] text-primary shadow-segmented-thumb"
                      : "text-secondary hover:text-primary",
                  )}
                >
                  <Eye className="h-3 w-3 shrink-0" strokeWidth={1.75} />
                  <span>Preview</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={markdownMode === "code"}
                  onClick={() => setMarkdownMode("code")}
                  className={cn(
                    "cds-focus-ring inline-flex h-[22px] cursor-pointer items-center gap-1 rounded-[5px] px-2 text-[11px] leading-none font-medium transition-all duration-150 cds-weight-medium",
                    markdownMode === "code"
                      ? "bg-[var(--cds-segmented-thumb,var(--cds-surface-0))] text-primary shadow-segmented-thumb"
                      : "text-secondary hover:text-primary",
                  )}
                >
                  <FileCode2 className="h-3 w-3 shrink-0" strokeWidth={1.75} />
                  <span>Code</span>
                </button>
              </div>
            )}
            <button
              type="button"
              data-testid="files-ask-button"
              onClick={() => {
                if (typeof window === "undefined") return;
                window.dispatchEvent(
                  new CustomEvent("mare:insert-composer-text", {
                    detail: { text: `@${relPath} `, focus: true },
                  }),
                );
              }}
              title={`Ask Mare about ${relPath}`}
              className="cds-focus-ring inline-flex h-[24px] shrink-0 cursor-pointer items-center gap-1 rounded-[var(--cds-radius)] px-1.5 text-[11.5px] font-normal text-secondary transition-colors hover:bg-fill-ghost-hover hover:text-primary"
            >
              <MessageSquarePlus className="h-3 w-3 shrink-0" />
              <span className={cn(isMarkdownFile && "hidden @[430px]:inline")}>
                Ask
              </span>
            </button>
            <IconButton
              icon={
                copiedPath ? (
                  <Check className="h-3.5 w-3.5 text-success" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )
              }
              label="Copy file path"
              tooltip={copiedPath ? "Copied" : "Copy path"}
              size="xs"
              onClick={handleCopyPath}
            />
            {onOpenInEditor && (
              <IconButton
                icon={<ExternalLink className="h-3.5 w-3.5" />}
                label="Open in editor"
                tooltip="Open in editor"
                size="xs"
                onClick={() =>
                  onOpenInEditor(selectedFile.path, targetLine ?? undefined)
                }
              />
            )}
          </div>
        </div>

        {/* File Preview Body */}
        <div
          className={cn(
            "min-h-0 flex-1 overflow-auto",
            isMarkdownPreview ? "bg-surface-1" : "bg-surface-2",
          )}
        >
          {fileLoading ? (
            <div className="flex flex-col gap-2 p-3">
              {SKELETON_WIDTHS.map((w, i) => (
                <div
                  key={i}
                  data-motion="wave"
                  className="cds-skeleton h-4"
                  style={{ width: w, "--cds-skel-i": i } as CSSProperties}
                />
              ))}
            </div>
          ) : fileError ? (
            <div
              data-testid="file-read-error-state"
              className="flex h-full flex-col items-center justify-center gap-2.5 p-6 text-center"
            >
              <div className="flex h-9 w-9 items-center justify-center rounded-full bg-alpha-1 text-muted">
                {fileError.kind === "not_found" ? (
                  <FileIcon className="h-4 w-4" />
                ) : (
                  <AlertCircle className="h-4 w-4 text-warning" />
                )}
              </div>
              <div className="flex flex-col items-center gap-1">
                <p className="m-0 text-[13px] font-medium text-primary cds-weight-medium">
                  {fileError.title}
                </p>
                <span
                  title={selectedFile.path}
                  className="max-w-[300px] truncate rounded-[var(--cds-radius)] bg-alpha-1 px-2 py-0.5 font-mono text-[11px] text-secondary"
                >
                  {relPath}
                </span>
                <p className="m-0 mt-0.5 max-w-[280px] text-[11.5px] leading-[16px] text-muted">
                  {fileError.detail}
                </p>
              </div>
              <button
                type="button"
                data-testid="file-error-search-btn"
                onClick={() => {
                  const base = selectedFile.name || relPath.split("/").pop() || "";
                  setSelectedFile(null);
                  setTargetLine(null);
                  setFileError(null);
                  setFilterText(base ? `? ${base}` : "");
                }}
                className="cds-btn-compact cds-focus-ring mt-1"
              >
                <Search className="h-3.5 w-3.5" />
                <span>Search workspace</span>
              </button>
            </div>
          ) : imageDataUri ? (
            <div className="flex h-full min-h-[200px] flex-col items-center justify-center gap-3 p-4">
              <img
                src={imageDataUri}
                alt={selectedFile.name}
                className="max-h-[70vh] max-w-full rounded-[var(--cds-radius)] border border-border bg-surface-0 object-contain p-1 shadow-xs"
              />
              <span className="font-mono text-[11px] text-muted">
                {selectedFile.name} · {formatBytes(fileData?.size ?? 0)}
              </span>
            </div>
          ) : fileData?.isBinary ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
              <FileIcon className="h-6 w-6 text-muted opacity-60" />
              <p className="m-0 text-[12.5px] font-medium text-primary">
                Binary file ({formatBytes(fileData.size)})
              </p>
              <p className="m-0 text-[11.5px] text-muted">
                Preview is not available for binary content.
              </p>
              {onOpenInEditor && (
                <button
                  type="button"
                  onClick={() => onOpenInEditor(selectedFile.path)}
                  className="cds-btn-compact cds-focus-ring mt-1"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  <span>Open in editor</span>
                </button>
              )}
            </div>
          ) : isMarkdownPreview && parsedMarkdown ? (
            <div
              data-testid="markdown-file-preview"
              className="mx-auto w-full max-w-[760px] px-6 py-5"
            >
              {isTruncated && (
                <div className="mb-4 rounded-[var(--cds-radius)] border border-[var(--cds-border-warning)] bg-[var(--cds-bg-warning)] px-2.5 py-1 font-sans text-[11.5px] text-warning">
                  Showing first {formatBytes(MAX_READ_BYTES)} of file.
                </div>
              )}
              {parsedMarkdown.frontmatter &&
                parsedMarkdown.frontmatter.length > 0 && (
                  <FrontmatterStrip entries={parsedMarkdown.frontmatter} />
                )}
              <MarkdownView
                content={parsedMarkdown.body}
                streaming={false}
                workspaceRoot={workspaceRoot}
                onOpenFile={handleOpenMarkdownFileLink}
                onOpenExternal={handleOpenExternalLink}
              />
            </div>
          ) : highlightedLines ? (
            <div
              data-testid="files-code-view"
              data-syntax-highlighted={
                highlightedLines.highlighted ? "true" : "false"
              }
              data-language={highlightedLines.language || undefined}
              className="mare-syntax min-w-max py-2 font-mono text-[12px] leading-[17px] [font-variation-settings:normal]"
            >
              {isTruncated && (
                <div className="mx-3 mb-2 rounded-[var(--cds-radius)] border border-[var(--cds-border-warning)] bg-[var(--cds-bg-warning)] px-2.5 py-1 font-sans text-[11.5px] text-warning">
                  Showing first {formatBytes(MAX_READ_BYTES)} of file.
                </div>
              )}
              {highlightedLines.htmlLines
                ? highlightedLines.htmlLines.map((lineHtml, idx) => {
                    const lineNum = idx + 1;
                    const isTarget = targetLine === lineNum;
                    return (
                      <div
                        key={idx}
                        ref={isTarget ? targetLineRef : undefined}
                        data-line-number={lineNum}
                        data-highlighted-line={isTarget ? "true" : undefined}
                        className={cn(
                          "flex transition-colors",
                          isTarget
                            ? "bg-[color-mix(in_srgb,var(--cds-fill-accent)_14%,transparent)] [box-shadow:inset_2px_0_0_var(--cds-fill-accent)]"
                            : "hover:bg-fill-ghost-hover/60",
                        )}
                      >
                        <span
                          className={cn(
                            "min-w-[4ch] shrink-0 pl-2 pr-2.5 text-right text-[11px] tabular-nums select-none",
                            isTarget
                              ? "font-medium text-accent"
                              : "text-muted",
                          )}
                        >
                          {lineNum}
                        </span>
                        <span
                          className="hljs whitespace-pre pr-4 text-primary"
                          dangerouslySetInnerHTML={{
                            __html: lineHtml || "&nbsp;",
                          }}
                        />
                      </div>
                    );
                  })
                : (highlightedLines.rawLines ?? []).map((line, idx) => {
                    const lineNum = idx + 1;
                    const isTarget = targetLine === lineNum;
                    return (
                      <div
                        key={idx}
                        ref={isTarget ? targetLineRef : undefined}
                        data-line-number={lineNum}
                        data-highlighted-line={isTarget ? "true" : undefined}
                        className={cn(
                          "flex transition-colors",
                          isTarget
                            ? "bg-[color-mix(in_srgb,var(--cds-fill-accent)_14%,transparent)] [box-shadow:inset_2px_0_0_var(--cds-fill-accent)]"
                            : "hover:bg-fill-ghost-hover/60",
                        )}
                      >
                        <span
                          className={cn(
                            "min-w-[4ch] shrink-0 pl-2 pr-2.5 text-right text-[11px] tabular-nums select-none",
                            isTarget
                              ? "font-medium text-accent"
                              : "text-muted",
                          )}
                        >
                          {lineNum}
                        </span>
                        <span className="whitespace-pre pr-4 text-primary">
                          {line || " "}
                        </span>
                      </div>
                    );
                  })}
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  // Directory tree mode
  return (
    <div
      data-cds="FilesPreviewView"
      className="flex h-full flex-col overflow-hidden bg-surface-1"
    >
      {/* Tree Toolbar */}
      <div
        className="flex h-[34px] shrink-0 items-center gap-1.5 bg-surface-1 px-2"
        style={{ borderBottom: "0.5px solid var(--cds-border)" }}
      >
        <div className="relative flex h-[24px] min-w-0 flex-1 items-center rounded-[var(--cds-radius)] bg-alpha-1 px-2">
          <Search className="mr-1.5 h-3 w-3 shrink-0 text-muted" />
          <input
            ref={filterInputRef}
            type="text"
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
            placeholder="Filter, or ? to search in files…"
            aria-label="Filter files or prefix with ? to search file contents"
            className="min-w-0 flex-1 bg-transparent text-[12px] text-primary placeholder:text-muted outline-none"
          />
          {filterText && (
            <button
              type="button"
              aria-label="Clear file filter"
              onClick={() => setFilterText("")}
              className="ml-1 inline-flex h-4 w-4 cursor-pointer items-center justify-center text-muted hover:text-primary"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>

        <IconButton
          icon={
            showHidden ? (
              <Eye className="h-3.5 w-3.5" />
            ) : (
              <EyeOff className="h-3.5 w-3.5" />
            )
          }
          label={showHidden ? "Hide hidden files" : "Show hidden files"}
          tooltip={showHidden ? "Showing hidden files" : "Show hidden files"}
          active={showHidden}
          size="xs"
          onClick={() => setShowHidden((v) => !v)}
        />
        <IconButton
          icon={<RefreshCw className="h-3.5 w-3.5" />}
          label="Refresh files"
          tooltip="Refresh"
          size="xs"
          onClick={handleRefresh}
        />
        {onOpenInEditor && (
          <IconButton
            icon={<FolderOpen className="h-3.5 w-3.5" />}
            label="Open workspace folder in editor"
            tooltip="Open folder in editor"
            size="xs"
            onClick={() => onOpenInEditor(workspaceRoot)}
          />
        )}
      </div>

      {/* Directory Tree or `?` Content Search Results */}
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5">
        {parsedFilter.mode === "content" ? (
          !fs.searchFiles ? (
            <div className="px-4 py-8 text-center text-[12px] text-muted">
              In-file search is unavailable in this environment.
            </div>
          ) : parsedFilter.term.length === 0 ? (
            <div className="px-4 py-8 text-center text-[12px] text-muted">
              Type after <code className="font-mono text-secondary">?</code> to
              search inside workspace files.
            </div>
          ) : searchLoading ? (
            <div className="flex flex-col gap-1.5 px-2 py-2">
              {SKELETON_WIDTHS.slice(0, 4).map((w, i) => (
                <div
                  key={i}
                  data-motion="wave"
                  className="cds-skeleton h-4"
                  style={{ width: w, "--cds-skel-i": i } as CSSProperties}
                />
              ))}
            </div>
          ) : searchError ? (
            <div className="flex items-center gap-2 p-3 text-[12px] text-danger">
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span className="min-w-0 break-words">{searchError}</span>
            </div>
          ) : searchMatches.length === 0 ? (
            <div className="px-4 py-8 text-center text-[12px] text-muted">
              No matches for “{parsedFilter.term}”
            </div>
          ) : (
            <div className="flex flex-col gap-0.5">
              {searchMatches.map((match, idx) => {
                const matchRel =
                  getRelativePath(workspaceRoot, match.path) || match.path;
                const fullPath = match.path.startsWith("/")
                  ? match.path
                  : `${workspaceRoot.replace(/\/+$/, "")}/${match.path.replace(/^\.\/+/, "")}`;
                const base = fullPath.split("/").pop() ?? fullPath;
                return (
                  <button
                    key={`${match.path}:${match.line}:${idx}`}
                    type="button"
                    data-testid="file-search-match"
                    onClick={() => {
                      setTargetLine(match.line);
                      setMarkdownMode("code");
                      void handleSelectFile(
                        {
                          name: base,
                          path: fullPath,
                          isFile: true,
                          isDirectory: false,
                        },
                        match.line,
                        { allowFallback: false },
                      );
                    }}
                    className="cds-focus-ring flex w-full cursor-pointer flex-col gap-0.5 rounded-[var(--cds-radius)] px-2 py-1.5 text-left transition-colors hover:bg-fill-ghost-hover"
                  >
                    <div className="flex min-w-0 items-center gap-1.5 font-mono text-[11px] text-secondary">
                      <span className="min-w-0 truncate text-primary">
                        {matchRel}
                      </span>
                      <span className="shrink-0 text-muted tabular-nums">
                        :{match.line}
                      </span>
                    </div>
                    <div className="truncate font-mono text-[11px] text-muted">
                      {highlightSearchSnippet(
                        match.text.trim(),
                        parsedFilter.term,
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          )
        ) : treeError ? (
          <div className="flex items-center gap-2 p-3 text-[12px] text-danger">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span className="min-w-0 break-words">{treeError}</span>
          </div>
        ) : (
          renderTreeNodes(workspaceRoot, 0)
        )}
      </div>
    </div>
  );
}
