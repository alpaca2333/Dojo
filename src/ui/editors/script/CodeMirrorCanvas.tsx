import { useEffect, useRef, useSyncExternalStore } from 'react';
import { Compartment, EditorState } from '@codemirror/state';
import {
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  drawSelection,
  dropCursor,
  rectangularSelection,
} from '@codemirror/view';
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from '@codemirror/commands';
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  HighlightStyle,
  indentOnInput,
  syntaxHighlighting,
} from '@codemirror/language';
import { javascript, javascriptLanguage } from '@codemirror/lang-javascript';
import { search, searchKeymap, highlightSelectionMatches } from '@codemirror/search';
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
} from '@codemirror/autocomplete';
import {
  Diagnostic,
  lintGutter,
  setDiagnostics,
} from '@codemirror/lint';
import { tags } from '@lezer/highlight';
import { weslLanguage } from './weslLanguage';
import type { ScriptDiagnostic } from '../../../engine/assets/DojoAssetManager';
import { editorPreferences } from '../../../engine/settings/EditorPreferencesStore';

export interface CodeMirrorCanvasProps {
  fileKey: string;
  language?: 'typescript' | 'json' | 'wesl' | 'plain';
  value: string;
  readOnly: boolean;
  diagnostics: readonly ScriptDiagnostic[];
  jumpToLine?: { line: number; seq: number } | null;
  onChange: (nextValue: string) => void;
  onSave: () => void;
}

const dojoEditorTheme = EditorView.theme(
  {
    '&': {
      height: '100%',
      backgroundColor: '#101012',
      color: '#ececef',
      fontFamily: 'var(--font-mono)',
      fontSize: 'var(--dojo-code-font-size)',
    },
    '.cm-scroller': {
      overflow: 'auto',
      fontFamily: 'inherit',
      lineHeight: '18px',
    },
    '.cm-content': {
      caretColor: '#2f81f7',
      padding: '10px 0 28px',
    },
    '.cm-cursor, .cm-dropCursor': {
      borderLeftColor: '#2f81f7',
      borderLeftWidth: '2px',
    },
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection':
      {
        backgroundColor: 'rgba(47, 129, 247, 0.28)',
      },
    '.cm-activeLine': {
      backgroundColor: 'rgba(255, 255, 255, 0.03)',
    },
    '.cm-activeLineGutter': {
      backgroundColor: '#1c1c21',
      color: '#ececef',
    },
    '.cm-gutters': {
      backgroundColor: '#131315',
      color: '#686872',
      borderRight: 'none',
      paddingRight: '4px',
    },
    '.cm-lineNumbers .cm-gutterElement': {
      padding: '0 8px 0 10px',
      minWidth: '34px',
      fontVariantNumeric: 'tabular-nums',
    },
    '.cm-foldGutter .cm-gutterElement': {
      padding: '0 4px',
      color: '#686872',
    },
    '.cm-matchingBracket': {
      backgroundColor: 'rgba(47, 129, 247, 0.24)',
      color: '#ffffff',
      outline: 'none',
    },
    '.cm-panels': {
      backgroundColor: '#18181b',
      color: '#ececef',
    },
    '.cm-searchMatch': {
      backgroundColor: 'rgba(255, 122, 26, 0.25)',
    },
    '.cm-searchMatch.cm-searchMatch-selected': {
      backgroundColor: 'rgba(255, 122, 26, 0.5)',
    },
    '.cm-tooltip': {
      backgroundColor: '#202024',
      color: '#ececef',
      border: 'none',
      boxShadow: '0 8px 24px rgba(0, 0, 0, 0.45)',
      borderRadius: '4px',
    },
    '.cm-tooltip-autocomplete > ul > li[aria-selected]': {
      backgroundColor: 'rgba(47, 129, 247, 0.3)',
      color: '#ffffff',
    },
  },
  { dark: true },
);

const dojoHighlightStyle = HighlightStyle.define([
  { tag: tags.keyword, color: '#79b8ff' },
  { tag: [tags.controlKeyword, tags.moduleKeyword], color: '#c792ea' },
  { tag: [tags.typeName, tags.className], color: '#ffcb6b' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: '#82aaff' },
  { tag: [tags.string, tags.special(tags.string)], color: '#a5e075' },
  { tag: [tags.number, tags.bool, tags.null], color: '#ff9e64' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: '#6b7280', fontStyle: 'italic' },
  { tag: [tags.propertyName], color: '#e2e8f0' },
  { tag: [tags.operator, tags.punctuation], color: '#9e9ea7' },
  { tag: [tags.variableName], color: '#ececef' },
]);

function mapDiagnosticsToCm(
  state: EditorState,
  diags: readonly ScriptDiagnostic[],
): Diagnostic[] {
  const out: Diagnostic[] = [];
  const doc = state.doc;
  const maxLine = doc.lines;
  for (const d of diags) {
    const startLineNum = Math.max(1, Math.min(maxLine, d.line));
    const endLineNum = Math.max(startLineNum, Math.min(maxLine, d.endLine));
    const startLine = doc.line(startLineNum);
    const endLine = doc.line(endLineNum);
    const from = Math.min(
      startLine.to,
      startLine.from + Math.max(0, d.column - 1),
    );
    const rawTo = Math.min(
      endLine.to,
      endLine.from + Math.max(0, d.endColumn - 1),
    );
    const to = Math.max(from, rawTo);
    out.push({
      from,
      to,
      severity: d.severity,
      message: `TS${d.code}: ${d.message}`,
    });
  }
  return out;
}

