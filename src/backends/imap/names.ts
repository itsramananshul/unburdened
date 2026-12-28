// Name mapping between the neutral model and IMAP: keywords <-> flags, and mailbox names
// that contain the server's hierarchy delimiter. See docs-imap.md.

const SYSTEM_TO_KEYWORD: Record<string, string> = {
  '\\seen': '$seen',
  '\\flagged': '$flagged',
  '\\answered': '$answered',
  '\\draft': '$draft',
};
const KEYWORD_TO_SYSTEM: Record<string, string> = {
  $seen: '\\Seen',
  $flagged: '\\Flagged',
  $answered: '\\Answered',
  $draft: '\\Draft',
};

/** Characters written to the server unchanged; every other byte becomes &hh. */
const SAFE_CHAR = /^[a-z0-9$_\-./:+=!#',;@^~]$/;

export function keywordToFlag(keyword: string): string {
  const lower = keyword.toLowerCase();
  const system = KEYWORD_TO_SYSTEM[lower];
  if (system) return system;
  let out = '';
  for (const ch of lower) {
    if (SAFE_CHAR.test(ch)) out += ch;
    else for (const byte of Buffer.from(ch, 'utf8')) out += `&${byte.toString(16).padStart(2, '0')}`;
  }
  return out;
}

/** The keyword for a server flag, or null for flags that are not keywords (\Deleted, \Recent). */
export function flagToKeyword(flag: string): string | null {
  const lower = flag.toLowerCase();
  if (lower.startsWith('\\')) return SYSTEM_TO_KEYWORD[lower] ?? null;
  return lower.replace(/(?:&[0-9a-f]{2})+/g, (run) =>
    Buffer.from(run.replaceAll('&', ''), 'hex').toString('utf8'),
  );
}

export function flagsToKeywords(flags: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const flag of flags) {
    const keyword = flagToKeyword(flag);
    if (keyword !== null) out.add(keyword);
  }
  return [...out].sort();
}

/** Look-alike characters standing in for the hierarchy delimiter inside one mailbox name. */
const LOOKALIKE: Record<string, string> = { '/': '\u2215', '.': '\u2024', '\\': '\u29f5' };

export function encodeMailboxName(name: string, delimiter: string): string {
  const stand = LOOKALIKE[delimiter];
  return stand ? name.replaceAll(delimiter, stand) : name;
}

export function decodeMailboxName(name: string, delimiter: string): string {
  const stand = LOOKALIKE[delimiter];
  return stand ? name.replaceAll(stand, delimiter) : name;
}
