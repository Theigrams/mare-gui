export {
  createGitChangesSource,
  collectNeutralizedFilterArgs,
  FilterConfigError,
  inferLanguage,
  type GitChangesSourceOptions,
  type GitExecFn,
} from "./git-changes-source.js";
export {
  execGit,
  GitExecError,
  type ExecFileFn,
  type GitExecOptions,
  type GitExecResult,
} from "./git-exec.js";
export {
  PathTraversalError,
  assertSafeRelativePath,
  resolveWorkspaceRoot,
  isPathInside,
  type SafeRelativeFilePath,
} from "./path-guard.js";
export {
  parsePorcelainV2Z,
  parseNumstatZ,
  stripRepoPrefix,
  type PorcelainFileItem,
  type ParsedPorcelainStatus,
  type NumstatEntry,
} from "./porcelain.js";
export {
  parseUnifiedDiff,
  buildSplitDiffRows,
  computeInlineWordDiff,
  type DiffInlineSpan,
  type DiffLine,
  type DiffHunk,
  type ParsedUnifiedDiff,
  type SplitDiffRow,
  type ParseUnifiedDiffOptions,
} from "./parse-diff.js";
