/**
 * Bounded, read-only ZIP inspection for Knowledge Base imports.
 *
 * Nothing is ever extracted to disk: entries are streamed into memory one at
 * a time (each capped) and handed to the caller. Entry names are validated
 * here — never by the ZIP library — so a hostile name can never reach a
 * filesystem path:
 *  - absolute paths, drive letters, backslashes, "." / ".." segments → rejected;
 *  - symbolic links (Unix mode in the external attributes) → rejected;
 *  - names that are not valid UTF-8 (and carry no Info-ZIP Unicode Path
 *    field) → rejected as an invalid filename encoding, never guessed;
 *  - macOS/Windows metadata (__MACOSX, .DS_Store, AppleDouble "._*",
 *    Thumbs.db, desktop.ini) → ignored;
 *  - entry count, per-file size, total expanded size and per-entry
 *    compression ratio are all bounded (zip-bomb protection); actual
 *    decompressed byte counts are enforced while streaming, so a header
 *    that lies about its size cannot bypass the limits.
 * Names are normalized to Unicode NFC (macOS archives store decomposed
 * Greek); the raw bytes are kept (hex) for provenance.
 */
import "server-only";
import yauzl from "yauzl";

export type ZipLimits = {
  maxEntries: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  maxCompressionRatio: number;
};

export const DEFAULT_ZIP_LIMITS: ZipLimits = {
  maxEntries: 5000,
  maxFileBytes: 50 * 1024 * 1024,
  maxTotalBytes: 1024 * 1024 * 1024,
  maxCompressionRatio: 200,
};

export type ZipEntryKind = "file" | "directory" | "ignored_metadata" | "invalid";

export type ZipEntryInfo = {
  index: number;
  rawNameHex: string;
  /** Decoded, NFC-normalized full path inside the archive ("" when undecodable). */
  name: string;
  kind: ZipEntryKind;
  reason: string | null;
  compressedSize: number;
  uncompressedSize: number;
  /** Path segments of a valid name (directories + basename). */
  segments: string[];
  /** True when the decoded name was not already NFC (decomposed source). */
  wasDecomposed: boolean;
};

const METADATA_BASENAMES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);

function decodeEntryName(entry: yauzl.Entry): { name: string | null; reason: string | null } {
  const raw = entry.fileName as unknown as Buffer;
  // Info-ZIP Unicode Path Extra Field (0x7075): version(1) crc32(4) utf8Name.
  for (const extra of entry.extraFields ?? []) {
    if (extra.id === 0x7075 && extra.data.length > 5 && extra.data[0] === 1) {
      try {
        return { name: new TextDecoder("utf-8", { fatal: true }).decode(extra.data.subarray(5)), reason: null };
      } catch {
        /* fall through to the main name */
      }
    }
  }
  const utf8Flag = (entry.generalPurposeBitFlag & 0x800) !== 0;
  try {
    return { name: new TextDecoder("utf-8", { fatal: true }).decode(raw), reason: null };
  } catch {
    return { name: null, reason: utf8Flag ? "Filename is flagged UTF-8 but is not valid UTF-8." : "Filename is not valid UTF-8 (legacy code-page names are not guessed)." };
  }
}

function classify(entry: yauzl.Entry, index: number, limits: ZipLimits): ZipEntryInfo {
  const raw = entry.fileName as unknown as Buffer;
  const base: ZipEntryInfo = {
    index,
    rawNameHex: raw.toString("hex"),
    name: "",
    kind: "invalid",
    reason: null,
    compressedSize: entry.compressedSize,
    uncompressedSize: entry.uncompressedSize,
    segments: [],
    wasDecomposed: false,
  };
  const decoded = decodeEntryName(entry);
  if (decoded.name === null) return { ...base, reason: decoded.reason };
  const nfc = decoded.name.normalize("NFC");
  const out: ZipEntryInfo = { ...base, name: nfc, wasDecomposed: nfc !== decoded.name };
  const isDir = nfc.endsWith("/");
  const trimmed = isDir ? nfc.slice(0, -1) : nfc;
  const segments = trimmed.split("/");

  // Metadata first — an AppleDouble "._x" entry must be ignored, not reported invalid.
  const lowerSegments = segments.map((s) => s.toLowerCase());
  if (lowerSegments.includes("__macosx") || METADATA_BASENAMES.has(lowerSegments[lowerSegments.length - 1]) || segments[segments.length - 1].startsWith("._")) {
    return { ...out, kind: "ignored_metadata", reason: "Operating-system metadata", segments };
  }
  if (nfc.includes("\\")) return { ...out, reason: "Backslash in entry name" };
  if (nfc.startsWith("/") || /^[A-Za-z]:/.test(nfc)) return { ...out, reason: "Absolute path in archive" };
  if (segments.some((s) => s === ".." || s === ".")) return { ...out, reason: "Path traversal segment in archive" };
  if (segments.some((s) => s.length === 0)) return { ...out, reason: "Empty path segment" };
  if (/[\u0000-\u001F\u007F]/.test(nfc)) return { ...out, reason: "Control character in entry name" };
  const unixMode = (entry.externalFileAttributes >>> 16) & 0o170000;
  if (unixMode === 0o120000) return { ...out, reason: "Symbolic link entries are not allowed" };
  if (isDir) return { ...out, kind: "directory", segments };
  if (entry.uncompressedSize > limits.maxFileBytes) return { ...out, reason: `File is larger than ${Math.round(limits.maxFileBytes / 1024 / 1024)} MB`, segments };
  if (entry.compressedSize > 0 && entry.uncompressedSize > 1024 * 1024 && entry.uncompressedSize / entry.compressedSize > limits.maxCompressionRatio) {
    return { ...out, reason: "Suspicious compression ratio", segments };
  }
  if ((entry.generalPurposeBitFlag & 0x1) !== 0) return { ...out, reason: "Encrypted entries are not supported", segments };
  return { ...out, kind: "file", segments };
}

