/// <reference types="vite/client" />
import { useIsDark } from "@/lib/theme";
import MonacoEditor, { loader } from "@monaco-editor/react";
import { Loader2 } from "lucide-react";
import * as monaco from "monaco-editor/editor";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";
import "monaco-editor/features/register.all";
import "monaco-editor/languages/definitions/css/register";
import "monaco-editor/languages/definitions/html/register";
import "monaco-editor/languages/definitions/markdown/register";
import "monaco-editor/languages/definitions/xml/register";
import "monaco-editor/languages/features/css/register";
import CssWorker from "monaco-editor/languages/features/css/css.worker?worker";
import "monaco-editor/languages/features/html/register";
import HtmlWorker from "monaco-editor/languages/features/html/html.worker?worker";
import "monaco-editor/languages/features/json/register";
import JsonWorker from "monaco-editor/languages/features/json/json.worker?worker";
import { useEffect } from "react";

// The panel CSP only allows same-origin scripts, so Monaco and its workers are bundled
// instead of using the loader's default CDN.
const workers: Record<string, new () => Worker> = {
  css: CssWorker,
  html: HtmlWorker,
  json: JsonWorker,
};
globalThis.MonacoEnvironment = {
  getWorker: (_moduleId, label) => new (workers[label] ?? EditorWorker)(),
};
loader.config({ monaco: monaco as never });

function configureTheme(dark: boolean) {
  const styles = getComputedStyle(document.documentElement);
  const color = (token: string) => {
    const value = styles.getPropertyValue(`--color-${token}`).trim();
    // Monaco requires full hex values; production CSS can shorten them.
    return /^#[\da-f]{3,4}$/i.test(value)
      ? `#${value
          .slice(1)
          .split("")
          .map((digit) => digit + digit)
          .join("")}`
      : value;
  };
  monaco.editor.defineTheme("hanori", {
    base: dark ? "vs-dark" : "vs",
    inherit: true,
    rules: [
      { token: "comment", foreground: color("muted-foreground").slice(1) },
      { token: "string", foreground: color("lilac-foreground").slice(1) },
      { token: "number", foreground: color("primary").slice(1) },
      { token: "keyword", foreground: color("primary").slice(1) },
    ],
    colors: {
      "editor.background": color("card"),
      "editor.foreground": color("foreground"),
      "editorCursor.foreground": color("primary"),
      "editor.selectionBackground": color("accent"),
      "editor.inactiveSelectionBackground": color("surface-subtle"),
      "editor.lineHighlightBackground": color("surface-subtle"),
      "editorLineNumber.foreground": color("muted-foreground"),
      "editorLineNumber.activeForeground": color("primary"),
      "editorWidget.background": color("card"),
      "editorWidget.border": color("border"),
      "editorSuggestWidget.selectedBackground": color("accent"),
      "editorSuggestWidget.highlightForeground": color("primary"),
      focusBorder: color("primary"),
    },
  });
}

/**
 * Uncontrolled: remount it to show other text. Passing the text back on every change lets a
 * late render overwrite newer keystrokes.
 */
export default function CodeEditor({
  language,
  initialValue,
  onChange,
}: {
  language: string;
  initialValue: string;
  onChange: (value: string) => void;
}) {
  const dark = useIsDark();
  useEffect(() => configureTheme(dark), [dark]);

  return (
    <MonacoEditor
      height="100%"
      language={language}
      defaultValue={initialValue}
      onChange={(next) => onChange(next ?? "")}
      theme="hanori"
      loading={<Loader2 className="text-muted-foreground h-4 w-4 animate-spin" />}
      beforeMount={() => configureTheme(dark)}
      options={{
        automaticLayout: true,
        minimap: { enabled: false },
        wordWrap: "on",
        lineNumbers: "on",
        fontSize: 14,
        tabSize: 2,
        scrollBeyondLastLine: false,
        padding: { top: 8 },
      }}
    />
  );
}
