/**
 * Synthetic Knowledge Base fixtures for tests (no real company documents):
 *  - makePdf(pages): a minimal, valid PDF with real extractable text,
 *    Greek included (Helvetica + /Differences glyph-name encoding).
 *  - makeZip(entries): a hand-built ZIP (stored, CRC-32) that can carry
 *    decomposed (NFD) Greek names, macOS metadata, traversal paths and
 *    symlink entries — things normal tooling refuses to produce.
 */
import zlib from "node:zlib";

const GREEK_GLYPHS: Record<string, string> = {
  α: "alpha", β: "beta", γ: "gamma", δ: "delta", ε: "epsilon", ζ: "zeta", η: "eta", θ: "theta", ι: "iota", κ: "kappa", λ: "lambda", μ: "mu", ν: "nu", ξ: "xi", ο: "omicron", π: "pi", ρ: "rho", σ: "sigma", ς: "sigma1", τ: "tau", υ: "upsilon", φ: "phi", χ: "chi", ψ: "psi", ω: "omega",
  ά: "alphatonos", έ: "epsilontonos", ή: "etatonos", ί: "iotatonos", ό: "omicrontonos", ύ: "upsilontonos", ώ: "omegatonos", ϊ: "iotadieresis", ϋ: "upsilondieresis",
  Α: "Alpha", Β: "Beta", Γ: "Gamma", Δ: "Delta", Ε: "Epsilon", Ζ: "Zeta", Η: "Eta", Θ: "Theta", Ι: "Iota", Κ: "Kappa", Λ: "Lambda", Μ: "Mu", Ν: "Nu", Ξ: "Xi", Ο: "Omicron", Π: "Pi", Ρ: "Rho", Σ: "Sigma", Τ: "Tau", Υ: "Upsilon", Φ: "Phi", Χ: "Chi", Ψ: "Psi", Ω: "Omega",
  Ά: "Alphatonos", Έ: "Epsilontonos", Ή: "Etatonos", Ί: "Iotatonos", Ό: "Omicrontonos", Ύ: "Upsilontonos", Ώ: "Omegatonos",
};

export function makePdf(pages: string[], opts: { title?: string } = {}): Buffer {
  // Assign each Greek character a code in 128..255.
  const codes = new Map<string, number>();
  let next = 128;
  for (const ch of pages.join("").normalize("NFC")) {
    if (GREEK_GLYPHS[ch] && !codes.has(ch)) { if (next > 255) throw new Error("too many distinct Greek glyphs"); codes.set(ch, next++); }
  }
  const diff = [...codes.entries()].map(([ch, c]) => `${c} /${GREEK_GLYPHS[ch]}`).join(" ");
  const enc = (s: string) => {
    const bytes: number[] = [];
    for (const ch of s.normalize("NFC")) {
      const c = codes.get(ch) ?? ch.charCodeAt(0);
      if (c > 255) throw new Error(`unsupported char ${ch}`);
      if (ch === "(" || ch === ")" || ch === "\\") bytes.push(0x5c);
      bytes.push(c);
    }
    return Buffer.from(bytes);
  };
  const objs: Buffer[] = [];
  const add = (b: Buffer | string) => { objs.push(typeof b === "string" ? Buffer.from(b, "latin1") : b); return objs.length; };
  const catalog = add(""); const pagesObj = add(""); const font = add(`<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding << /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [${diff}] >> >>`);
  const pageIds: number[] = [];
  for (const text of pages) {
    const lines = text.split("\n");
    const parts: Buffer[] = [Buffer.from("BT /F1 12 Tf 14 TL 50 780 Td\n", "latin1")];
    for (const l of lines) parts.push(Buffer.from("(", "latin1"), enc(l), Buffer.from(") Tj T*\n", "latin1"));
    parts.push(Buffer.from("ET", "latin1"));
    const stream = Buffer.concat(parts);
    const content = add(Buffer.concat([Buffer.from(`<< /Length ${stream.length} >>\nstream\n`, "latin1"), stream, Buffer.from("\nendstream", "latin1")]));
    pageIds.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${content} 0 R >>`));
  }
  objs[catalog - 1] = Buffer.from(`<< /Type /Catalog /Pages ${pagesObj} 0 R >>`, "latin1");
  objs[pagesObj - 1] = Buffer.from(`<< /Type /Pages /Kids [${pageIds.map((p) => `${p} 0 R`).join(" ")}] /Count ${pageIds.length} >>`, "latin1");
  const info = opts.title ? add(`<< /Title (${opts.title.replace(/[()\\]/g, "")}) >>`) : 0;
  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n", "latin1")];
  const offsets: number[] = [];
  let pos = chunks[0].length;
  objs.forEach((o, i) => {
    offsets.push(pos);
    const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, "latin1"), o, Buffer.from("\nendobj\n", "latin1")]);
    chunks.push(b); pos += b.length;
  });
  const xref = [`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`, ...offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`)].join("");
  chunks.push(Buffer.from(`${xref}trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R${info ? ` /Info ${info} 0 R` : ""} >>\nstartxref\n${pos}\n%%EOF\n`, "latin1"));
  return Buffer.concat(chunks);
}

export type ZipEntry = { name: string | Buffer; data?: Buffer; dir?: boolean; symlink?: boolean; utf8Flag?: boolean };

/** Stored (uncompressed) ZIP. Names are written as raw UTF-8 bytes (NFD preserved). */
export function makeZip(entries: ZipEntry[]): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.isBuffer(e.name) ? e.name : Buffer.from(e.name, "utf8");
    const data = e.dir ? Buffer.alloc(0) : e.data ?? Buffer.alloc(0);
    const crc = zlib.crc32(data) >>> 0;
    const flags = e.utf8Flag === false ? 0 : 0x0800;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(flags, 6); lh.writeUInt16LE(0, 8);
    lh.writeUInt16LE(0, 10); lh.writeUInt16LE(0x21, 12); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(0, 28);
    local.push(lh, name, data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(0x0314, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(flags, 8); ch.writeUInt16LE(0, 10);
    ch.writeUInt16LE(0, 12); ch.writeUInt16LE(0x21, 14); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(name.length, 28); ch.writeUInt16LE(0, 30); ch.writeUInt16LE(0, 32); ch.writeUInt16LE(0, 34); ch.writeUInt16LE(0, 36);
    const mode = e.symlink ? 0o120777 : e.dir ? 0o040755 : 0o100644;
    ch.writeUInt32LE(((mode << 16) | (e.dir ? 0x10 : 0)) >>> 0, 38); ch.writeUInt32LE(offset, 42);
    central.push(ch, name);
    offset += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, cd, end]);
}
