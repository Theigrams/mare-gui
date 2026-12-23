import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
} from "react";
import Placeholder from "@tiptap/extension-placeholder";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";

export interface MentionTriggerState {
  query: string;
  from: number;
  to: number;
}

export interface SlashTriggerState {
  query: string;
  from: number;
  to: number;
}

export interface ComposerEditorHandle {
  focus: () => void;
  isFocused: () => boolean;
  clear: () => void;
  setText: (nextText: string) => void;
  getText: () => string;
  replaceRange: (from: number, to: number, text: string) => void;
}

export interface ComposerEditorProps {
  sessionId: string | null;
  initialText: string;
  placeholder?: string;
  bashMode?: boolean;
  disabled?: boolean;
  onTextChange: (text: string) => void;
  onSubmit: (opts: { steer?: boolean }) => void;
  onPasteFiles: (files: File[]) => void;
  onMentionTriggerChange: (trigger: MentionTriggerState | null) => void;
  onMentionKeyDown?: (event: KeyboardEvent) => boolean;
  onSlashTriggerChange?: (trigger: SlashTriggerState | null) => void;
  onSlashKeyDown?: (event: KeyboardEvent) => boolean;
  onCyclePermissionMode?: () => void;
  onHistoryNavigate?: (
    direction: "up" | "down",
    boundary: { atStart: boolean; atEnd: boolean },
  ) => boolean;
  onEscapeEmpty?: () => boolean;
}

function textToTiptapDoc(text: string) {
  if (!text) {
    return {
      type: "doc",
      content: [{ type: "paragraph" }],
    };
  }
  const lines = text.split("\n");
  return {
    type: "doc",
    content: lines.map((line) =>
      line.length > 0
        ? { type: "paragraph", content: [{ type: "text", text: line }] }
        : { type: "paragraph" },
    ),
  };
}

function detectMentionTrigger(
  textBeforeCursor: string,
  cursorPos: number,
): MentionTriggerState | null {
  // Match `@` preceded by start of block or whitespace, followed by non-whitespace path chars.
  const match = /(?:^|\s)@([^\s@]*)$/.exec(textBeforeCursor);
  if (!match) return null;
  const query = match[1] ?? "";
  const tokenLength = query.length + 1; // `@` + query
  return {
    query,
    from: cursorPos - tokenLength,
    to: cursorPos,
  };
}

function detectSlashTrigger(
  textBeforeCursor: string,
  textAfterCursor: string,
  cursorPos: number,
): SlashTriggerState | null {
  // Match `/` at the start of an empty line with no spaces yet and nothing trailing on that line.
  if (textAfterCursor.trim().length > 0) return null;
  const match = /^\/([^\s/]*)$/.exec(textBeforeCursor);
  if (!match) return null;
  const query = match[1] ?? "";
  const tokenLength = query.length + 1; // `/` + query
  return {
    query,
    from: cursorPos - tokenLength,
    to: cursorPos,
  };
}

/**
 * Stable TipTap / ProseMirror composer editor.
 * - Never recreates ProseMirror across conversation stream updates.
 * - Strictly guards CJK / Chinese IME composition (`isComposing`, `keyCode === 229`,
 *   `view.composing`, plus a brief 50ms Safari/WebKit `compositionend` Enter fallback).
 */