function openZip(path: string): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(path, { lazyEntries: true, decodeStrings: false, validateEntrySizes: true, autoClose: false }, (err, zip) => {
      if (err || !zip) reject(err ?? new Error("Could not open archive"));
      else resolve(zip);
    });
  });
}

function readStream(zip: yauzl.ZipFile, entry: yauzl.Entry, cap: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (err, stream) => {
      if (err || !stream) return reject(err ?? new Error("Could not read entry"));
      const chunks: Buffer[] = [];
      let total = 0;
      stream.on("data", (c: Buffer) => {
        total += c.length;
        if (total > cap) {
          stream.destroy(new Error("Entry exceeds the size limit while decompressing"));
          return;
        }
        chunks.push(c);
      });
      stream.on("error", reject);
      stream.on("end", () => resolve(Buffer.concat(chunks)));
    });
  });
}

export class ZipArchiveError extends Error {}

/**
 * Walks every entry once. `onFile` is called for each valid FILE entry with
 * a reader that streams its bytes (bounded); it may skip reading. Returns
 * the classification of every entry. Throws ZipArchiveError for a corrupt
 * archive or when an archive-level limit is exceeded.
 */
export async function walkZipArchive(
  path: string,
  onFile: ((info: ZipEntryInfo, read: () => Promise<Buffer>) => Promise<void>) | null,
  limits: ZipLimits = DEFAULT_ZIP_LIMITS
): Promise<ZipEntryInfo[]> {
  let zip: yauzl.ZipFile;
  try {
    zip = await openZip(path);
  } catch (err) {
    throw new ZipArchiveError(`The archive is corrupt or not a ZIP file: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    if (zip.entryCount > limits.maxEntries) throw new ZipArchiveError(`The archive has ${zip.entryCount} entries (limit ${limits.maxEntries}).`);
    const infos: ZipEntryInfo[] = [];
    let declaredTotal = 0;
    let readTotal = 0;
    await new Promise<void>((resolve, reject) => {
      let index = 0;
      zip.on("error", (e) => reject(new ZipArchiveError(`The archive is corrupt: ${e instanceof Error ? e.message : String(e)}`)));
      zip.on("end", () => resolve());
      zip.on("entry", (entry: yauzl.Entry) => {
        const info = classify(entry, index++, limits);
        infos.push(info);
        if (info.kind === "file") {
          declaredTotal += entry.uncompressedSize;
          if (declaredTotal > limits.maxTotalBytes) {
            reject(new ZipArchiveError(`The archive expands to more than ${Math.round(limits.maxTotalBytes / 1024 / 1024)} MB.`));
            return;
          }
        }
        if (info.kind !== "file" || !onFile) {
          zip.readEntry();
          return;
        }
        const read = async () => {
          const buf = await readStream(zip, entry, Math.min(limits.maxFileBytes, entry.uncompressedSize));
          readTotal += buf.length;
          if (readTotal > limits.maxTotalBytes) throw new ZipArchiveError("The archive expands beyond the total size limit.");
          return buf;
        };
        onFile(info, read).then(
          () => zip.readEntry(),
          (e) => reject(e)
        );
      });
      zip.readEntry();
    });
    return infos;
  } finally {
    zip.close();
  }
}
