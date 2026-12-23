import type { ChangeSection, ChangeStatus } from "@mare-gui/contracts";

export interface PorcelainFileItem {
  path: string;
  oldPath?: string;
  section: ChangeSection;
  status: ChangeStatus;
}

export interface ParsedPorcelainStatus {
  branch?: string;
  headSha?: string;
  items: PorcelainFileItem[];
}

export interface NumstatEntry {
  additions: number;
  deletions: number;
  binary: boolean;
}

/**
 * Strips `repoPrefix` (from `git rev-parse --show-prefix`, e.g. `""` or `"sub/dir/"`)
 * from a repo-relative POSIX path. Returns `null` if the path is outside `repoPrefix`.
 */
export function stripRepoPrefix(
  repoRelPath: string,
  repoPrefix: string,
): string | null {
  if (!repoPrefix) return repoRelPath;
  if (!repoRelPath.startsWith(repoPrefix)) return null;
  const stripped = repoRelPath.slice(repoPrefix.length);
  return stripped.length > 0 ? stripped : null;
}

/**
 * Extracts the trailing path field from a space-delimited porcelain v2 record
 * after skipping `fixedFieldCount` single-space-separated fields.
 * Preserves spaces and Unicode characters inside the filename.
 */
function sliceAfterFields(record: string, fixedFieldCount: number): string {
  let idx = 0;
  for (let i = 0; i < fixedFieldCount; i++) {
    const nextSpace = record.indexOf(" ", idx);
    if (nextSpace === -1) return "";
    idx = nextSpace + 1;
  }
  return record.slice(idx);
}

function mapStatusCode(code: string): ChangeStatus {
  switch (code) {
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    case "C":
      return "copied";
    case "U":
      return "conflicted";
    case "?":
      return "untracked";
    case "M":
    case "T":
    default:
      return "modified";
  }
}

/**
 * Parses `git status --porcelain=v2 -z --branch --untracked-files=all` output.
 * Properly handles spaces, UTF-8/CJK filenames, and NUL-separated rename/copy origPath pairs.
 */
export function parsePorcelainV2Z(
  buf: Buffer,
  repoPrefix = "",
): ParsedPorcelainStatus {
  const raw = buf.toString("utf8");
  const tokens = raw.split("\0");
  const items: PorcelainFileItem[] = [];
  let branch: string | undefined;
  let headSha: string | undefined;

  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    i++;
    if (!token) continue;

    // Header lines: `# branch.oid <sha>`, `# branch.head <name>`
    if (token.startsWith("# ")) {
      if (token.startsWith("# branch.oid ")) {
        const oid = token.slice("# branch.oid ".length).trim();
        if (oid && oid !== "(initial)") {
          headSha = oid;
        }
      } else if (token.startsWith("# branch.head ")) {
        const head = token.slice("# branch.head ".length).trim();
        if (head && head !== "(detached)") {
          branch = head;
        }
      }
      continue;
    }

    // Type 1: Ordinary changed entry
    // `1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>`
    if (token.startsWith("1 ")) {
      const xy = token.slice(2, 4);
      const rawPath = sliceAfterFields(token, 8);
      const relPath = stripRepoPrefix(rawPath, repoPrefix);
      if (!relPath) continue;

      const x = xy[0] ?? ".";
      const y = xy[1] ?? ".";
      if (x !== ".") {
        items.push({
          path: relPath,
          section: "staged",
          status: mapStatusCode(x),
        });
      }
      if (y !== ".") {
        items.push({
          path: relPath,
          section: "unstaged",
          status: mapStatusCode(y),
        });
      }
      continue;
    }

    // Type 2: Renamed or copied entry
    // `2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>\0`
    if (token.startsWith("2 ")) {
      const xy = token.slice(2, 4);
      const rawPath = sliceAfterFields(token, 9);
      const rawOrigPath = i < tokens.length ? (tokens[i] ?? "") : "";
      i++; // Consume the paired NUL-terminated origPath token

      const relPath = stripRepoPrefix(rawPath, repoPrefix);
      if (!relPath) continue;
      const relOrigPath = rawOrigPath
        ? (stripRepoPrefix(rawOrigPath, repoPrefix) ?? rawOrigPath)
        : undefined;

      const x = xy[0] ?? ".";
      const y = xy[1] ?? ".";
      if (x !== ".") {
        items.push({
          path: relPath,
          oldPath: relOrigPath,
          section: "staged",
          status: mapStatusCode(x),
        });
      }
      if (y !== ".") {
        items.push({
          path: relPath,
          oldPath: y === "R" || y === "C" ? relOrigPath : undefined,
          section: "unstaged",
          status: mapStatusCode(y),
        });
      }
      continue;
    }

    // Type u: Unmerged (conflicted) entry
    // `u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>`
    if (token.startsWith("u ")) {
      const rawPath = sliceAfterFields(token, 10);
      const relPath = stripRepoPrefix(rawPath, repoPrefix);
      if (!relPath) continue;

      items.push({
        path: relPath,
        section: "unstaged",
        status: "conflicted",
      });
      continue;
    }

    // Type ?: Untracked entry
    // `? <path>`
    if (token.startsWith("? ")) {
      const rawPath = token.slice(2);
      const relPath = stripRepoPrefix(rawPath, repoPrefix);
      if (!relPath) continue;

      items.push({
        path: relPath,
        section: "untracked",
        status: "untracked",
      });
      continue;
    }
  }

  if (!branch && headSha) {
    branch = headSha.slice(0, 7);
  }

  return { branch, headSha, items };
}

/**
 * Parses `git diff --numstat -z` output into a map keyed by workspace-relative POSIX path.
 * Handles both ordinary (`<add>\t<del>\t<path>\0`) and rename/copy
 * (`<add>\t<del>\t\0<oldPath>\0<newPath>\0`) formats as well as binary (`-\t-`).
 */
export function parseNumstatZ(
  buf: Buffer,
  repoPrefix = "",
): Map<string, NumstatEntry> {
  const result = new Map<string, NumstatEntry>();
  if (buf.length === 0) return result;

  const raw = buf.toString("utf8");
  const tokens = raw.split("\0");
  let i = 0;

  while (i < tokens.length) {
    const token = tokens[i];
    i++;
    if (!token) continue;

    const firstTab = token.indexOf("\t");
    if (firstTab === -1) continue;
    const secondTab = token.indexOf("\t", firstTab + 1);
    if (secondTab === -1) continue;

    const addStr = token.slice(0, firstTab);
    const delStr = token.slice(firstTab + 1, secondTab);
    let rawPath = token.slice(secondTab + 1);

    // Rename/copy format in `-z` mode has empty path in the first token,
    // followed by `<oldPath>\0<newPath>\0`.
    if (rawPath === "") {
      // Skip oldPath, read newPath
      i++; // oldPath
      rawPath = i < tokens.length ? (tokens[i] ?? "") : "";
      i++; // newPath
    }

    if (!rawPath) continue;
    const relPath = stripRepoPrefix(rawPath, repoPrefix);
    if (!relPath) continue;

    const isBinary = addStr === "-" || delStr === "-";
    const additions = isBinary ? 0 : Number.parseInt(addStr, 10) || 0;
    const deletions = isBinary ? 0 : Number.parseInt(delStr, 10) || 0;

    result.set(relPath, {
      additions,
      deletions,
      binary: isBinary,
    });
  }

  return result;
}
