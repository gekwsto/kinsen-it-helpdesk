"use client";

/**
 * Self-hosted PDF viewer (pdf.js, bundled — no external viewer service).
 * Renders pages lazily onto canvases, so the original layout and screenshots
 * are kept. Supports page navigation, zoom, fit-to-width, full screen,
 * in-document search (server-side page index) and ?page= deep links.
 * If pdf.js cannot load, falls back to the browser's own viewer / download.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Download, ExternalLink, Expand, Loader2, Minimize, Minus, MoveHorizontal, Plus, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { KbSnippetText, kbFetch, type KbSnippet } from "@/components/knowledge-base/kb-shared";

type PdfDoc = { numPages: number; getPage: (n: number) => Promise<PdfPage>; destroy: () => Promise<void> };
type PdfPage = {
  getViewport: (o: { scale: number }) => { width: number; height: number };
  render: (o: { canvasContext: CanvasRenderingContext2D; viewport: unknown; canvas: HTMLCanvasElement }) => { promise: Promise<void>; cancel: () => void };
};

const MIN_SCALE = 0.4;
const MAX_SCALE = 4;

export function KbPdfViewer({ itemId, fileUrl, initialPage, pageCount }: { itemId: string; fileUrl: string; initialPage?: number; pageCount: number | null }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [doc, setDoc] = useState<PdfDoc | null>(null);
  const [failed, setFailed] = useState(false);
  const [sizes, setSizes] = useState<Array<{ w: number; h: number }>>([]);
  const [scale, setScale] = useState<number | "fit">("fit");
  const [width, setWidth] = useState(0);
  const [current, setCurrent] = useState(initialPage ?? 1);
  const [pageInput, setPageInput] = useState(String(initialPage ?? 1));
  const [fullscreen, setFullscreen] = useState(false);
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<Array<{ pageNumber: number; snippet: KbSnippet | null }> | null>(null);
  const [searching, setSearching] = useState(false);
  const initialJumpDone = useRef(false);

  // Load the document.
  useEffect(() => {
    let cancelled = false;
    let loaded: PdfDoc | null = null;
    (async () => {
      try {
        const pdfjs = await import("pdfjs-dist");
        pdfjs.GlobalWorkerOptions.workerSrc = "/api/knowledge-base/pdf-worker";
        const task = pdfjs.getDocument({ url: fileUrl, withCredentials: true, isEvalSupported: false, disableAutoFetch: false });
        const d = (await task.promise) as unknown as PdfDoc;
        if (cancelled) { await d.destroy(); return; }
        loaded = d;
        const s: Array<{ w: number; h: number }> = [];
        for (let n = 1; n <= d.numPages; n++) {
          const vp = (await d.getPage(n)).getViewport({ scale: 1 });
          s.push({ w: vp.width, h: vp.height });
        }
        if (cancelled) return;
        setSizes(s);
        setDoc(d);
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => { cancelled = true; loaded?.destroy().catch(() => undefined); };
  }, [fileUrl]);

  // Track available width for fit-to-width.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, [doc]);

  const maxW = sizes.length ? Math.max(...sizes.map((s) => s.w)) : 600;
  const effScale = scale === "fit" ? Math.max(MIN_SCALE, Math.min(MAX_SCALE, (width - 24) / maxW)) : scale;

  const goTo = useCallback((n: number, smooth = true) => {
    if (!doc) return;
    const p = Math.max(1, Math.min(doc.numPages, n));
    const el = scrollRef.current?.querySelector<HTMLElement>(`[data-page="${p}"]`);
    el?.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" });
    setCurrent(p);
    setPageInput(String(p));
  }, [doc]);

  // Deep link to ?page=N once the layout exists.
  useEffect(() => {
    if (doc && width && !initialJumpDone.current && initialPage && initialPage > 1) {
      initialJumpDone.current = true;
      requestAnimationFrame(() => goTo(initialPage, false));
    }
  }, [doc, width, initialPage, goTo]);

  // Current page from scroll position.
  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const mid = el.scrollTop + el.clientHeight / 3;
    const pages = el.querySelectorAll<HTMLElement>("[data-page]");
    for (const p of pages) {
      if (p.offsetTop + p.offsetHeight > mid) {
        const n = Number(p.dataset.page);
        if (n !== current) { setCurrent(n); setPageInput(String(n)); }
        break;
      }
    }
  };

  // Full screen.
  useEffect(() => {
    const h = () => setFullscreen(document.fullscreenElement === containerRef.current);
    document.addEventListener("fullscreenchange", h);
    return () => document.removeEventListener("fullscreenchange", h);
  }, []);
  const toggleFullscreen = () => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => undefined);
    else containerRef.current?.requestFullscreen?.().catch(() => undefined);
  };

  const zoom = (dir: 1 | -1) => setScale(Math.max(MIN_SCALE, Math.min(MAX_SCALE, Math.round((effScale + dir * 0.2) * 10) / 10)));

  const runSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!q.trim()) { setHits(null); return; }
    setSearching(true);
    try {
      const r = await kbFetch<{ hits: Array<{ pageNumber: number; snippet: KbSnippet | null }> }>(`/api/knowledge-base/items/${itemId}/search?q=${encodeURIComponent(q.trim())}`);
      setHits(r.hits);
      if (r.hits[0]) goTo(r.hits[0].pageNumber);
    } catch {
      setHits([]);
    } finally {
      setSearching(false);
    }
  };

  const downloadUrl = `${fileUrl}?download=1`;

  if (failed) {
    return (
      <div className="rounded-lg border p-6 text-sm" data-testid="kb-pdf-fallback">
        <p className="mb-3">The embedded viewer could not be loaded in this browser.</p>
        <div className="flex flex-wrap gap-2">
          <Button asChild variant="outline"><a href={fileUrl} target="_blank" rel="noopener"><ExternalLink className="mr-2 h-4 w-4" />Open in browser viewer</a></Button>
          <Button asChild><a href={downloadUrl}><Download className="mr-2 h-4 w-4" />Download PDF</a></Button>
        </div>
      </div>
    );
  }

  const total = doc?.numPages ?? pageCount ?? 0;
  return (
    <div ref={containerRef} className={`flex flex-col rounded-lg border bg-muted/30 ${fullscreen ? "h-screen" : ""}`} data-testid="kb-pdf-viewer">
      <div className="flex flex-wrap items-center gap-1 border-b bg-background p-2">
        <Button variant="ghost" size="icon" aria-label="Previous page" disabled={!doc || current <= 1} onClick={() => goTo(current - 1)}><ChevronLeft className="h-4 w-4" /></Button>
        <form onSubmit={(e) => { e.preventDefault(); goTo(Number(pageInput) || 1); }} className="flex items-center gap-1 text-sm">
          <Input aria-label="Page number" className="h-8 w-14 text-center" value={pageInput} onChange={(e) => setPageInput(e.target.value.replace(/\D/g, ""))} inputMode="numeric" />
          <span className="text-muted-foreground" data-testid="kb-pdf-total">/ {total}</span>
        </form>
        <Button variant="ghost" size="icon" aria-label="Next page" disabled={!doc || current >= total} onClick={() => goTo(current + 1)}><ChevronRight className="h-4 w-4" /></Button>
        <span className="mx-1 h-6 w-px bg-border" aria-hidden />
        <Button variant="ghost" size="icon" aria-label="Zoom out" disabled={!doc} onClick={() => zoom(-1)}><Minus className="h-4 w-4" /></Button>
        <span className="w-12 text-center text-xs tabular-nums text-muted-foreground" data-testid="kb-pdf-zoom">{Math.round(effScale * 100)}%</span>
        <Button variant="ghost" size="icon" aria-label="Zoom in" disabled={!doc} onClick={() => zoom(1)}><Plus className="h-4 w-4" /></Button>
        <Button variant={scale === "fit" ? "secondary" : "ghost"} size="sm" aria-label="Fit to width" disabled={!doc} onClick={() => setScale("fit")}><MoveHorizontal className="h-4 w-4 sm:mr-1" /><span className="hidden sm:inline">Fit width</span></Button>
        <Button variant="ghost" size="icon" aria-label={fullscreen ? "Exit full screen" : "Full screen"} onClick={toggleFullscreen}>{fullscreen ? <Minimize className="h-4 w-4" /> : <Expand className="h-4 w-4" />}</Button>
        <div className="ml-auto flex items-center gap-1">
          <form onSubmit={runSearch} className="flex items-center gap-1" role="search">
            <Input aria-label="Search in this document" placeholder="Search in document" className="h-8 w-36 sm:w-48" value={q} onChange={(e) => setQ(e.target.value)} maxLength={200} />
            <Button type="submit" variant="ghost" size="icon" aria-label="Search in document" disabled={searching}>{searching ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}</Button>
          </form>
          <Button asChild variant="ghost" size="icon" aria-label="Download PDF"><a href={downloadUrl}><Download className="h-4 w-4" /></a></Button>
        </div>
      </div>
      {hits && (
        <div className="max-h-40 overflow-y-auto border-b bg-background px-3 py-2 text-sm" data-testid="kb-pdf-hits">
          {hits.length === 0 ? <p className="text-muted-foreground">No matches in this document’s text. (Text that appears only inside screenshots is not searchable.)</p> : (
            <ul className="space-y-1">
              {hits.map((h) => (
                <li key={h.pageNumber}>
                  <button type="button" className="text-left hover:underline" onClick={() => goTo(h.pageNumber)}>
                    <span className="font-medium">Page {h.pageNumber}</span>{h.snippet && <> — <KbSnippetText snippet={h.snippet} /></>}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <div ref={scrollRef} onScroll={onScroll} className={`relative overflow-auto p-3 ${fullscreen ? "flex-1" : "h-[75vh] min-h-[420px]"}`}>
        {!doc ? (
          <div className="flex h-full items-center justify-center"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" aria-label="Loading document" /></div>
        ) : (
          <div className="mx-auto flex w-max flex-col items-center gap-3">
            {sizes.map((s, i) => <PdfPageCanvas key={i} doc={doc} n={i + 1} w={s.w * effScale} h={s.h * effScale} scale={effScale} root={scrollRef} />)}
          </div>
        )}
      </div>
    </div>
  );
}

function PdfPageCanvas({ doc, n, w, h, scale, root }: { doc: PdfDoc; n: number; w: number; h: number; scale: number; root: React.RefObject<HTMLDivElement | null> }) {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => setVisible(e.isIntersecting), { root: root.current, rootMargin: "800px 0px" });
    io.observe(el);
    return () => io.disconnect();
  }, [root]);

  useEffect(() => {
    if (!visible || !canvas.current) return;
    let task: { promise: Promise<void>; cancel: () => void } | null = null;
    let cancelled = false;
    (async () => {
      const page = await doc.getPage(n);
      if (cancelled || !canvas.current) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const vp = page.getViewport({ scale: scale * dpr });
      const c = canvas.current;
      c.width = Math.floor(vp.width);
      c.height = Math.floor(vp.height);
      const ctx = c.getContext("2d");
      if (!ctx) return;
      task = page.render({ canvasContext: ctx, viewport: vp, canvas: c });
      await task.promise.catch(() => undefined);
    })();
    return () => { cancelled = true; task?.cancel(); };
  }, [visible, doc, n, scale]);

  return (
    <div ref={wrap} data-page={n} className="relative bg-white shadow" style={{ width: w, height: h }}>
      <canvas ref={canvas} style={{ width: w, height: h }} aria-label={`Page ${n}`} role="img" />
    </div>
  );
}
