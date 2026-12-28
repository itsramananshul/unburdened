// Sanitizer for HTML mail. Email HTML is untrusted: it is rewritten here with an allowlist and
// then shown in an iframe that is sandboxed without allow-scripts and served with its own
// strict CSP (see routes.ts), so even a sanitizer miss cannot run script.
//
// What it does:
//  - drops script, style sheets that load anything, iframes, objects, forms, SVG/MathML,
//    meta/link/base and similar elements, with their content
//  - keeps only allowlisted elements and attributes; every on* handler is dropped
//  - links: only http(s) and mailto survive; they open in a new tab with noopener noreferrer
//  - images: cid: parts point at the signed-in blob endpoint, data:image (not SVG) stays,
//    remote images are removed unless the caller allows them (counted in `blockedImages`)
//  - CSS: url(), @import, expression() and behaviours are removed (url() kept only when
//    remote content is allowed)
//  - top-level <blockquote> is wrapped in <details> so quoted text starts collapsed

export interface SanitizeOptions {
  /** Keep remote (http/https) images and CSS url() references. Default false. */
  allowRemote?: boolean;
  /** Map a cid: reference (without the "cid:" prefix and angle brackets) to a same-origin URL. */
  resolveCid?: (cid: string) => string | null;
  /** Wrap top-level blockquotes in <details>. Default true. */
  collapseQuotes?: boolean;
}

export interface SanitizeResult {
  html: string;
  blockedImages: number;
}

const ALLOWED_TAGS = new Set([
  'a', 'abbr', 'address', 'article', 'aside', 'b', 'bdi', 'bdo', 'big', 'blockquote', 'br', 'caption', 'center', 'cite', 'code', 'col',
  'colgroup', 'dd', 'del', 'details', 'dfn', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure', 'font', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5',
  'h6', 'header', 'hr', 'i', 'img', 'ins', 'kbd', 'li', 'main', 'mark', 'nav', 'ol', 'p', 'pre', 'q', 's', 'samp', 'section', 'small',
  'span', 'strike', 'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'time', 'tr', 'tt', 'u', 'ul', 'var',
  'wbr', 'style',
]);

const VOID_TAGS = new Set(['br', 'col', 'hr', 'img', 'wbr', 'area', 'base', 'embed', 'input', 'link', 'meta', 'param', 'source', 'track', 'keygen']);

/** Dropped together with everything inside them. */
const DROP_WITH_CONTENT = new Set([
  'script', 'noscript', 'template', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'svg', 'math', 'title', 'head', 'form',
  'select', 'textarea', 'button', 'audio', 'video', 'canvas', 'map', 'xml', 'xmp', 'plaintext', 'noembed', 'noframes', 'portal', 'dialog',
]);

/** Raw-text elements: their content is not HTML and ends only at the matching end tag. */
const RAW_TEXT = new Set(['script', 'style', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'plaintext', 'textarea', 'title']);

const GLOBAL_ATTRS = new Set(['style', 'class', 'dir', 'lang', 'title', 'align', 'valign', 'width', 'height', 'bgcolor', 'color', 'border', 'role']);
const TAG_ATTRS: Record<string, Set<string>> = {
  a: new Set(['href']),
  img: new Set(['src', 'alt']),
  table: new Set(['cellpadding', 'cellspacing', 'summary', 'background']),
  td: new Set(['colspan', 'rowspan', 'nowrap', 'background']),
  th: new Set(['colspan', 'rowspan', 'nowrap', 'scope', 'background']),
  col: new Set(['span']),
  colgroup: new Set(['span']),
  font: new Set(['face', 'size']),
  ol: new Set(['start', 'type', 'reversed']),
  ul: new Set(['type']),
  li: new Set(['value']),
  time: new Set(['datetime']),
  q: new Set(['cite']),
  blockquote: new Set(['cite']),
  details: new Set(['open']),
  div: new Set(['background']),
  body: new Set(['background']),
};

const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', colon: ':', tab: '\t', newline: '\n' };