export const ComposerEditor = forwardRef<ComposerEditorHandle, ComposerEditorProps>(
  function ComposerEditor(
    {
      sessionId,
      initialText,
      placeholder = "Type / for commands",
      bashMode = false,
      disabled = false,
      onTextChange,
      onSubmit,
      onPasteFiles,
      onMentionTriggerChange,
      onMentionKeyDown,
      onSlashTriggerChange,
      onSlashKeyDown,
      onCyclePermissionMode,
      onHistoryNavigate,
      onEscapeEmpty,
    },
    ref,
  ) {
    // Keep all dynamic callbacks in refs so `useEditor` stays rock-solid stable.
    const onTextChangeRef = useRef(onTextChange);
    const onSubmitRef = useRef(onSubmit);
    const onPasteFilesRef = useRef(onPasteFiles);
    const onMentionTriggerChangeRef = useRef(onMentionTriggerChange);
    const onMentionKeyDownRef = useRef(onMentionKeyDown);
    const onSlashTriggerChangeRef = useRef(onSlashTriggerChange);
    const onSlashKeyDownRef = useRef(onSlashKeyDown);
    const onCyclePermissionModeRef = useRef(onCyclePermissionMode);
    const onHistoryNavigateRef = useRef(onHistoryNavigate);
    const onEscapeEmptyRef = useRef(onEscapeEmpty);

    onTextChangeRef.current = onTextChange;
    onSubmitRef.current = onSubmit;
    onPasteFilesRef.current = onPasteFiles;
    onMentionTriggerChangeRef.current = onMentionTriggerChange;
    onMentionKeyDownRef.current = onMentionKeyDown;
    onSlashTriggerChangeRef.current = onSlashTriggerChange;
    onSlashKeyDownRef.current = onSlashKeyDown;
    onCyclePermissionModeRef.current = onCyclePermissionMode;
    onHistoryNavigateRef.current = onHistoryNavigate;
    onEscapeEmptyRef.current = onEscapeEmpty;

    // Strict IME composition tracking (handles macOS Safari/Chromium compositionend ordering).
    const isComposingRef = useRef(false);
    const lastCompositionEndMsRef = useRef(0);
    const lastSyncedSessionRef = useRef<string | null | undefined>(undefined);

    const extensions = useMemo(
      () => [
        StarterKit.configure({
          heading: false,
          blockquote: false,
          bulletList: false,
          orderedList: false,
          codeBlock: false,
          horizontalRule: false,
          bold: false,
          italic: false,
          strike: false,
          code: false,
        }),
        Placeholder.configure({
          placeholder,
          emptyEditorClass: "is-editor-empty",
        }),
      ],
      // Deliberately empty deps: keep TipTap instance stable forever.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [],
    );

    const syncTriggers = (ed: NonNullable<ReturnType<typeof useEditor>>) => {
      const { from, empty } = ed.state.selection;
      if (!empty) {
        onMentionTriggerChangeRef.current(null);
        onSlashTriggerChangeRef.current?.(null);
        return;
      }
      const $from = ed.state.doc.resolve(from);
      const textBefore = $from.parent.textBetween(0, $from.parentOffset, "\n", "\0");
      const textAfter = $from.parent.textBetween(
        $from.parentOffset,
        $from.parent.content.size,
        "\n",
        "\0",
      );
      const mention = detectMentionTrigger(textBefore, from);
      const slash = mention
        ? null
        : detectSlashTrigger(textBefore, textAfter, from);
      onMentionTriggerChangeRef.current(mention);
      onSlashTriggerChangeRef.current?.(slash);
    };

    const editor = useEditor({
      extensions,
      content: textToTiptapDoc(initialText),
      editable: !disabled,
      immediatelyRender: true,
      editorProps: {
        attributes: {
          role: "textbox",
          "aria-multiline": "true",
          "aria-label": "Message composer",
          spellcheck: "true",
          class: "mare-tiptap-input py-0",
        },
        handleDOMEvents: {
          compositionstart: () => {
            isComposingRef.current = true;
            return false;
          },
          compositionend: () => {
            isComposingRef.current = false;
            lastCompositionEndMsRef.current = Date.now();
            return false;
          },
        },
        handleKeyDown: (view, event) => {
          // Strict CJK / Chinese IME composition guard: NEVER hijack keys while composing.
          if (
            event.isComposing ||
            event.keyCode === 229 ||
            view.composing ||
            isComposingRef.current
          ) {
            return false;
          }

          // Brief 50ms Safari/WebKit post-compositionend Enter fallback:
          // Swallow only an immediate phantom Enter from composition confirmation
          // without delaying deliberate Enter right after Chinese/CJK IME input.
          if (lastCompositionEndMsRef.current > 0) {
            const elapsed = Date.now() - lastCompositionEndMsRef.current;
            lastCompositionEndMsRef.current = 0;
            if (event.key === "Enter" && elapsed < 50) {
              return false;
            }
          }

          // Shift+Tab cycles safe permission modes (Claude Code / Claude 3P convention).
          if (
            event.key === "Tab" &&
            event.shiftKey &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.altKey
          ) {
            if (onCyclePermissionModeRef.current) {
              event.preventDefault();
              onCyclePermissionModeRef.current();
              return true;
            }
          }

          // Give active `@` mention or `/` slash command popover first dibs on arrows / Enter / Tab / Escape.
          if (onMentionKeyDownRef.current?.(event)) {
            event.preventDefault();
            return true;
          }
          if (onSlashKeyDownRef.current?.(event)) {
            event.preventDefault();
            return true;
          }

          // Prompt history browsing on ArrowUp / ArrowDown (when selection is collapsed at boundary).
          if (
            (event.key === "ArrowUp" || event.key === "ArrowDown") &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.altKey &&
            !event.shiftKey &&
            view.state.selection.empty &&
            onHistoryNavigateRef.current
          ) {
            const { from, to } = view.state.selection;
            const atStart = from <= 1 || view.endOfTextblock("up");
            const atEnd =
              to >= view.state.doc.content.size - 1 ||
              view.endOfTextblock("down");
            if (
              onHistoryNavigateRef.current(
                event.key === "ArrowUp" ? "up" : "down",
                { atStart, atEnd },
              )
            ) {
              event.preventDefault();
              return true;
            }
          }

          // Escape in an empty focused editor can stop an active turn (when no popover/approval is open).
          if (
            event.key === "Escape" &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.altKey &&
            !event.shiftKey &&
            onEscapeEmptyRef.current
          ) {
            const currentText = view.state.doc
              .textBetween(0, view.state.doc.content.size, "\n", "\0")
              .trim();
            if (currentText.length === 0 && onEscapeEmptyRef.current()) {
              event.preventDefault();
              event.stopPropagation();
              return true;
            }
          }

          if (event.key === "Enter") {
            if (event.shiftKey) {
              // Shift+Enter inserts a newline.
              return false;
            }
            if (event.metaKey || event.ctrlKey) {
              // Cmd/Ctrl+Enter triggers immediate steer when running (or normal send when idle).
              event.preventDefault();
              onSubmitRef.current({ steer: true });
              return true;
            }
            if (!event.altKey) {
              event.preventDefault();
              onSubmitRef.current({ steer: false });
              return true;
            }
          }

          return false;
        },
        handlePaste: (_view, event) => {
          const dt = event.clipboardData;
          if (!dt) return false;

          const files: File[] = [];
          if (dt.files && dt.files.length > 0) {
            for (const f of Array.from(dt.files)) {
              files.push(f);
            }
          } else if (dt.items && dt.items.length > 0) {
            for (const item of Array.from(dt.items)) {
              if (item.kind === "file") {
                const file = item.getAsFile();
                if (file) files.push(file);
              }
            }
          }

          if (files.length > 0) {
            event.preventDefault();
            onPasteFilesRef.current(files);
            return true;
          }
          return false;
        },
      },
      onUpdate: ({ editor: ed }) => {
        const text = ed.getText({ blockSeparator: "\n" });
        onTextChangeRef.current(text);
        syncTriggers(ed);
      },
      onSelectionUpdate: ({ editor: ed }) => {
        syncTriggers(ed);
      },
    });

    // Update editable flag if disabled changes.
    useEffect(() => {
      if (!editor) return;
      editor.setEditable(!disabled, false);
    }, [editor, disabled]);

    // Sync restored per-session draft ONLY when sessionId changes (never on normal typing).
    useEffect(() => {
      if (!editor) return;
      if (lastSyncedSessionRef.current === sessionId) return;
      lastSyncedSessionRef.current = sessionId;
      const current = editor.getText({ blockSeparator: "\n" });
      if (current !== initialText) {
        editor.commands.setContent(textToTiptapDoc(initialText), {
          emitUpdate: false,
        });
      }
      onMentionTriggerChangeRef.current(null);
      onSlashTriggerChangeRef.current?.(null);
    }, [editor, sessionId, initialText]);

    useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          editor?.commands.focus("end");
        },
        isFocused: () => Boolean(editor?.isFocused),
        clear: () => {
          if (!editor) return;
          editor.commands.setContent(textToTiptapDoc(""), { emitUpdate: false });
          onMentionTriggerChangeRef.current(null);
          onSlashTriggerChangeRef.current?.(null);
        },
        setText: (nextText: string) => {
          if (!editor) return;
          editor.commands.setContent(textToTiptapDoc(nextText), {
            emitUpdate: false,
          });
        },
        getText: () => {
          if (!editor) return "";
          return editor.getText({ blockSeparator: "\n" });
        },
        replaceRange: (from: number, to: number, text: string) => {
          if (!editor) return;
          editor
            .chain()
            .focus()
            .deleteRange({ from, to })
            .insertContent(text)
            .run();
        },
      }),
      [editor],
    );

    return (
      <div
        className="mare-composer-editor relative w-full"
        data-bash-mode={bashMode ? "true" : "false"}
      >
        <EditorContent editor={editor} />
      </div>
    );
  },
);