export default function CodeMirrorCanvas({
  fileKey,
  language = 'typescript',
  value,
  readOnly,
  diagnostics,
  jumpToLine,
  onChange,
  onSave,
}: CodeMirrorCanvasProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const readOnlyCompRef = useRef(new Compartment());
  const editorPrefsCompRef = useRef(new Compartment());
  const prefs = useSyncExternalStore(editorPreferences.subscribe, editorPreferences.get);
  const statesByFileRef = useRef<Map<string, EditorState>>(new Map());
  const activeFileKeyRef = useRef<string>(fileKey);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const suppressChangeRef = useRef(false);

  const createStateForFile = (docText: string, isReadOnly: boolean) =>
    EditorState.create({
      doc: docText,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        history(),
        foldGutter(),
        drawSelection(),
        dropCursor(),
        EditorState.allowMultipleSelections.of(true),
        indentOnInput(),
        bracketMatching(),
        closeBrackets(),
        autocompletion(),
        rectangularSelection(),
        highlightSelectionMatches(),
        search({ top: true }),
        lintGutter(),
        language === 'typescript' ? javascript({ typescript: true }) : [],
        language === 'wesl' ? [weslLanguage, EditorView.lineWrapping] : [],
        // Highlight JSON as a single object expression. Strict validation belongs to the asset parser.
        language === 'json' ? [javascriptLanguage.configure({ top: 'SingleExpression' }), EditorView.lineWrapping] : [],
        dojoEditorTheme,
        syntaxHighlighting(dojoHighlightStyle),
        editorPrefsCompRef.current.of([
          EditorState.tabSize.of(prefs.codeTabSize),
          prefs.codeWordWrap ? EditorView.lineWrapping : [],
        ]),
        readOnlyCompRef.current.of([
          EditorState.readOnly.of(isReadOnly),
          EditorView.editable.of(!isReadOnly),
        ]),
        keymap.of([
          {
            key: 'Mod-s',
            preventDefault: true,
            run: () => {
              onSaveRef.current();
              return true;
            },
          },
          indentWithTab,
          ...closeBracketsKeymap,
          ...defaultKeymap,
          ...searchKeymap,
          ...historyKeymap,
          ...foldKeymap,
          ...completionKeymap,
        ]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !suppressChangeRef.current) {
            onChangeRef.current(update.state.doc.toString());
          }
        }),
      ],
    });

  // Mount CodeMirror instance once
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const initialState = createStateForFile(value, readOnly);
    statesByFileRef.current.set(fileKey, initialState);
    activeFileKeyRef.current = fileKey;

    const view = new EditorView({ state: initialState, parent: host });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
      statesByFileRef.current.clear();
    };
    // Intentionally mounted once per tab lifecycle
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Swap per-file EditorState cleanly when switching open script tabs (preserves undo history & cursor)
  useEffect(() => {
    const view = viewRef.current;
    if (!view || activeFileKeyRef.current === fileKey) return;
    statesByFileRef.current.set(activeFileKeyRef.current, view.state);
    activeFileKeyRef.current = fileKey;

    const cached = statesByFileRef.current.get(fileKey);
    const nextState = cached ?? createStateForFile(value, readOnly);
    if (!cached) {
      statesByFileRef.current.set(fileKey, nextState);
    }
    suppressChangeRef.current = true;
    view.setState(nextState);
    suppressChangeRef.current = false;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileKey]);

  // Sync external document reloads without destroying undo history unnecessarily
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current === value) return;
    suppressChangeRef.current = true;
    view.dispatch({
      changes: { from: 0, to: current.length, insert: value },
    });
    suppressChangeRef.current = false;
  }, [value, fileKey]);

  // Toggle readOnly cleanly
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: readOnlyCompRef.current.reconfigure([
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
      ]),
    });
  }, [readOnly, fileKey]);

  // Apply live Code Editor preferences (tab size & word wrap)
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: editorPrefsCompRef.current.reconfigure([
        EditorState.tabSize.of(prefs.codeTabSize),
        prefs.codeWordWrap ? EditorView.lineWrapping : [],
      ]),
    });
  }, [prefs.codeTabSize, prefs.codeWordWrap, fileKey]);

  // Apply TypeScript diagnostics squiggles
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const mapped = mapDiagnosticsToCm(view.state, diagnostics);
    view.dispatch(setDiagnostics(view.state, mapped));
  }, [diagnostics, fileKey]);

  // Jump to requested line
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !jumpToLine || jumpToLine.line <= 0) return;
    const lineNum = Math.max(1, Math.min(view.state.doc.lines, jumpToLine.line));
    const lineInfo = view.state.doc.line(lineNum);
    view.dispatch({
      selection: { anchor: lineInfo.from, head: lineInfo.to },
      scrollIntoView: true,
    });
    view.focus();
  }, [jumpToLine, fileKey]);

  return (
    <div
      ref={hostRef}
      style={{
        width: '100%',
        height: '100%',
        overflow: 'hidden',
        background: 'var(--gray-sunken)',
      }}
    />
  );
}
