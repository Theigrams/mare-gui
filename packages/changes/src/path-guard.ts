import fs from "node:fs/promises";
import path from "node:path";

/**
 * Thrown when a requested file path or workspace root attempts to escape
 * the authorized directory boundary or access `.git` internal metadata.
 */
export class PathTraversalError extends Error {
  readonly code = "PATH_TRAVERSAL";

  constructor(message: string) {
    super(message);
    this.name = "PathTraversalError";
  }
}

/**
 * Returns true if `candidate` is equal to or strictly inside `root`
 * (both should already be canonicalized absolute paths).
 */
export function isPathInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  if (rel === "") return true;
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Resolves `workspaceRoot` to its canonical real path and validates that:
 * 1. It does not contain NUL bytes.
 * 2. It exists on disk and is a directory.
 * 3. If `allowedRoots` is non-empty, it lies within at least one allowed root.
 */
export async function resolveWorkspaceRoot(
  workspaceRoot: string,
  allowedRoots?: string[],
): Promise<string> {
  if (!workspaceRoot || workspaceRoot.includes("\0")) {
    throw new PathTraversalError("Workspace root is empty or contains NUL bytes.");
  }

  const resolved = path.resolve(workspaceRoot);
  let canonical: string;
  try {
    canonical = await fs.realpath(resolved);
  } catch {
    throw new Error(`Workspace root does not exist: ${workspaceRoot}`);
  }

  const stat = await fs.stat(canonical);
  if (!stat.isDirectory()) {
    throw new Error(`Workspace root is not a directory: ${workspaceRoot}`);
  }

  if (allowedRoots && allowedRoots.length > 0) {
    let authorized = false;
    for (const root of allowedRoots) {
      if (!root || root.includes("\0")) continue;
      try {
        const canonicalAllowed = await fs.realpath(path.resolve(root));
        if (isPathInside(canonicalAllowed, canonical)) {
          authorized = true;
          break;
        }
      } catch {
        // Ignore nonexistent allowed root entries
      }
    }
    if (!authorized) {
      throw new PathTraversalError(
        `Workspace root is outside authorized roots: ${workspaceRoot}`,
      );
    }
  }

  return canonical;
}

export interface SafeRelativeFilePath {
  /** Normalized POSIX relative path (e.g. "src/dir/file.ts"), safe to pass after `--` to git. */
  relPosix: string;
  /** Resolved absolute path inside the canonical workspace root. */
  absPath: string;
}

/**
 * Walks upward from `targetPath` to find the deepest existing ancestor on disk
 * and returns its `realpath`, so symlink escapes are detected even for
 * newly deleted or non-existent files.
 */
async function resolveNearestExistingRealpath(
  targetPath: string,
  stopAt: string,
): Promise<string> {
  let current = targetPath;
  while (true) {
    try {
      return await fs.realpath(current);
    } catch {
      const parent = path.dirname(current);
      if (parent === current || !isPathInside(stopAt, parent)) {
        return stopAt;
      }
      current = parent;
    }
  }
}

/**
 * Validates that `filePath` is a relative path that stays strictly inside
 * `canonicalWorkspaceRoot` (both lexically and after symlink resolution),
 * preserves literal backslashes on POSIX, and rejects `.git` internal metadata.
 */
export async function assertSafeRelativePath(
  canonicalWorkspaceRoot: string,
  filePath: string,
): Promise<SafeRelativeFilePath> {
  if (!filePath || typeof filePath !== "string") {
    throw new PathTraversalError("File path must be a non-empty string.");
  }
  if (filePath.includes("\0")) {
    throw new PathTraversalError("File path must not contain NUL bytes.");
  }

  const isWin32 = process.platform === "win32";
  // Reject absolute paths (POSIX leading `/`; on Windows also leading `\` or drive prefix `C:\`)
  if (
    path.isAbsolute(filePath) ||
    filePath.startsWith("/") ||
    (isWin32 && (filePath.startsWith("\\") || /^[a-zA-Z]:[\\/]/.test(filePath)))
  ) {
    throw new PathTraversalError(
      `Absolute file paths are not allowed: ${filePath}`,
    );
  }

  // Only normalize backslashes on Windows; on POSIX backslashes are valid literal filename chars.
  const normalizedPosix = isWin32 ? filePath.replace(/\\/g, "/") : filePath;
  const segments = normalizedPosix.split("/").filter((s) => s.length > 0);
  if (segments.length === 0) {
    throw new PathTraversalError("File path resolves to workspace root.");
  }

  for (const seg of segments) {
    if (seg === "." || seg === "..") {
      throw new PathTraversalError(
        `Path traversal segment "${seg}" is not allowed: ${filePath}`,
      );
    }
    if (seg.toLowerCase() === ".git") {
      throw new PathTraversalError(
        `Access to internal .git metadata is not allowed: ${filePath}`,
      );
    }
  }

  const relNative = segments.join(path.sep);
  const absPath = path.resolve(canonicalWorkspaceRoot, relNative);
  if (!isPathInside(canonicalWorkspaceRoot, absPath) || absPath === canonicalWorkspaceRoot) {
    throw new PathTraversalError(
      `File path escapes workspace root: ${filePath}`,
    );
  }

  // Verify symlink resolution of the file (or its deepest existing ancestor)
  // does not escape the canonical workspace root.
  const realTargetOrAncestor = await resolveNearestExistingRealpath(
    absPath,
    canonicalWorkspaceRoot,
  );
  if (!isPathInside(canonicalWorkspaceRoot, realTargetOrAncestor)) {
    throw new PathTraversalError(
      `File path resolves via symlink outside workspace root: ${filePath}`,
    );
  }

  return {
    relPosix: segments.join("/"),
    absPath,
  };
}
