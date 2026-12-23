import "katex/dist/katex.min.css";
import { Check, Copy, Terminal } from "lucide-react";
import {
  Component,
  createContext,
  isValidElement,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ErrorInfo,
  type ReactNode,
} from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import {
  getCachedHljs,
  loadHljs,
  type HljsApi,
} from "./highlight.js";
import {
  extractLanguageFromClassName,
  formatLanguageLabel,
  normalizeCodeForFenceMatch,
  normalizeStreamingMarkdownDetailed,
  parseFileReference,
  preprocessMathMarkdown,
  resolveHighlightLanguage,
  splitStreamingMarkdownBlocks,
} from "./markdownUtils.js";

const InsideLinkContext = createContext(false);

const REMARK_PLUGINS: ComponentProps<typeof ReactMarkdown>["remarkPlugins"] = [
  remarkGfm,
  remarkMath,
];

const REHYPE_PLUGINS: ComponentProps<typeof ReactMarkdown>["rehypePlugins"] = [
  [
    rehypeKatex,
    {
      strict: false,
      throwOnError: false,
      errorColor: "inherit",
      output: "htmlAndMathml",
      trust: false,
    },
  ],
];

const MAX_HIGHLIGHT_CHARS = 24_000;

const RUNNABLE_SHELL_LANGUAGES = new Set([
  "bash",
  "sh",
  "zsh",
  "shell",
  "console",
]);

/**
 * Returns true if a fenced code block's language identifier represents an
 * executable shell snippet eligible for the "Run in terminal" action (F-2).
 */
export function isRunnableShellLanguage(language: string | null | undefined): boolean {
  if (!language) return false;
  return RUNNABLE_SHELL_LANGUAGES.has(language.trim().toLowerCase());
}

interface CodeBlockProps {
  code: string;
  language: string;
  streaming?: boolean;
  skipHighlight?: boolean;
  workspaceRoot?: string | null;
}

