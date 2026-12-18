"use client";

/**
 * Rich-text editor for Articles / FAQ answers (TipTap). Output HTML is
 * re-sanitized server-side on every save; images may only reference files
 * uploaded through the item's authenticated asset route.
 */
import { useRef, useState } from "react";
import { EditorContent, useEditor, type Editor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Image from "@tiptap/extension-image";
import { Table, TableCell, TableHeader, TableRow } from "@tiptap/extension-table";
import { Bold, Code, Heading2, Heading3, ImagePlus, Italic, Link2, List, ListOrdered, Loader2, Minus, Quote, Redo2, Table as TableIcon, Undo2 } from "lucide-react";
import { toast } from "sonner";

type UploadResult = { fileId: string; url: string; kind: string; originalFilename: string };

export function KbRichEditor({ value, onChange, onUpload, uploadHint, ariaLabel = "Content" }: {
  value: string;
  onChange: (html: string) => void;
  /** Uploads a file to the item; undefined = uploads unavailable (e.g. item not saved yet). */
  onUpload?: (file: File) => Promise<UploadResult>;
  uploadHint?: string;
  ariaLabel?: string;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const editor = useEditor({
    immediatelyRender: false,
    extensions: [
      StarterKit.configure({ heading: { levels: [2, 3, 4] }, link: { openOnClick: false, autolink: true, protocols: ["http", "https", "mailto"] } }),
      Image.configure({ inline: false }),
      Table.configure({ resizable: false }),
      TableRow, TableHeader, TableCell,
    ],
    content: value || "",
    editorProps: { attributes: { class: "kb-prose min-h-[260px] px-4 py-3 focus:outline-none", "aria-label": ariaLabel, role: "textbox", "aria-multiline": "true" } },
    onUpdate: ({ editor }) => onChange(editor.isEmpty ? "" : editor.getHTML()),
  });

  const upload = async (file: File) => {
    if (!onUpload || !editor) return;
    setUploading(true);
    try {
      const r = await onUpload(file);
      if (r.kind === "image") editor.chain().focus().setImage({ src: r.url, alt: file.name }).run();
      else editor.chain().focus().insertContent(`<a href="${r.url}?download=1">${r.originalFilename.replace(/[<>&"]/g, "")}</a> `).run();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setUploading(false);
      if (fileInput.current) fileInput.current.value = "";
    }
  };

  return (
    <div className="rounded-md border bg-background" data-testid="kb-rich-editor">
      <Toolbar editor={editor} uploading={uploading} canUpload={!!onUpload} uploadHint={uploadHint} onPick={() => fileInput.current?.click()} />
      <input ref={fileInput} type="file" className="hidden" accept="image/png,image/jpeg,image/gif,image/webp,application/pdf" onChange={(e) => { const f = e.target.files?.[0]; if (f) upload(f); }} />
      <EditorContent editor={editor} />
    </div>
  );
}

function Toolbar({ editor, uploading, canUpload, uploadHint, onPick }: { editor: Editor | null; uploading: boolean; canUpload: boolean; uploadHint?: string; onPick: () => void }) {
  if (!editor) return <div className="h-10 border-b" />;
  const btn = (label: string, icon: React.ReactNode, run: () => void, active = false, disabled = false) => (
    <button type="button" aria-label={label} title={label} aria-pressed={active} disabled={disabled} onClick={run}
      className={`rounded p-1.5 hover:bg-muted disabled:opacity-40 ${active ? "bg-muted text-primary" : ""}`}>{icon}</button>
  );
  const c = () => editor.chain().focus();
  const setLink = () => {
    const prev = editor.getAttributes("link").href as string | undefined;
    const url = window.prompt("Link URL (https://…)", prev ?? "https://");
    if (url === null) return;
    if (!url.trim()) c().extendMarkRange("link").unsetLink().run();
    else c().extendMarkRange("link").setLink({ href: url.trim() }).run();
  };
  const i = "h-4 w-4";
  return (
    <div className="flex flex-wrap items-center gap-0.5 border-b p-1" role="toolbar" aria-label="Formatting">
      {btn("Heading", <Heading2 className={i} />, () => c().toggleHeading({ level: 2 }).run(), editor.isActive("heading", { level: 2 }))}
      {btn("Subheading", <Heading3 className={i} />, () => c().toggleHeading({ level: 3 }).run(), editor.isActive("heading", { level: 3 }))}
      {btn("Bold", <Bold className={i} />, () => c().toggleBold().run(), editor.isActive("bold"))}
      {btn("Italic", <Italic className={i} />, () => c().toggleItalic().run(), editor.isActive("italic"))}
      {btn("Bulleted list", <List className={i} />, () => c().toggleBulletList().run(), editor.isActive("bulletList"))}
      {btn("Numbered list", <ListOrdered className={i} />, () => c().toggleOrderedList().run(), editor.isActive("orderedList"))}
      {btn("Quote", <Quote className={i} />, () => c().toggleBlockquote().run(), editor.isActive("blockquote"))}
      {btn("Code block", <Code className={i} />, () => c().toggleCodeBlock().run(), editor.isActive("codeBlock"))}
      {btn("Link", <Link2 className={i} />, setLink, editor.isActive("link"))}
      {btn("Insert table", <TableIcon className={i} />, () => c().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run())}
      {editor.isActive("table") && (
        <>
          <button type="button" className="rounded px-1.5 py-1 text-xs hover:bg-muted" onClick={() => c().addRowAfter().run()}>+ Row</button>
          <button type="button" className="rounded px-1.5 py-1 text-xs hover:bg-muted" onClick={() => c().addColumnAfter().run()}>+ Col</button>
          <button type="button" className="rounded px-1.5 py-1 text-xs hover:bg-muted" onClick={() => c().deleteRow().run()}>− Row</button>
          <button type="button" className="rounded px-1.5 py-1 text-xs hover:bg-muted" onClick={() => c().deleteColumn().run()}>− Col</button>
          <button type="button" className="rounded px-1.5 py-1 text-xs hover:bg-muted" onClick={() => c().deleteTable().run()}>Delete table</button>
        </>
      )}
      {btn("Horizontal line", <Minus className={i} />, () => c().setHorizontalRule().run())}
      {btn(canUpload ? "Insert image or attachment" : uploadHint ?? "Uploads unavailable", uploading ? <Loader2 className={`${i} animate-spin`} /> : <ImagePlus className={i} />, onPick, false, !canUpload || uploading)}
      <span className="mx-1 h-5 w-px bg-border" aria-hidden />
      {btn("Undo", <Undo2 className={i} />, () => c().undo().run(), false, !editor.can().undo())}
      {btn("Redo", <Redo2 className={i} />, () => c().redo().run(), false, !editor.can().redo())}
      {!canUpload && uploadHint && <span className="ml-2 text-xs text-muted-foreground">{uploadHint}</span>}
    </div>
  );
}
