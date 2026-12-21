"use client";

/**
 * Self-hosted PDF viewer (pdf.js, bundled — no external viewer service).
 * Renders pages lazily onto canvases, so the original layout and screenshots
 * are kept. Supports page navigation, zoom, fit-to-width, full screen,
 * in-document search (server-side page index) and ?page= deep links.
 * Loading shows a status; a failure shows the reason with Retry plus the
 * browser's own viewer / download as fallbacks.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Download, ExternalLink, Expand, Loader2, Minimize, Minus, MoveHorizontal, Plus, RotateCw, Search } from "lucide-react";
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
  // "error" carries a human-readable reason; `attempt` re-runs the load (Retry).
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [errorText, setErrorText] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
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
  //
  // Lifecycle (one owned Web Worker per load attempt):
  //  - The worker is created HERE (not by pdf.js's global worker logic), so a
  //    worker script that fails to load raises an explicit error instead of
  //    pdf.js silently switching to its main-thread "fake worker", whose
  //    failure pdf.js caches for the rest of the page session (every later
  //    viewer would then fail without a reason).
  //  - Unmount / document change / Retry destroys the loading task (cancels
  //    in-flight range requests) and terminates the worker, even when the
  //    load has not finished yet — no stale workers or late state updates.
  //  - Errors are kept (and logged) so the UI can show the reason and Retry.
  useEffect(() => {
    let cancelled = false;
    let worker: Worker | null = null;
    let pdfWorker: { destroy: () => void } | null = null;
    let task: { promise: Promise<unknown>; destroy: () => Promise<void> } | null = null;
    setStatus("loading");
    setErrorText(null);
    setDoc(null);
    const fail = (reason: string) => {
      if (cancelled) return;
      console.error(`[kb-pdf-viewer] ${reason}`);
      setErrorText(reason);
      setStatus("error");
    };
    (async () => {
      try {
        const pdfjs = await import("pdfjs-dist");
        if (cancelled) return;
        worker = new Worker("/api/knowledge-base/pdf-worker", { type: "module", name: "kb-pdf-worker" });
        const workerFailed = new Promise<never>((_, reject) => {
          worker!.addEventListener("error", (e) => { e.preventDefault(); reject(new Error(`the PDF engine could not start${e.message ? ` (${e.message})` : ""}`)); });
          worker!.addEventListener("messageerror", () => reject(new Error("the PDF engine sent an unreadable message")));
        });
        workerFailed.catch(() => undefined);
        pdfWorker = new pdfjs.PDFWorker({ port: worker as unknown as null });
        task = pdfjs.getDocument({ url: fileUrl, withCredentials: true, isEvalSupported: false, disableAutoFetch: false, worker: pdfWorker as never }) as unknown as typeof task;
        const d = (await Promise.race([task!.promise, workerFailed])) as PdfDoc;
        if (cancelled) return;
        const s: Array<{ w: number; h: number }> = [];
        for (let n = 1; n <= d.numPages; n++) {
          const vp = (await d.getPage(n)).getViewport({ scale: 1 });
          if (cancelled) return;
          s.push({ w: vp.width, h: vp.height });
        }
        setSizes(s);
        setDoc(d);
        setStatus("ready");
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const name = e instanceof Error ? e.name : "";
        fail(
          name === "MissingPDFException" || /missing pdf|404/i.test(msg) ? "the file was not found (it may have been replaced or removed)"
          : name === "InvalidPDFException" ? "the file is not a valid PDF"
          : /unexpected server response \((401|403)\)/i.test(msg) ? "your session has expired — sign in again"
          : msg || "unknown error",
        );
      }
    })();
    return () => {
      cancelled = true;
      task?.destroy().catch(() => undefined);
      pdfWorker?.destroy();
      worker?.terminate();
    };
  }, [fileUrl, attempt]);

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

  if (status === "error") {
    return (
      <div className="rounded-lg border p-6 text-sm" data-testid="kb-pdf-viewer" data-state="error">
        <div data-testid="kb-pdf-fallback" role="alert">
          <p className="font-medium">The document could not be displayed here.</p>
          <p className="mt-1 text-muted-foreground" data-testid="kb-pdf-error">Reason: {errorText}</p>
          <p className="mt-1 mb-3 text-muted-foreground">Try again, or open or download the original PDF instead.</p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="secondary" onClick={() => setAttempt((n) => n + 1)} data-testid="kb-pdf-retry"><RotateCw className="mr-2 h-4 w-4" />Retry</Button>
            <Button asChild variant="outline"><a href={fileUrl} target="_blank" rel="noopener"><ExternalLink className="mr-2 h-4 w-4" />Open in browser viewer</a></Button>
            <Button asChild><a href={downloadUrl}><Download className="mr-2 h-4 w-4" />Download PDF</a></Button>
          </div>
        </div>
      </div>
    );
  }

  const total = doc?.numPages ?? pageCount ?? 0;
  return (
    <div ref={containerRef} className={`flex flex-col rounded-lg border bg-muted/30 ${fullscreen ? "h-screen" : ""}`} data-testid="kb-pdf-viewer" data-state={status}>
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
          <div className="flex h-full flex-col items-center justify-center gap-2 text-sm text-muted-foreground" role="status" data-testid="kb-pdf-loading"><Loader2 className="h-6 w-6 animate-spin" aria-label="Loading document" />Loading document…</div>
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
