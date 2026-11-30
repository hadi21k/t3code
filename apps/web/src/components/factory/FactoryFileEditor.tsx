import type { FileContents } from "@pierre/diffs";
import { Editor, type EditorFactory, type EditorOptions, type Marker } from "@pierre/diffs/edit";
import { EditProvider, File, Virtualizer } from "@pierre/diffs/react";
import type { FactoryDefinitionProblem } from "@t3tools/contracts";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";

import { useTheme } from "~/hooks/useTheme";
import { resolveDiffThemeName } from "~/lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";
import { isMacPlatform } from "~/lib/utils";

import { DiffWorkerPoolProvider } from "../DiffWorkerPoolProvider";
import { projectFileCacheKey } from "../files/fileContentRevision";
import { useEditableAfterHighlight } from "../files/useEditableAfterHighlight";

type SetupFileEditor = Editor<"file", undefined, undefined>;
const createEditor: EditorFactory<undefined, undefined> = (editorType, options, editStateKey) =>
  new Editor(editorType, options, editStateKey);

/** A problem that names a line of this file, as a squiggle under that line. */
const markersOf = (
  path: string,
  problems: ReadonlyArray<FactoryDefinitionProblem>,
): Array<Marker> =>
  problems.flatMap((problem) =>
    problem.line === undefined || problem.file !== path
      ? []
      : [
          {
            start: { line: problem.line - 1, character: 0 },
            end: { line: problem.line - 1, character: Number.MAX_SAFE_INTEGER },
            severity: problem.severity,
            message: problem.message,
            source: "factory",
          },
        ],
  );

/**
 * One setup file in the editor the workflow definitions use. It starts from `text` when mounted
 * and reports each edit; the parent keys it by file so another file starts fresh.
 */
type FactoryFileEditorProps = {
  /** Keeps the shared highlight cache apart from other projects' files of the same path. */
  readonly scope: string;
  readonly path: string;
  readonly text: string;
  readonly readOnly: boolean;
  /** Unsaved edits stay editable while the page is briefly read-only, so they are never lost. */
  readonly dirty: boolean;
  readonly problems: ReadonlyArray<FactoryDefinitionProblem>;
  readonly onChange: (text: string) => void;
  readonly onSave: () => void;
};

export default function FactoryFileEditor(props: FactoryFileEditorProps) {
  return (
    <DiffWorkerPoolProvider>
      <Surface {...props} />
    </DiffWorkerPoolProvider>
  );
}

function Surface({
  scope,
  path,
  text,
  readOnly,
  dirty,
  problems,
  onChange,
  onSave,
}: FactoryFileEditorProps) {
  const { resolvedTheme } = useTheme();
  const [shown] = useState<FileContents>(() => ({
    name: path,
    contents: text,
    cacheKey: `factory-setup:${projectFileCacheKey(scope, path, text)}`,
  }));
  const { ready: editable, onPostRender } = useEditableAfterHighlight(shown);
  const editorRef = useRef<SetupFileEditor | null>(null);
  const markers = markersOf(path, problems);
  const markersKey = JSON.stringify(markers);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the editor draws markers itself and takes them only through its own method
  useEffect(() => {
    editorRef.current?.setMarkers(JSON.parse(markersKey) as Array<Marker>);
  }, [markersKey]);

  const editorOptions: EditorOptions<"file", undefined, undefined> = {
    onAttach: (editor) => {
      editorRef.current = editor;
      editor.setMarkers(markers);
    },
    onComplete: () => {
      editorRef.current = null;
    },
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const mac = isMacPlatform(navigator.platform);
    if (event.key.toLowerCase() !== "s" || !(mac ? event.metaKey : event.ctrlKey)) return;
    event.preventDefault();
    onSave();
  };

  return (
    <div
      className="flex h-96 min-h-0 flex-col overflow-hidden rounded-lg border"
      onKeyDown={onKeyDown}
    >
      <EditProvider createEditor={createEditor}>
        <Virtualizer
          className="min-h-0 flex-1 overflow-auto"
          config={{ overscrollSize: 600, intersectionObserverMargin: 1200 }}
        >
          <File
            file={shown}
            edit={editable && (!readOnly || dirty)}
            editorOptions={editorOptions}
            onEditChange={({ file }) => onChange(file.contents)}
            options={{
              disableFileHeader: true,
              overflow: "scroll",
              theme: resolveDiffThemeName(resolvedTheme),
              preferredHighlighter: PREFERRED_HIGHLIGHTER,
              themeType: resolvedTheme,
              onPostRender: (_container, instance, phase) => onPostRender(instance.file, phase),
            }}
            className="min-h-full"
          />
        </Virtualizer>
      </EditProvider>
    </div>
  );
}
