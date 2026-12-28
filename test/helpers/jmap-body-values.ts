// Shared by the fake JMAP servers: how Email/get fills in bodyValues.
/**
 * Which body values Email/get fills in (RFC 8621 4.2): none unless the request asks with
 * fetchTextBodyValues, fetchHTMLBodyValues or fetchAllBodyValues, like a real server.
 */
export interface BodyFetch {
  text: boolean;
  html: boolean;
  maxBytes: number;
}

export function bodyFetchFrom(args: Record<string, any>): BodyFetch {
  const allValues = args.fetchAllBodyValues === true;
  const maxBytes = typeof args.maxBodyValueBytes === 'number' && args.maxBodyValueBytes > 0 ? args.maxBodyValueBytes : 0;
  return { text: allValues || args.fetchTextBodyValues === true, html: allValues || args.fetchHTMLBodyValues === true, maxBytes };
}

export function bodyValue(value: string, fetch: BodyFetch): { value: string; isEncodingProblem: boolean; isTruncated: boolean } {
  if (fetch.maxBytes > 0 && Buffer.byteLength(value, 'utf8') > fetch.maxBytes) {
    let cut = Buffer.from(value, 'utf8').subarray(0, fetch.maxBytes).toString('utf8');
    if (cut.endsWith('\uFFFD')) cut = cut.slice(0, -1);
    return { value: cut, isEncodingProblem: false, isTruncated: true };
  }
  return { value, isEncodingProblem: false, isTruncated: false };
}
