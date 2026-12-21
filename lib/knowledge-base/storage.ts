/**
 * Knowledge Base file storage — a thin layer over the SHARED durable
 * attachment writer (lib/attachment-storage-service.ts): every file goes
 * through writeAttachmentFile (storage-mount verification, write → read-back
 * hash verification → exclusive hard-link publish; never overwrites).
 *
 * Layout (all under the existing persistent UPLOAD_DIR volume, never under
 * public/):
 *   <UPLOAD_DIR>/knowledge-base/files/<yyyy-mm>/<uuid>.<ext>   immutable item files
 *   <UPLOAD_DIR>/knowledge-base/imports/<runId>.zip             import archives (deleted when the run finishes)
 * Paths are generated server-side only; the original filename is stored
 * separately in the database (KnowledgeBaseFile.originalFilename).
 *
 * Consistency strategy (file first, row second): a file is written and
 * verified BEFORE the database row that references it is created. A failed
 * write therefore never produces a visible record; a database failure after
 * a successful write leaves at most an unreferenced file, which
 * findOrphanKbFiles() reports for operator cleanup. Rows are never pointed
 * at a different file and files are never rewritten.
 */
import "server-only";
import fs from "fs/promises";
import { createReadStream, createWriteStream } from "fs";
import path from "path";
import { createHash, randomBytes, randomUUID } from "crypto";
import { UPLOAD_DIR, resolvesInsideDir, buildContentDispositionHeader } from "@/lib/attachment-policy";
import { writeAttachmentFile, verifyAttachmentStorage } from "@/lib/attachment-storage-service";

export function kbRootDir(): string {
  return path.join(process.env.UPLOAD_DIR || UPLOAD_DIR, "knowledge-base");
}

const SAFE_REL = /^(files|imports)\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)?$/;

/** Absolute path for a stored relative path — refuses anything that could escape the Knowledge Base directory. */
export function resolveKbPath(storedPath: string): string | null {
  if (!SAFE_REL.test(storedPath) || storedPath.includes("..")) return null;
  const abs = path.join(kbRootDir(), storedPath);
  return resolvesInsideDir(abs, kbRootDir()) ? abs : null;
}

const EXT_BY_MIME: Record<string, string> = {
  "application/pdf": "pdf",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

export type KbStoredFile = { storedPath: string; sha256: string; sizeBytes: number };

export class KbStorageError extends Error {
  constructor(message: string, readonly statusCode: number) {
    super(message);
  }
}

/** Writes NEW immutable bytes and returns their server-generated relative path. */
export async function storeKbFile(buffer: Buffer, mimeType: string): Promise<KbStoredFile> {
  const month = new Date().toISOString().slice(0, 7);
  const ext = EXT_BY_MIME[mimeType] ?? "bin";
  const filename = `${randomUUID()}.${ext}`;
  const rel = `files/${month}/${filename}`;
  const dir = path.join(kbRootDir(), "files", month);
  const res = await writeAttachmentFile(buffer, dir, filename);
  if (!res.ok) throw new KbStorageError(res.reason, res.statusCode);
  return { storedPath: rel, sha256: res.sha256, sizeBytes: res.size };
}

export async function readKbFile(storedPath: string): Promise<Buffer> {
  const abs = resolveKbPath(storedPath);
  if (!abs) throw new KbStorageError("Invalid stored path", 500);
  return fs.readFile(abs);
}

export async function statKbFile(storedPath: string): Promise<{ abs: string; size: number } | null> {
  const abs = resolveKbPath(storedPath);
  if (!abs) return null;
  try {
    const st = await fs.stat(abs);
    return st.isFile() ? { abs, size: st.size } : null;
  } catch {
    return null;
  }
}

/**
 * Streams a request body into <kb>/imports/<runId>.zip with a hard byte cap,
 * hashing as it goes; the file is created exclusively (never overwrites) and
 * fsync'ed. Returns size + sha256. On any failure the partial file is removed.
 */
export async function streamImportArchive(
  body: AsyncIterable<Uint8Array> | NodeJS.ReadableStream,
  runId: string,
  maxBytes: number
): Promise<{ storedPath: string; sizeBytes: number; sha256: string }> {
  const verification = await verifyAttachmentStorage();
  if (!verification.verified) throw new KbStorageError(`Storage is not available: ${verification.reason}`, 503);
  if (!/^[A-Za-z0-9_-]+$/.test(runId)) throw new KbStorageError("Invalid run id", 500);
  const dir = path.join(kbRootDir(), "imports");
  await fs.mkdir(dir, { recursive: true });
  const rel = `imports/${runId}.zip`;
  const abs = path.join(dir, `${runId}.zip`);
  const tmp = path.join(dir, `.upload-${randomBytes(8).toString("hex")}.tmp`);
  const hash = createHash("sha256");
  let size = 0;
  const out = createWriteStream(tmp, { flags: "wx" });
  try {
    for await (const chunk of body as AsyncIterable<Uint8Array>) {
      const buf = Buffer.from(chunk);
      size += buf.length;
      if (size > maxBytes) throw new KbStorageError(`The archive is larger than ${Math.round(maxBytes / 1024 / 1024)} MB.`, 413);
      hash.update(buf);
      if (!out.write(buf)) await new Promise<void>((r) => out.once("drain", () => r()));
    }
    await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
    const fh = await fs.open(tmp, "r");
    await fh.sync();
    await fh.close();
    await fs.link(tmp, abs);
    await fs.unlink(tmp).catch(() => undefined);
    return { storedPath: rel, sizeBytes: size, sha256: hash.digest("hex") };
  } catch (err) {
    out.destroy();
    await fs.unlink(tmp).catch(() => undefined);
    if (err instanceof KbStorageError) throw err;
    throw new KbStorageError(`Failed to store the archive: ${err instanceof Error ? err.message : String(err)}`, 500);
  }
}

/** Copies a local operator-supplied archive into the imports area (CLI path). */
export async function copyImportArchive(sourcePath: string, runId: string, maxBytes: number) {
  return streamImportArchive(createReadStream(sourcePath), runId, maxBytes);
}

export async function deleteImportArchive(storedPath: string | null): Promise<void> {
  if (!storedPath || !storedPath.startsWith("imports/")) return;
  const abs = resolveKbPath(storedPath);
  if (abs) await fs.unlink(abs).catch(() => undefined);
}

/** `inline` variant of the shared RFC 6266 header (viewer), or `attachment` (download). */
export function kbContentDisposition(originalName: string, inline: boolean): string {
  const header = buildContentDispositionHeader(originalName);
  return inline ? header.replace(/^attachment;/, "inline;") : header;
}

/** Every stored file under files/ that no KnowledgeBaseFile row references (operator reconciliation). */
export async function listStoredKbFiles(): Promise<string[]> {
  const root = path.join(kbRootDir(), "files");
  const out: string[] = [];
  let months: string[] = [];
  try {
    months = await fs.readdir(root);
  } catch {
    return out;
  }
  for (const m of months) {
    let names: string[] = [];
    try {
      names = await fs.readdir(path.join(root, m));
    } catch {
      continue;
    }
    for (const n of names) if (!n.startsWith(".")) out.push(`files/${m}/${n}`);
  }
  return out;
}
