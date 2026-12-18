/**
 * Server-side sanitization of Knowledge Base rich text (Articles, FAQ
 * answers). Strict allowlist: structural/text formatting, tables, links
 * (http/https/mailto/relative only, always rel="noopener noreferrer"), and
 * images that point ONLY at the Knowledge Base's own authenticated file
 * route. No scripts, styles, event handlers, iframes, forms or data: URLs.
 */
import "server-only";
import sanitizeHtml from "sanitize-html";
import { convert } from "html-to-text";

export const KB_FILE_URL_RE = /^\/api\/knowledge-base\/files\/([a-z0-9]{20,40})$/;

export const MAX_BODY_HTML_LENGTH = 500_000;

const OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: [
    "h2", "h3", "h4", "p", "br", "hr", "strong", "b", "em", "i", "u", "s", "code", "pre", "blockquote",
    "ul", "ol", "li", "a", "img", "table", "thead", "tbody", "tr", "th", "td", "colgroup", "col", "span",
  ],
  allowedAttributes: {
    a: ["href", "title", "target", "rel"],
    img: ["src", "alt", "title", "width", "height"],
    th: ["colspan", "rowspan", "colwidth"],
    td: ["colspan", "rowspan", "colwidth"],
    col: ["span"],
    ol: ["start"],
    code: ["class"],
    pre: ["class"],
  },
  allowedClasses: { code: [/^language-[a-z0-9+#-]+$/], pre: [/^language-[a-z0-9+#-]+$/] },
  allowedSchemes: ["http", "https", "mailto"],
  allowedSchemesByTag: { img: [] },
  allowProtocolRelative: false,
  disallowedTagsMode: "discard",
  transformTags: {
    h1: "h2",
    a: (tagName, attribs) => ({
      tagName,
      attribs: { ...attribs, rel: "noopener noreferrer", ...(attribs.href && /^https?:/i.test(attribs.href) ? { target: "_blank" } : {}) },
    }),
  },
  exclusiveFilter: (frame) => frame.tag === "img" && !KB_FILE_URL_RE.test(frame.attribs.src ?? ""),
};

export function sanitizeKbHtml(html: string): string {
  return sanitizeHtml(html.slice(0, MAX_BODY_HTML_LENGTH), OPTIONS).trim();
}

/** Plain text of sanitized HTML (search indexing, snippets, reply insertion). */
export function kbHtmlToText(html: string): string {
  return convert(html, {
    wordwrap: false,
    selectors: [
      { selector: "a", options: { ignoreHref: true } },
      { selector: "img", format: "skip" },
      { selector: "table", format: "dataTable" },
    ],
  })
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Ids of Knowledge Base files referenced by <img src="/api/knowledge-base/files/<id>"> or links to the same route. */
export function referencedKbFileIds(html: string): string[] {
  const ids = new Set<string>();
  const re = /\/api\/knowledge-base\/files\/([a-z0-9]{20,40})/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) ids.add(m[1]);
  return [...ids];
}