/** Decode character references, enough to see through obfuscated URL schemes. */
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);?/gi, (m, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return '';
      try {
        return String.fromCodePoint(code);
      } catch {
        return '';
      }
    }
    const named = NAMED_ENTITIES[body.toLowerCase()];
    return named ?? m;
  });
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Escape text but keep existing character references. */
function escapeText(s: string): string {
  return s.replace(/&(?!(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]*);)/gi, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** The URL scheme after removing whitespace and control characters, lower-cased; '' when relative. */
function schemeOf(url: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = decodeEntities(url).replace(/[\u0000-\u0020\u007f-\u009f]/g, '');
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(clean);
  return m ? m[1].toLowerCase() : '';
}

function cleanUrl(url: string): string {
  // eslint-disable-next-line no-control-regex
  return decodeEntities(url).trim().replace(/[\u0000-\u001f\u007f]/g, '');
}

export function safeLinkHref(href: string): string | null {
  const scheme = schemeOf(href);
  if (scheme === 'http' || scheme === 'https' || scheme === 'mailto') return cleanUrl(href);
  return null;
}

const SAFE_DATA_IMAGE = /^data:image\/(png|gif|jpe?g|webp|bmp);base64,[a-z0-9+/=\s]+$/i;

/** Clean an inline style or a <style> sheet. */
export function sanitizeCss(css: string, allowRemote: boolean): string {
  let out = decodeCssEscapes(css);
  out = out.replace(/<\/?[a-z!][^>]*>/gi, '');
  out = out.replace(/@import[^;]*;?/gi, '');
  out = out.replace(/@font-face\s*\{[^}]*\}/gi, '');
  out = out.replace(/expression\s*\(/gi, 'x(');
  out = out.replace(/(behavior|-moz-binding)\s*:[^;}]*/gi, '');
  out = out.replace(/javascript\s*:/gi, '');
  out = out.replace(/url\s*\(\s*(['"]?)([^)'"]*)\1\s*\)/gi, (_m, _q: string, u: string) => {
    const scheme = schemeOf(u);
    if (scheme === 'data' && SAFE_DATA_IMAGE.test(u.trim())) return `url("${u.trim()}")`;
    if (allowRemote && (scheme === 'https' || scheme === 'http')) return `url("${u.trim().replace(/["\\]/g, '')}")`;
    return 'none';
  });
  // Anything that still looks like a url( call after the above is removed outright.
  if (!allowRemote) out = out.replace(/url\s*\(/gi, 'x(');
  return out;
}

function decodeCssEscapes(css: string): string {
  return css.replace(/\\([0-9a-f]{1,6})\s?/gi, (_m, hex: string) => {
    const code = parseInt(hex, 16);
    if (!Number.isFinite(code) || code === 0 || code > 0x10ffff) return '';
    try {
      return String.fromCodePoint(code);
    } catch {
      return '';
    }
  }).replace(/\\(.)/g, '$1');
}

const ATTR_RE = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function parseAttrs(raw: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  ATTR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ATTR_RE.exec(raw)) !== null) {
    out.push([m[1].toLowerCase(), m[2] ?? m[3] ?? m[4] ?? '']);
  }
  return out;
}

const TOKEN_RE =
  /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<![^>]*>?|<\?[^>]*>?|<\/?([a-zA-Z][a-zA-Z0-9:-]*)((?:\s+[^\s"'>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?|\s*\/(?!>))*)\s*\/?>|<|[^<]+/g;

export function sanitizeEmailHtml(input: string, opts: SanitizeOptions = {}): SanitizeResult {
  const allowRemote = opts.allowRemote === true;
  const collapse = opts.collapseQuotes !== false;
  let blockedImages = 0;
  const out: string[] = [];
  const open: string[] = [];
  let skip: { tag: string; depth: number } | null = null;
  let quoteDepth = 0;
  const html = input.length > 5_000_000 ? input.slice(0, 5_000_000) : input;

  TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN_RE.exec(html)) !== null) {
    const tok = m[0];
    const name = m[1] ? m[1].toLowerCase() : null;
    const isEnd = tok.startsWith('</');

    if (skip) {
      if (name === skip.tag) {
        if (isEnd) skip.depth -= 1;
        else if (!tok.endsWith('/>')) skip.depth += 1;
        if (skip.depth === 0) skip = null;
      }
      continue;
    }

    if (!name) {
      if (tok.startsWith('<!--') || tok.startsWith('<!') || tok.startsWith('<?')) continue;
      if (tok === '<') {
        out.push('&lt;');
        continue;
      }
      out.push(escapeText(tok));
      continue;
    }

    if (RAW_TEXT.has(name) && !isEnd && name !== 'style') {
      // Skip to the matching end tag without parsing the content as HTML.
      const endRe = new RegExp(`</${name}\\s*>`, 'ig');
      endRe.lastIndex = TOKEN_RE.lastIndex;
      const end = endRe.exec(html);
      TOKEN_RE.lastIndex = end ? endRe.lastIndex : html.length;
      continue;
    }

    if (name === 'style') {
      if (isEnd) continue;
      // Read the sheet as raw text up to </style>.
      const endRe = /<\/style\s*>/gi;
      endRe.lastIndex = TOKEN_RE.lastIndex;
      const end = endRe.exec(html);
      const sheet = html.slice(TOKEN_RE.lastIndex, end ? end.index : html.length);
      TOKEN_RE.lastIndex = end ? endRe.lastIndex : html.length;
      const clean = sanitizeCss(sheet, allowRemote).replace(/<\/?style/gi, '');
      out.push(`<style>${clean}</style>`);
      continue;
    }

    if (DROP_WITH_CONTENT.has(name)) {
      if (!isEnd && !VOID_TAGS.has(name) && !tok.endsWith('/>')) skip = { tag: name, depth: 1 };
      continue;
    }

    if (!ALLOWED_TAGS.has(name)) continue; // drop the tag, keep its content

    if (isEnd) {
      if (VOID_TAGS.has(name)) continue;
      const idx = open.lastIndexOf(name);
      if (idx === -1) continue;
      // Close anything left open inside it, then the element itself.
      while (open.length > idx) {
        const t = open.pop() as string;
        if (t === 'blockquote') {
          quoteDepth -= 1;
          out.push('</blockquote>');
          if (quoteDepth === 0 && collapse) out.push('</details>');
        } else {
          out.push(`</${t}>`);
        }
      }
      continue;
    }

    const attrs = parseAttrs(m[2] ?? '');
    const allowedForTag = TAG_ATTRS[name];
    const kept: string[] = [];
    let skipElement = false;
    for (const [attr, rawValue] of attrs) {
      if (attr.startsWith('on')) continue;
      if (!GLOBAL_ATTRS.has(attr) && !(allowedForTag && allowedForTag.has(attr))) continue;
      let value = rawValue;
      if (attr === 'style') {
        value = sanitizeCss(decodeEntities(value), allowRemote);
        if (!value.trim()) continue;
      } else if (attr === 'href') {
        const safe = safeLinkHref(value);
        if (!safe) continue;
        value = safe;
      } else if (attr === 'src' && name === 'img') {
        const v = cleanUrl(value);
        const scheme = schemeOf(v);
        if (scheme === 'cid') {
          const cid = v.slice(4).replace(/^<|>$/g, '');
          const mapped = opts.resolveCid ? opts.resolveCid(cid) : null;
          if (!mapped) {
            skipElement = true;
            break;
          }
          value = mapped;
        } else if (scheme === 'data') {
          if (!SAFE_DATA_IMAGE.test(v)) {
            skipElement = true;
            break;
          }
          value = v;
        } else if (scheme === 'http' || scheme === 'https' || v.startsWith('//')) {
          if (!allowRemote) {
            blockedImages += 1;
            skipElement = true;
            break;
          }
          value = v.startsWith('//') ? `https:${v}` : v;
        } else {
          skipElement = true;
          break;
        }
      } else if (attr === 'background' || attr === 'cite') {
        const v = cleanUrl(value);
        const scheme = schemeOf(v);
        if (attr === 'cite' && scheme !== 'http' && scheme !== 'https') continue;
        if (attr === 'background' && !(allowRemote && (scheme === 'http' || scheme === 'https'))) {
          if (scheme === 'http' || scheme === 'https') blockedImages += 1;
          continue;
        }
        value = v;
      } else {
        value = decodeEntities(value);
      }
      kept.push(` ${attr}="${escapeHtml(value)}"`);
    }
    if (skipElement) continue;
    if (name === 'a' && kept.some((k) => k.startsWith(' href='))) kept.push(' target="_blank" rel="noopener noreferrer"');
    if (name === 'img') kept.push(' loading="lazy" referrerpolicy="no-referrer"');

    if (name === 'blockquote') {
      if (quoteDepth === 0 && collapse) {
        out.push('<details class="ub-quote"><summary>Show quoted text</summary>');
      }
      quoteDepth += 1;
    }
    out.push(`<${name}${kept.join('')}>`);
    if (!VOID_TAGS.has(name)) open.push(name);
  }

  while (open.length > 0) {
    const t = open.pop() as string;
    if (t === 'blockquote') {
      quoteDepth -= 1;
      out.push('</blockquote>');
      if (quoteDepth === 0 && collapse) out.push('</details>');
    } else {
      out.push(`</${t}>`);
    }
  }
  return { html: out.join(''), blockedImages };
}

/** The CSP for a rendered mail body: no script at all, images only as allowed. */
export function mailBodyCsp(allowRemote: boolean): string {
  const img = allowRemote ? "'self' data: https: http:" : "'self' data:";
  return [
    "default-src 'none'",
    `img-src ${img}`,
    "style-src 'unsafe-inline'",
    "font-src 'none'",
    "script-src 'none'",
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'self'",
    'sandbox allow-popups allow-popups-to-escape-sandbox allow-same-origin',
  ].join('; ');
}

/** A complete document for the mail iframe. */
export function mailBodyDocument(bodyHtml: string, blockedImages = 0): string {
  return [
    '<!doctype html><html><head><meta charset="utf-8">',
    '<meta name="referrer" content="no-referrer">',
    '<base target="_blank">',
    '<style>',
    'html,body{margin:0;padding:0;background:#fff;color:#111;font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;overflow-wrap:anywhere}',
    'body{padding:4px 2px}img{max-width:100%;height:auto}table{max-width:100%}pre{white-space:pre-wrap}',
    'details.ub-quote>summary{cursor:pointer;color:#666;font-size:12px;list-style:none;margin:8px 0}',
    'details.ub-quote>summary::before{content:"\\2026";display:inline-block;padding:0 6px;border:1px solid #ccc;border-radius:4px;margin-right:6px}',
    `</style></head><body data-blocked-images="${Math.max(0, Math.floor(blockedImages))}">`,
    bodyHtml,
    '</body></html>',
  ].join('');
}
