// A small in-process fake IMAP server for tests: IMAP4rev1 with UIDPLUS, CONDSTORE, IDLE,
// MOVE, PERMANENTFLAGS and a Gmail-labels mode, each of which can be switched off. It
// listens on 127.0.0.1 only and keeps everything in memory. It implements just what the
// backend sends; anything else gets a BAD response.
//
// Seeding and simulated user actions go through methods on FakeImapServer.

import { createServer, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';

export interface FakeImapFeatures {
  uidplus?: boolean;
  condstore?: boolean;
  move?: boolean;
  idle?: boolean;
  customKeywords?: boolean;
  gmail?: boolean;
}

export interface FakeImapOptions extends FakeImapFeatures {
  username: string;
  password: string;
}

export interface SeedMessage {
  from: string;
  to?: string;
  subject: string;
  text?: string;
  html?: string;
  messageId?: string | null;
  date?: string;
  flags?: string[];
  labels?: string[];
  headers?: Record<string, string>;
  attachments?: { name: string; type: string; size: number }[];
}

interface Content extends Required<Omit<SeedMessage, 'flags' | 'labels' | 'html' | 'messageId'>> {
  html: string | null;
  messageId: string | null;
  gmailId: number;
}

interface Msg {
  uid: number;
  content: Content;
  flags: Set<string>;
  labels: Set<string>;
  modseq: number;
}

interface Box {
  name: string;
  specialUse: string | null;
  uidvalidity: number;
  uidnext: number;
  highestModseq: number;
  messages: Msg[];
}

interface Session {
  socket: Socket;
  authed: boolean;
  selected: Box | null;
  idleTag: string | null;
}

type Token = string | Token[];

const SYSTEM_FLAGS = ['\\Answered', '\\Flagged', '\\Deleted', '\\Seen', '\\Draft'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Atoms keep a following [section]<partial>; quoted strings and literals are plain strings. */
function tokenize(line: string, literals: string[]): Token[] {
  let i = 0;
  const read = (): Token[] => {
    const out: Token[] = [];
    while (i < line.length) {
      const ch = line[i]!;
      if (ch === ' ') i++;
      else if (ch === '(') {
        i++;
        out.push(read());
      } else if (ch === ')') {
        i++;
        return out;
      } else if (ch === '"') {
        let value = '';
        for (i++; line[i] !== '"' && i < line.length; i++) value += line[i] === '\\' ? line[++i] : line[i];
        i++;
        out.push(value);
      } else if (ch === '\u0000') {
        const end = line.indexOf('\u0000', i + 1);
        out.push(literals[Number(line.slice(i + 1, end))]!);
        i = end + 1;
      } else {
        let value = '';
        while (i < line.length && !' ()'.includes(line[i]!)) {
          if (line[i] === '[') {
            const end = line.indexOf(']', i);
            value += line.slice(i, end + 1);
            i = end + 1;
          } else value += line[i++];
        }
        out.push(value);
      }
    }
    return out;
  };
  return read();
}

function quote(value: string | null): string {
  if (value === null) return 'NIL';
  if (/[^\x20-\x7e]/.test(value)) return `{${Buffer.byteLength(value)}}\r\n${value}`;
  return `"${value.replace(/["\\]/g, '\\$&')}"`;
}

function encodedWord(value: string): string {
  return /[^\x20-\x7e]/.test(value) ? `=?utf-8?B?${Buffer.from(value).toString('base64')}?=` : value;
}

function address(value: string): string {
  if (!value) return 'NIL';
  const match = /^(.*?)\s*<(.+)>$/.exec(value);
  const name = match?.[1] ? encodedWord(match[1]) : null;
  const [mailbox, host] = (match?.[2] ?? value).split('@');
  return `((${quote(name)} NIL ${quote(mailbox!)} ${quote(host ?? '')}))`;
}

function internalDate(iso: string): string {
  const d = new Date(iso);
  const two = (n: number): string => String(n).padStart(2, '0');
  return `"${two(d.getUTCDate())}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())} +0000"`;
}

function textPart(subtype: string, body: string): string {
  const encoded = Buffer.from(body);
  return `("TEXT" "${subtype}" ("CHARSET" "utf-8") NIL NIL "8BIT" ${encoded.length} ${body.split('\n').length} NIL NIL NIL NIL)`;
}

function bodyStructure(c: Content): string {
  const main = c.html !== null ? textPart('HTML', c.html) : textPart('PLAIN', c.text);
  if (c.attachments.length === 0) return main;
  const attached = c.attachments.map((a) => {
    const [type, subtype] = a.type.toUpperCase().split('/');
    return `("${type}" "${subtype}" ("NAME" ${quote(a.name)}) NIL NIL "BASE64" ${a.size} NIL ("ATTACHMENT" ("FILENAME" ${quote(a.name)})) NIL NIL)`;
  });
  return `(${main}${attached.join('')} "MIXED" ("BOUNDARY" "b") NIL NIL NIL)`;
}

export class FakeImapServer {
  readonly features: Required<FakeImapFeatures>;
  private readonly username: string;
  private readonly password: string;
  private readonly server: Server;
  private readonly sessions = new Set<Session>();
  private readonly boxes = new Map<string, Box>();
  private modseq = 1;
  private nextValidity = 1000;
  private nextGmailId = 1;
  private clock = Date.parse('2026-01-05T09:00:00Z');
  /** Every command received, without arguments of LOGIN. */
  readonly commands: string[] = [];
  port = 0;

  constructor(opts: FakeImapOptions) {
    this.username = opts.username;
    this.password = opts.password;
    this.features = {
      uidplus: opts.uidplus ?? true,
      condstore: opts.condstore ?? true,
      move: opts.move ?? true,
      idle: opts.idle ?? true,
      customKeywords: opts.customKeywords ?? true,
      gmail: opts.gmail ?? false,
    };
    this.server = createServer((socket) => this.accept(socket));
    this.addMailbox('INBOX');
    if (this.features.gmail) {
      this.addMailbox('[Gmail]', '\\Noselect');
      this.addMailbox('[Gmail]/All Mail', '\\All');
      this.addMailbox('[Gmail]/Sent Mail', '\\Sent');
      this.addMailbox('[Gmail]/Trash', '\\Trash');
    } else {
      this.addMailbox('Archive', '\\Archive');
      this.addMailbox('Trash', '\\Trash');
    }
  }

  start(): Promise<void> {
    return new Promise((resolve) => {
      this.server.listen(0, '127.0.0.1', () => {
        this.port = (this.server.address() as AddressInfo).port;
        resolve();
      });
    });
  }

  stop(): Promise<void> {
    for (const s of this.sessions) s.socket.destroy();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  // ---- seeding and user actions ----

  addMailbox(name: string, specialUse: string | null = null): void {
    this.boxes.set(name, { name, specialUse, uidvalidity: this.nextValidity++, uidnext: 1, highestModseq: this.modseq, messages: [] });
  }

  mailboxNames(): string[] {
    return [...this.boxes.keys()].sort();
  }

  addMessage(folder: string, seed: SeedMessage): number {
    this.clock += 60000;
    const n = this.nextGmailId++;
    const content: Content = {
      from: seed.from,
      to: seed.to ?? 'worker@example.test',
      subject: seed.subject,
      text: seed.text ?? '',
      html: seed.html ?? null,
      messageId: seed.messageId === undefined ? `<m${n}@example.test>` : seed.messageId,
      date: seed.date ?? new Date(this.clock).toISOString(),
      headers: seed.headers ?? {},
      attachments: seed.attachments ?? [],
      gmailId: n,
    };
    return this.put(this.box(folder), content, seed.flags ?? [], seed.labels ?? []);
  }

  uids(folder: string): number[] {
    return this.box(folder).messages.map((m) => m.uid);
  }

  flags(folder: string, uid: number): string[] {
    return [...this.msg(folder, uid).flags].sort();
  }

  labels(folder: string, uid: number): string[] {
    return [...this.msg(folder, uid).labels].sort();
  }

  /** Every copy of a message: folder -> sorted flags (and labels on Gmail). */
  copies(messageId: string): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const box of this.boxes.values()) {
      for (const m of box.messages) {
        if (m.content.messageId === messageId) out[box.name] = [...m.flags, ...[...m.labels].map((l) => `label:${l}`)].sort();
      }
    }
    return out;
  }

  /** The whole account, for "nothing changed" assertions. */
  dump(): string {
    return JSON.stringify(
      [...this.boxes.values()].map((b) => [b.name, b.messages.map((m) => [m.uid, [...m.flags].sort(), [...m.labels].sort()])]),
    );
  }

  setFlags(folder: string, uid: number, flags: string[]): void {
    const box = this.box(folder);
    const msg = this.msg(folder, uid);
    msg.flags = new Set(flags);
    this.bump(box, msg);
    this.notify(box, `* ${box.messages.indexOf(msg) + 1} FETCH (UID ${uid} FLAGS (${flags.join(' ')}))`);
  }

  remove(folder: string, uid: number): void {
    const box = this.box(folder);
    const at = box.messages.findIndex((m) => m.uid === uid);
    box.messages.splice(at, 1);
    this.bump(box);
    this.notify(box, `* ${at + 1} EXPUNGE`);
  }

  move(folder: string, uid: number, target: string): number {
    const msg = this.msg(folder, uid);
    const newUid = this.put(this.box(target), msg.content, [...msg.flags], [...msg.labels]);
    this.remove(folder, uid);
    return newUid;
  }

  /** The server rebuilt the folder: new UIDVALIDITY and new UIDs, same messages. */
  renumber(folder: string): void {
    const box = this.box(folder);
    box.uidvalidity = this.nextValidity++;
    box.uidnext = 100;
    for (const m of box.messages) m.uid = box.uidnext++;
    this.bump(box);
  }

  // ---- internals ----

  private box(name: string): Box {
    const box = this.boxes.get(name);
    if (!box) throw new Error(`no mailbox ${name}`);
    return box;
  }

  private msg(folder: string, uid: number): Msg {
    const msg = this.box(folder).messages.find((m) => m.uid === uid);
    if (!msg) throw new Error(`no message ${uid} in ${folder}`);
    return msg;
  }

  private bump(box: Box, msg?: Msg): void {
    box.highestModseq = ++this.modseq;
    if (msg) msg.modseq = this.modseq;
  }

  private put(box: Box, content: Content, flags: string[], labels: string[]): number {
    const msg: Msg = { uid: box.uidnext++, content, flags: new Set(flags), labels: new Set(labels), modseq: 0 };
    box.messages.push(msg);
    this.bump(box, msg);
    this.notify(box, `* ${box.messages.length} EXISTS`);
    return msg.uid;
  }

  private notify(box: Box, line: string): void {
    for (const s of this.sessions) {
      if (s.selected === box && s.idleTag !== null) s.socket.write(`${line}\r\n`);
    }
  }

  private parseAppended(raw: string, date: string | undefined): Content {
    const cut = raw.indexOf('\r\n\r\n');
    const headers: Record<string, string> = {};
    for (const line of raw.slice(0, cut).replace(/\r\n[ \t]+/g, ' ').split('\r\n')) {
      const colon = line.indexOf(':');
      headers[line.slice(0, colon)] = line
        .slice(colon + 1)
        .trim()
        .replace(/=\?utf-8\?b\?([^?]*)\?=/gi, (_, b64: string) => Buffer.from(b64, 'base64').toString('utf8'));
    }
    return {
      from: headers.From ?? '',
      to: headers.To ?? '',
      subject: headers.Subject ?? '',
      text: raw.slice(cut + 4),
      html: null,
      messageId: headers['Message-ID'] ?? null,
      date: new Date(date ?? headers.Date ?? this.clock).toISOString(),
      headers,
      attachments: [],
      gmailId: this.nextGmailId++,
    };
  }

  private capability(): string {
    const f = this.features;
    return [
      'IMAP4rev1',
      'ENABLE',
      'SPECIAL-USE',
      'LITERAL+',
      ...(f.uidplus ? ['UIDPLUS'] : []),
      ...(f.condstore ? ['CONDSTORE'] : []),
      ...(f.move ? ['MOVE'] : []),
      ...(f.idle ? ['IDLE'] : []),
      ...(f.gmail ? ['X-GM-EXT-1'] : []),
    ].join(' ');
  }

  private accept(socket: Socket): void {
    const session: Session = { socket, authed: false, selected: null, idleTag: null };
    this.sessions.add(session);
    socket.on('error', () => {});
    socket.on('close', () => this.sessions.delete(session));
    let buffer = Buffer.alloc(0);
    let line = '';
    let literals: string[] = [];
    let need = -1;
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (true) {
        if (need >= 0) {
          if (buffer.length < need) return;
          line += `\u0000${literals.push(buffer.subarray(0, need).toString('utf8')) - 1}\u0000`;
          buffer = buffer.subarray(need);
          need = -1;
        }
        const end = buffer.indexOf('\r\n');
        if (end < 0) return;
        const piece = buffer.subarray(0, end).toString('utf8');
        buffer = buffer.subarray(end + 2);
        const literal = /\{(\d+)(\+?)\}$/.exec(piece);
        if (literal) {
          line += piece.slice(0, literal.index);
          need = Number(literal[1]);
          if (!literal[2]) socket.write('+ OK\r\n');
          continue;
        }
        line += piece;
        this.command(session, line, literals);
        line = '';
        literals = [];
      }
    });
    socket.write(`* OK [CAPABILITY ${this.capability()}] fake IMAP ready\r\n`);
  }

  private command(s: Session, line: string, literals: string[]): void {
    const send = (text: string): void => void s.socket.write(`${text}\r\n`);
    if (s.idleTag !== null) {
      if (line.toUpperCase() === 'DONE') {
        send(`${s.idleTag} OK IDLE done`);
        s.idleTag = null;
      }
      return;
    }
    const [tag, first, ...rest] = tokenize(line, literals) as [string, string, ...Token[]];
    let name = first.toUpperCase();
    if (name === 'UID') name = `UID ${(rest.shift() as string).toUpperCase()}`;
    this.commands.push(name);
    const ok = (code = ''): void => send(`${tag} OK ${code}${code ? ' ' : ''}done`);
    const fail = (status: 'NO' | 'BAD', why: string): void => send(`${tag} ${status} ${why}`);

    if (name === 'CAPABILITY') {
      send(`* CAPABILITY ${this.capability()}`);
      return ok();
    }
    if (name === 'LOGIN') {
      if (rest[0] !== this.username || rest[1] !== this.password) return fail('NO', '[AUTHENTICATIONFAILED] invalid credentials');
      s.authed = true;
      return ok(`[CAPABILITY ${this.capability()}]`);
    }
    if (name === 'LOGOUT') {
      send('* BYE');
      ok();
      return void s.socket.end();
    }
    if (name === 'ID') {
      send('* ID NIL');
      return ok();
    }
    if (!s.authed) return fail('NO', 'log in first');

    switch (name) {
      case 'NOOP':
        return ok();
      case 'ENABLE':
        send(`* ENABLED ${this.features.condstore && (rest as string[]).includes('CONDSTORE') ? 'CONDSTORE' : ''}`.trimEnd());
        return ok();
      case 'NAMESPACE':
        send('* NAMESPACE (("" "/")) NIL NIL');
        return ok();
      case 'LIST':
      case 'LSUB': {
        const pattern = rest[1] as string;
        if (pattern === '') {
          send(`* ${name} (\\Noselect) "/" ""`);
          return ok();
        }
        const regex = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/%/g, '[^/]*')}$`);
        for (const box of this.boxes.values()) {
          if (regex.test(box.name)) send(`* ${name} (${box.specialUse ?? ''}) "/" ${quote(box.name)}`);
        }
        return ok();
      }
      case 'CREATE': {
        const box = rest[0] as string;
        if (this.boxes.has(box)) return fail('NO', '[ALREADYEXISTS] exists');
        this.addMailbox(box);
        return ok();
      }
      case 'SUBSCRIBE':
        return ok();
      case 'APPEND': {
        const target = this.boxes.get(rest[0] as string);
        if (!target) return fail('NO', '[TRYCREATE] no such mailbox');
        const flags = Array.isArray(rest[1]) ? (rest[1] as string[]) : [];
        const date = rest.length - (Array.isArray(rest[1]) ? 1 : 0) > 2 ? (rest.at(-2) as string) : undefined;
        const kept = this.features.customKeywords ? flags : flags.filter((f) => f.startsWith('\\'));
        const uid = this.put(target, this.parseAppended(rest.at(-1) as string, date), kept, []);
        return ok(this.features.uidplus ? `[APPENDUID ${target.uidvalidity} ${uid}]` : '');
      }
      case 'SELECT':
      case 'EXAMINE': {
        const box = this.boxes.get(rest[0] as string);
        if (!box) return fail('NO', '[NONEXISTENT] no such mailbox');
        s.selected = box;
        const permitted = [...SYSTEM_FLAGS, ...(this.features.customKeywords ? ['\\*'] : [])].join(' ');
        send(`* FLAGS (${SYSTEM_FLAGS.join(' ')})`);
        send(`* ${box.messages.length} EXISTS`);
        send('* 0 RECENT');
        send(`* OK [PERMANENTFLAGS (${permitted})]`);
        send(`* OK [UIDVALIDITY ${box.uidvalidity}]`);
        send(`* OK [UIDNEXT ${box.uidnext}]`);
        if (this.features.condstore) send(`* OK [HIGHESTMODSEQ ${box.highestModseq}]`);
        return ok(name === 'SELECT' ? '[READ-WRITE]' : '[READ-ONLY]');
      }
      case 'STATUS': {
        const box = this.boxes.get(rest[0] as string);
        if (!box) return fail('NO', 'no such mailbox');
        const values: Record<string, number> = {
          MESSAGES: box.messages.length,
          UIDNEXT: box.uidnext,
          UIDVALIDITY: box.uidvalidity,
          UNSEEN: box.messages.filter((m) => !m.flags.has('\\Seen')).length,
          HIGHESTMODSEQ: box.highestModseq,
        };
        const items = (rest[1] as string[]).map((i) => `${i.toUpperCase()} ${values[i.toUpperCase()] ?? 0}`);
        send(`* STATUS ${quote(box.name)} (${items.join(' ')})`);
        return ok();
      }
      case 'IDLE':
        if (!this.features.idle) return fail('BAD', 'no IDLE');
        s.idleTag = tag;
        return send('+ idling');
    }

    const box = s.selected;
    if (!box) return fail('BAD', `unsupported command ${name}`);
    if (name === 'CLOSE' || name === 'EXPUNGE') {
      this.expunge(s, box, () => true);
      if (name === 'CLOSE') s.selected = null;
      return ok();
    }
    if (name === 'UID SEARCH') {
      send(`* SEARCH ${box.messages.map((m) => m.uid).join(' ')}`.trimEnd());
      return ok();
    }
    const inSet = this.matcher(box, rest[0] as string);
    const picked = box.messages.filter((m) => inSet(m.uid));
    switch (name) {
      case 'UID FETCH': {
        const items = ([rest[1]].flat() as Token[]).filter((t): t is string => typeof t === 'string');
        const raw = rest[1] as Token[];
        const modifiers = (rest[2] as string[] | undefined) ?? [];
        const since = modifiers[0]?.toUpperCase() === 'CHANGEDSINCE' ? Number(modifiers[1]) : null;
        for (const m of picked) {
          if (since !== null && m.modseq <= since) continue;
          send(`* ${box.messages.indexOf(m) + 1} FETCH (${this.fetchItems(m, Array.isArray(raw) ? raw : items)})`);
        }
        return ok();
      }
      case 'UID STORE': {
        const operation = (rest[1] as string).toUpperCase();
        const values = [rest[2]].flat() as string[];
        for (const m of picked) {
          const labels = operation.includes('X-GM-LABELS');
          const target = labels ? m.labels : m.flags;
          for (const value of values) {
            const allowed = labels || operation.startsWith('-') || this.features.customKeywords || value.startsWith('\\');
            if (!allowed) continue;
            if (operation.startsWith('-')) target.delete(value);
            else target.add(value);
          }
          this.bump(box, m);
        }
        return ok();
      }
      case 'UID COPY':
      case 'UID MOVE': {
        if (name === 'UID MOVE' && !this.features.move) return fail('BAD', 'no MOVE');
        const target = this.boxes.get(rest[1] as string);
        if (!target) return fail('NO', '[TRYCREATE] no such mailbox');
        const from = picked.map((m) => m.uid);
        const to = picked.map((m) =>
          this.put(target, m.content, this.features.customKeywords ? [...m.flags] : [...m.flags].filter((f) => f.startsWith('\\')), [...m.labels]),
        );
        const code = this.features.uidplus && from.length > 0 ? `[COPYUID ${target.uidvalidity} ${from.join(',')} ${to.join(',')}]` : '';
        if (name === 'UID MOVE') {
          if (code) send(`* OK ${code} moved`);
          this.expunge(s, box, (m) => from.includes(m.uid), false);
          return ok();
        }
        return ok(code);
      }
      case 'UID EXPUNGE':
        if (!this.features.uidplus) return fail('BAD', 'no UIDPLUS');
        this.expunge(s, box, (m) => inSet(m.uid));
        return ok();
      default:
        return fail('BAD', `unsupported command ${name}`);
    }
  }

  private expunge(s: Session, box: Box, include: (m: Msg) => boolean, deletedOnly = true): void {
    for (let i = box.messages.length - 1; i >= 0; i--) {
      const m = box.messages[i]!;
      if (!include(m) || (deletedOnly && !m.flags.has('\\Deleted'))) continue;
      box.messages.splice(i, 1);
      this.bump(box);
      s.socket.write(`* ${i + 1} EXPUNGE\r\n`);
      this.notify(box, `* ${i + 1} EXPUNGE`);
    }
  }

  private matcher(box: Box, set: string): (uid: number) => boolean {
    const top = box.messages.at(-1)?.uid ?? 0;
    const ranges = set.split(',').map((part) => {
      const [a, b] = part.split(':').map((v) => (v === '*' ? top : Number(v)));
      return b === undefined ? [a!, a!] : [Math.min(a!, b), Math.max(a!, b)];
    });
    return (uid) => ranges.some(([a, b]) => uid >= a! && uid <= b!);
  }

  private fetchItems(m: Msg, requested: Token[]): string {
    const c = m.content;
    const out: string[] = [];
    for (const item of requested) {
      if (typeof item !== 'string') continue;
      const upper = item.toUpperCase();
      if (upper === 'UID') out.push(`UID ${m.uid}`);
      else if (upper === 'FLAGS') out.push(`FLAGS (${[...m.flags].join(' ')})`);
      else if (upper === 'MODSEQ') out.push(`MODSEQ (${m.modseq})`);
      else if (upper === 'RFC822.SIZE') out.push(`RFC822.SIZE ${Buffer.byteLength(c.html ?? c.text) + 200}`);
      else if (upper === 'INTERNALDATE') out.push(`INTERNALDATE ${internalDate(c.date)}`);
      else if (upper === 'X-GM-MSGID') out.push(`X-GM-MSGID ${c.gmailId}`);
      else if (upper === 'X-GM-LABELS') out.push(`X-GM-LABELS (${[...m.labels].map((l) => (l.startsWith('\\') ? l : quote(l))).join(' ')})`);
      else if (upper === 'BODYSTRUCTURE') out.push(`BODYSTRUCTURE ${bodyStructure(c)}`);
      else if (upper === 'ENVELOPE') {
        const from = address(c.from);
        out.push(
          `ENVELOPE (${quote(c.date)} ${quote(encodedWord(c.subject))} ${from} ${from} ${from} ${address(c.to)} NIL NIL NIL ${quote(c.messageId)})`,
        );
      } else if (upper.startsWith('BODY.PEEK[')) {
        const section = item.slice(10, item.lastIndexOf(']'));
        const partial = /<(\d+)\.(\d+)>$/.exec(item);
        let body: Buffer;
        if (section.toUpperCase().startsWith('HEADER.FIELDS')) {
          const wanted = section.slice(section.indexOf('(') + 1, section.indexOf(')')).split(' ').map((h) => h.toLowerCase());
          const lines = Object.entries(c.headers).filter(([h]) => wanted.includes(h.toLowerCase()));
          body = Buffer.from(`${lines.map(([h, v]) => `${h}: ${encodedWord(v)}\r\n`).join('')}\r\n`);
        } else body = Buffer.from(c.html ?? c.text);
        if (partial) body = body.subarray(Number(partial[1]), Number(partial[1]) + Number(partial[2]));
        out.push(`BODY[${section}]${partial ? `<${partial[1]}>` : ''} {${body.length}}\r\n${body.toString('utf8')}`);
      }
    }
    return out.join(' ');
  }
}