const CodeBlock = memo(function CodeBlock({
  code,
  language,
  streaming,
  skipHighlight = false,
  workspaceRoot,
}: CodeBlockProps) {
  const [copied, setCopied] = useState(false);
  const [ranInTerminal, setRanInTerminal] = useState(false);
  const [hljsApi, setHljsApi] = useState<HljsApi | null>(() => getCachedHljs());
  const copyTimerRef = useRef<number | null>(null);
  const runTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      if (runTimerRef.current !== null) {
        window.clearTimeout(runTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (hljsApi || skipHighlight || !code || code.length > MAX_HIGHLIGHT_CHARS) {
      return;
    }
    let cancelled = false;
    void loadHljs().then((api) => {
      if (!cancelled && api) {
        setHljsApi(api);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [code, hljsApi, skipHighlight]);

  const highlightedHtml = useMemo(() => {
    if (!hljsApi || skipHighlight || !code || code.length > MAX_HIGHLIGHT_CHARS) {
      return null;
    }
    const resolved = resolveHighlightLanguage(language);
    try {
      if (resolved && hljsApi.getLanguage(resolved)) {
        return hljsApi.highlight(code, {
          language: resolved,
          ignoreIllegals: true,
        }).value;
      }
      // Avoid expensive highlightAuto while tokens are actively streaming
      if (!streaming && !resolved && code.length <= 4_000) {
        const auto = hljsApi.highlightAuto(code);
        if (auto.relevance >= 5) {
          return auto.value;
        }
      }
    } catch {
      // Fall back to plain text rendering on any highlight.js error
    }
    return null;
  }, [code, hljsApi, language, skipHighlight, streaming]);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(code);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      setCopied(true);
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 2500);
    } catch {
      // Ignore clipboard failures in restricted environments
    }
  }, [code]);

  const canRunInTerminal =
    !streaming && isRunnableShellLanguage(language) && code.trim().length > 0;

  const handleRunInTerminal = useCallback(() => {
    if (!code.trim() || typeof window === "undefined") return;
    window.dispatchEvent(
      new CustomEvent("mare:run-in-terminal", {
        detail: workspaceRoot
          ? { command: code, cwd: workspaceRoot }
          : { command: code },
      }),
    );
    if (runTimerRef.current !== null) {
      window.clearTimeout(runTimerRef.current);
    }
    setRanInTerminal(true);
    runTimerRef.current = window.setTimeout(() => {
      setRanInTerminal(false);
      runTimerRef.current = null;
    }, 1800);
  }, [code, workspaceRoot]);

  const label = language ? formatLanguageLabel(language) : "";

  return (
    <div className="mare-code-block group/codeblock" data-cds="CodeBlock">
      <div className="mare-code-block-overlay">
        {label && (
          <span className="select-none px-1 font-sans text-[11px] font-normal text-[var(--cds-text-muted,#898781)]">
            {label}
          </span>
        )}
        {canRunInTerminal && (
          <button
            type="button"
            data-testid="codeblock-run-in-terminal"
            onClick={handleRunInTerminal}
            title={ranInTerminal ? "Sent to terminal" : "Run in terminal"}
            aria-label={ranInTerminal ? "Sent to terminal" : "Run in terminal"}
            className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[var(--cds-radius,6px)] px-1.5 font-sans text-[11px] text-[var(--cds-text-muted,#898781)] transition-colors duration-100 hover:bg-[var(--cds-fill-ghost-hover,rgba(11,11,11,0.06))] hover:text-[var(--cds-text-primary,#0b0b0b)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--cds-fill-accent,#2a78d6)]"
          >
            {ranInTerminal ? (
              <Check className="mare-saved-check size-3 text-[var(--cds-text-success,#006300)]" />
            ) : (
              <Terminal className="size-3" />
            )}
            <span>{ranInTerminal ? "Sent" : "Run"}</span>
          </button>
        )}
        <button
          type="button"
          onClick={() => void handleCopy()}
          title={copied ? "Copied" : "Copy code"}
          aria-label={copied ? "Copied code" : "Copy code"}
          className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[var(--cds-radius,6px)] text-[var(--cds-text-muted,#898781)] transition-colors duration-100 hover:bg-[var(--cds-fill-ghost-hover,rgba(11,11,11,0.06))] hover:text-[var(--cds-text-primary,#0b0b0b)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--cds-fill-accent,#2a78d6)]"
        >
          {copied ? (
            <Check className="mare-saved-check size-3.5 text-[var(--cds-text-success,#006300)]" />
          ) : (
            <Copy className="size-3.5" />
          )}
        </button>
      </div>
      <pre>
        {highlightedHtml !== null ? (
          <code
            className="hljs"
            // Safe: highlight.js escapes all source HTML entities before wrapping syntax spans
            dangerouslySetInnerHTML={{ __html: highlightedHtml }}
          />
        ) : (
          <code className="hljs">{code}</code>
        )}
      </pre>
    </div>
  );
});

function extractTextFromChildren(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(extractTextFromChildren).join("");
  }
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractTextFromChildren(node.props.children);
  }
  return "";
}

interface MarkdownBoundaryProps {
  fallbackText: string;
  children: ReactNode;
}

interface MarkdownBoundaryState {
  hasError: boolean;
}

class MarkdownErrorBoundary extends Component<
  MarkdownBoundaryProps,
  MarkdownBoundaryState
> {
  state: MarkdownBoundaryState = { hasError: false };

  static getDerivedStateFromError(): MarkdownBoundaryState {
    return { hasError: true };
  }

  componentDidUpdate(prevProps: MarkdownBoundaryProps) {
    if (this.state.hasError && prevProps.fallbackText !== this.props.fallbackText) {
      this.setState({ hasError: false });
    }
  }

  componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Gracefully degrade to plain text if malformed markdown/math fails to render
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="whitespace-pre-wrap break-words font-sans text-[length:var(--cds-font-size-prose,0.9375rem)] leading-[var(--cds-leading-prose,1.6)] text-[var(--cds-text-primary,var(--text-100,#0b0b0b))]">
          {this.props.fallbackText}
        </div>
      );
    }
    return this.props.children;
  }
}

