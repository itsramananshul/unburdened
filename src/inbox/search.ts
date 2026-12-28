// The inbox search box: a small query language turned into a JMAP Email/query filter.
//
//   from:ana        to:bob        cc:carol      subject:"budget review"
//   has:attachment  in:Receipts   label:travel  before:2026-03-01  after:2026-01-15
//   text:word  is:unread  is:read  is:starred  is:flagged   anything else = full text
//   A leading minus excludes: -word, -from:ann, -in:Receipts, -label:travel, -has:attachment.
//
// Values may be quoted. Unknown operators are searched as text. The parser is pure; the
// folder and label names are turned into ids by the resolver the service passes in.

export interface ParsedSearch {
  from: string[];
  to: string[];
  cc: string[];
  subject: string[];
  text: string[];
  notText: string[];
  /** Excluded field matches from -from:, -to:, -cc:, -subject:, -in:, -label:. */
  not: Array<{ field: 'from' | 'to' | 'cc' | 'subject' | 'in' | 'label'; value: string }>;
  hasAttachment: boolean | null;
  in: string[];
  label: string[];
  before: string | null;
  after: string | null;
  unread: boolean | null;
  starred: boolean | null;
}

export interface SearchResolver {
  /** Folder name or path ("Receipts", "Clients/Acme") or role ("inbox", "sent") to a mailbox id. */
  mailbox(name: string): string | null;
  /** Label name to its keyword (e.g. "$label:travel"). */
  label(name: string): string | null;
}

export class SearchError extends Error {}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function tokenize(q: string): string[] {
  const out: string[] = [];
  const re = /(-?[a-zA-Z]+:)?"([^"]*)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(q)) !== null) {
    if (m[2] !== undefined) out.push(`${m[1] ?? ''}\u0000${m[2]}`);
    else out.push(m[3]);
  }
  return out;
}

function parseDate(value: string, op: string): string {
  const m = DATE_RE.exec(value);
  if (!m) throw new SearchError(`${op}: needs a date like 2026-03-01`);
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const d = new Date(ms);
  if (d.getUTCFullYear() !== Number(m[1]) || d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) {
    throw new SearchError(`${op}: ${value} is not a real date`);
  }
  return d.toISOString();
}

export function parseSearch(query: string): ParsedSearch {
  const p: ParsedSearch = {
    from: [],
    to: [],
    cc: [],
    subject: [],
    text: [],
    notText: [],
    not: [],
    hasAttachment: null,
    in: [],
    label: [],
    before: null,
    after: null,
    unread: null,
    starred: null,
  };
  const q = String(query ?? '').slice(0, 500);
  for (const raw of tokenize(q)) {
    let token = raw;
    let quoted = false;
    let op = '';
    let value = '';
    const nul = token.indexOf('\u0000');
    if (nul !== -1) {
      quoted = true;
      op = token.slice(0, nul).replace(/:$/, '').toLowerCase();
      value = token.slice(nul + 1);
      token = '';
    } else {
      const colon = token.indexOf(':');
      if (colon > 0 && /^-?[a-zA-Z]+$/.test(token.slice(0, colon)) && colon < token.length - 1) {
        op = token.slice(0, colon).toLowerCase();
        value = token.slice(colon + 1);
      } else {
        value = token;
      }
    }
    if (!op) {
      if (!value) continue;
      if (!quoted && value.startsWith('-') && value.length > 1) p.notText.push(value.slice(1));
      else p.text.push(value);
      continue;
    }
    const negated = op.startsWith('-');
    const name = negated ? op.slice(1) : op;
    const field = name === 'folder' ? 'in' : name === 'tag' ? 'label' : name;
    switch (field) {
      case 'from':
      case 'to':
      case 'cc':
      case 'subject':
      case 'in':
      case 'label':
        if (negated) p.not.push({ field, value });
        else p[field].push(value);
        break;
      case 'text':
        if (negated) p.notText.push(value);
        else p.text.push(value);
        break;
      // JMAP "before" is strictly earlier and "after" is the same time or later, so each one's
      // negation is exactly the other.
      case 'before':
        if (negated) p.after = parseDate(value, 'before');
        else p.before = parseDate(value, 'before');
        break;
      case 'after':
        if (negated) p.before = parseDate(value, 'after');
        else p.after = parseDate(value, 'after');
        break;
      case 'has':
        if (value.toLowerCase() === 'attachment' || value.toLowerCase() === 'attachments') p.hasAttachment = !negated;
        else p.text.push(`${op}:${value}`);
        break;
      case 'is': {
        const v = value.toLowerCase();
        if (v === 'unread') p.unread = !negated;
        else if (v === 'read') p.unread = negated;
        else if (v === 'starred' || v === 'flagged') p.starred = !negated;
        else p.text.push(`${op}:${value}`);
        break;
      }
      default:
        p.text.push(quoted ? value : `${op}:${value}`);
    }
  }
  return p;
}

/** True when the query has nothing in it. */
export function isEmptySearch(p: ParsedSearch): boolean {
  return (
    p.from.length + p.to.length + p.cc.length + p.subject.length + p.text.length + p.notText.length + p.not.length + p.in.length + p.label.length === 0 &&
    p.hasAttachment === null &&
    p.before === null &&
    p.after === null &&
    p.unread === null &&
    p.starred === null
  );
}

/** Build the JMAP FilterOperator/FilterCondition for a parsed query. */
export function searchToFilter(p: ParsedSearch, resolver: SearchResolver): Record<string, unknown> | null {
  const conds: Record<string, unknown>[] = [];
  for (const v of p.from) conds.push({ from: v });
  for (const v of p.to) conds.push({ to: v });
  for (const v of p.cc) conds.push({ cc: v });
  for (const v of p.subject) conds.push({ subject: v });
  for (const v of p.text) conds.push({ text: v });
  for (const v of p.notText) conds.push({ operator: 'NOT', conditions: [{ text: v }] });
  if (p.hasAttachment !== null) conds.push({ hasAttachment: p.hasAttachment });
  const mailboxId = (name: string) => {
    const id = resolver.mailbox(name);
    if (!id) throw new SearchError(`in: there is no folder called "${name}"`);
    return id;
  };
  const labelKeyword = (name: string) => {
    const kw = resolver.label(name);
    if (!kw) throw new SearchError(`label: there is no label called "${name}"`);
    return kw;
  };
  for (const name of p.in) conds.push({ inMailbox: mailboxId(name) });
  for (const name of p.label) conds.push({ hasKeyword: labelKeyword(name) });
  for (const n of p.not) {
    if (n.field === 'in') conds.push({ operator: 'NOT', conditions: [{ inMailbox: mailboxId(n.value) }] });
    else if (n.field === 'label') conds.push({ notKeyword: labelKeyword(n.value) });
    else conds.push({ operator: 'NOT', conditions: [{ [n.field]: n.value }] });
  }
  if (p.before) conds.push({ before: p.before });
  if (p.after) conds.push({ after: p.after });
  if (p.unread === true) conds.push({ notKeyword: '$seen' });
  if (p.unread === false) conds.push({ hasKeyword: '$seen' });
  if (p.starred === true) conds.push({ hasKeyword: '$flagged' });
  if (p.starred === false) conds.push({ notKeyword: '$flagged' });
  if (conds.length === 0) return null;
  if (conds.length === 1) return conds[0];
  return { operator: 'AND', conditions: conds };
}