export interface MarkdownViewProps {
  content: string;
  streaming?: boolean;
  compact?: boolean;
  className?: string;
  workspaceRoot?: string | null;
  onOpenFile?: (path: string, line?: number) => void;
  onOpenExternal?: (url: string) => void;
}

const InlineCodeNode = memo(function InlineCodeNode({
  className,
  children,
  onOpenFile,
  ...rest
}: {
  className?: string;
  children?: ReactNode;
  onOpenFile?: (path: string, line?: number) => void;
}) {
  const insideLink = useContext(InsideLinkContext);
  if (onOpenFile && !insideLink && !className) {
    const raw = extractTextFromChildren(children);
    if (!raw.includes("\n")) {
      const fileRef = parseFileReference(raw, { requirePathOrLine: true });
      if (fileRef) {
        return (
          <button
            type="button"
            onClick={() => onOpenFile(fileRef.path, fileRef.line)}
            title={
              fileRef.line
                ? `Open ${fileRef.path}:${fileRef.line}`
                : `Open ${fileRef.path}`
            }
            className="inline cursor-pointer font-sans text-[var(--cds-text-accent,#184f95)] underline decoration-[color-mix(in_srgb,currentColor_40%,transparent)] underline-offset-[3px] transition-colors hover:decoration-current"
          >
            {raw}
          </button>
        );
      }
    }
  }
  return (
    <code className={className} {...rest}>
      {children}
    </code>
  );
});

interface TailFenceState {
  streaming: boolean;
  hasUnclosedFence: boolean;
  unclosedFenceCode: string | null;
  normalizedLineCount: number;
}

function buildMarkdownComponents({
  workspaceRoot,
  onOpenFile,
  onOpenExternal,
  tailFenceStateRef,
}: {
  workspaceRoot?: string | null;
  onOpenFile?: (path: string, line?: number) => void;
  onOpenExternal?: (url: string) => void;
  tailFenceStateRef?: { current: TailFenceState };
}): Components {
  return {
    pre({ node, children }) {
      const fenceState = tailFenceStateRef?.current;
      const isStreamingBlock = Boolean(fenceState?.streaming);
      // react-markdown wraps fenced blocks in <pre><code className="language-...">
      const child = Array.isArray(children) ? children[0] : children;
      if (isValidElement<{ className?: string; children?: ReactNode }>(child)) {
        const lang = extractLanguageFromClassName(child.props.className);
        const rawCode = extractTextFromChildren(child.props.children).replace(
          /\n$/,
          "",
        );
        let isUnclosedStreamingBlock = false;
        if (isStreamingBlock && fenceState?.hasUnclosedFence) {
          const endLine = node?.position?.end?.line;
          if (typeof endLine === "number" && fenceState.normalizedLineCount > 0) {
            isUnclosedStreamingBlock = endLine >= fenceState.normalizedLineCount;
          } else if (fenceState.unclosedFenceCode !== null) {
            isUnclosedStreamingBlock =
              rawCode === fenceState.unclosedFenceCode ||
              normalizeCodeForFenceMatch(rawCode) ===
                normalizeCodeForFenceMatch(fenceState.unclosedFenceCode);
          }
        }
        return (
          <CodeBlock
            code={rawCode}
            language={lang}
            streaming={isStreamingBlock}
            skipHighlight={isUnclosedStreamingBlock}
            workspaceRoot={workspaceRoot}
          />
        );
      }
      const fallbackCode = extractTextFromChildren(children).replace(/\n$/, "");
      return (
        <CodeBlock
          code={fallbackCode}
          language=""
          streaming={isStreamingBlock}
          skipHighlight={Boolean(isStreamingBlock && fenceState?.hasUnclosedFence)}
          workspaceRoot={workspaceRoot}
        />
      );
    },
    code({ node: _node, children, className: codeClassName, ...rest }) {
      return (
        <InlineCodeNode
          className={codeClassName}
          onOpenFile={onOpenFile}
          {...rest}
        >
          {children}
        </InlineCodeNode>
      );
    },
    table({ node: _node, children, ...rest }) {
      return (
        <div
          className="mare-table-wrap max-w-full overflow-x-auto"
          data-cds="Table"
        >
          <table {...rest}>{children}</table>
        </div>
      );
    },
    a({ node: _node, href, children, ...rest }) {
      const trimmedHref = href?.trim() ?? "";
      const isWebOrAnchor = /^(https?:|mailto:|#)/i.test(trimmedHref);
      const fileRef =
        !isWebOrAnchor && onOpenFile && trimmedHref
          ? parseFileReference(trimmedHref)
          : null;

      if (fileRef && onOpenFile) {
        return (
          <InsideLinkContext.Provider value={true}>
            <a
              {...rest}
              href={trimmedHref}
              title={
                fileRef.line
                  ? `Open ${fileRef.path}:${fileRef.line}`
                  : `Open ${fileRef.path}`
              }
              className="cursor-pointer"
              onClick={(event) => {
                event.preventDefault();
                onOpenFile(fileRef.path, fileRef.line);
              }}
            >
              {children}
            </a>
          </InsideLinkContext.Provider>
        );
      }

      const safeHref = isWebOrAnchor ? trimmedHref : undefined;
      return (
        <InsideLinkContext.Provider value={true}>
          <a
            {...rest}
            href={safeHref}
            target={safeHref && !safeHref.startsWith("#") ? "_blank" : undefined}
            rel={
              safeHref && !safeHref.startsWith("#")
                ? "noopener noreferrer"
                : undefined
            }
            onClick={(event) => {
              if (safeHref && onOpenExternal && !safeHref.startsWith("#")) {
                event.preventDefault();
                onOpenExternal(safeHref);
              }
            }}
          >
            {children}
          </a>
        </InsideLinkContext.Provider>
      );
    },
  };
}

/**
 * Renders a single immutable, completed markdown block during streaming.
 * Memoized on `raw` + `components` so committed paragraphs, tables, math blocks,
 * and syntax-highlighted code blocks never re-parse or re-highlight as new
 * tokens stream into the tail.
 */
const MemoizedMarkdownBlock = memo(function MemoizedMarkdownBlock({
  raw,
  linkDefinitions,
  components,
}: {
  raw: string;
  linkDefinitions: string;
  components: Components;
}) {
  const processedBody = useMemo(() => preprocessMathMarkdown(raw), [raw]);
  const markdown = useMemo(
    () =>
      linkDefinitions ? `${linkDefinitions}\n\n${processedBody}` : processedBody,
    [linkDefinitions, processedBody],
  );
  return (
    <ReactMarkdown
      remarkPlugins={REMARK_PLUGINS}
      rehypePlugins={REHYPE_PLUGINS}
      components={components}
    >
      {markdown}
    </ReactMarkdown>
  );
});

/**
 * Renders only the actively streaming trailing block with fence/math auto-close
 * and ref-backed unclosed-fence detection so `components` stays referentially stable.
 */
const StreamingTailMarkdown = memo(function StreamingTailMarkdown({
  tail,
  linkDefinitions,
  workspaceRoot,
  onOpenFile,
  onOpenExternal,
}: {
  tail: string;
  linkDefinitions: string;
  workspaceRoot?: string | null;
  onOpenFile?: (path: string, line?: number) => void;
  onOpenExternal?: (url: string) => void;
}) {
  const { text: processedTail, hasUnclosedFence, unclosedFenceCode, normalizedLineCount } =
    useMemo(() => {
      const detailed = normalizeStreamingMarkdownDetailed(tail, true);
      const processedBody = preprocessMathMarkdown(detailed.text);
      if (!processedBody) {
        return {
          text: "",
          hasUnclosedFence: false,
          unclosedFenceCode: null,
          normalizedLineCount: 0,
        };
      }
      const prefix = linkDefinitions ? `${linkDefinitions}\n\n` : "";
      const prefixLineCount = linkDefinitions
        ? linkDefinitions.split("\n").length + 1
        : 0;
      const bodyLineCount = processedBody.split("\n").length;
      return {
        text: `${prefix}${processedBody}`,
        hasUnclosedFence: detailed.hasUnclosedFence,
        unclosedFenceCode: detailed.unclosedFenceCode,
        normalizedLineCount: prefixLineCount + bodyLineCount,
      };
    }, [linkDefinitions, tail]);

  const tailFenceStateRef = useRef<TailFenceState>({
    streaming: true,
    hasUnclosedFence,
    unclosedFenceCode,
    normalizedLineCount,
  });
  tailFenceStateRef.current = {
    streaming: true,
    hasUnclosedFence,
    unclosedFenceCode,
    normalizedLineCount,
  };

  const components = useMemo(
    () =>
      buildMarkdownComponents({
        workspaceRoot,
        onOpenFile,
        onOpenExternal,
        tailFenceStateRef,
      }),
    [onOpenExternal, onOpenFile, workspaceRoot],
  );

  if (!processedTail) return null;

  return (
    <ReactMarkdown
      remarkPlugins={REMARK_PLUGINS}
      rehypePlugins={REHYPE_PLUGINS}
      components={components}
    >
      {processedTail}
    </ReactMarkdown>
  );
});

export const MarkdownView = memo(function MarkdownView({
  content,
  streaming = false,
  compact = false,
  className,
  workspaceRoot,
  onOpenFile,
  onOpenExternal,
}: MarkdownViewProps) {
  // Stable components object for completed prefix blocks & finalized messages
  const stableComponents = useMemo(
    () =>
      buildMarkdownComponents({
        workspaceRoot,
        onOpenFile,
        onOpenExternal,
      }),
    [onOpenExternal, onOpenFile, workspaceRoot],
  );

  // When streaming, split into memoized closed prefix blocks + live tail block.
  // When finalized (`streaming === false`), run full-document pipeline so cross-block
  // reference links and footnotes resolve faithfully across the whole message.
  const streamingSplit = useMemo(
    () => (streaming ? splitStreamingMarkdownBlocks(content) : null),
    [content, streaming],
  );

  const finalizedMarkdown = useMemo(
    () => (streaming ? null : preprocessMathMarkdown(content)),
    [content, streaming],
  );

  return (
    <div
      className={className ? `mare-prose ${className}` : "mare-prose"}
      data-prose-compact={compact ? "true" : undefined}
    >
      <MarkdownErrorBoundary fallbackText={content}>
        {streaming && streamingSplit ? (
          <>
            {streamingSplit.completedBlocks.map((block) => (
              <MemoizedMarkdownBlock
                key={`${block.index}:${block.hash}`}
                raw={block.raw}
                linkDefinitions={streamingSplit.linkDefinitions}
                components={stableComponents}
              />
            ))}
            {streamingSplit.tail && (
              <StreamingTailMarkdown
                tail={streamingSplit.tail}
                linkDefinitions={streamingSplit.linkDefinitions}
                workspaceRoot={workspaceRoot}
                onOpenFile={onOpenFile}
                onOpenExternal={onOpenExternal}
              />
            )}
          </>
        ) : (
          <ReactMarkdown
            remarkPlugins={REMARK_PLUGINS}
            rehypePlugins={REHYPE_PLUGINS}
            components={stableComponents}
          >
            {finalizedMarkdown ?? ""}
          </ReactMarkdown>
        )}
      </MarkdownErrorBoundary>
    </div>
  );
});
