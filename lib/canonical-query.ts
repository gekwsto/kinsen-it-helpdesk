/**
 * Order-insensitive canonical form of a query string — shared by a server
 * page (the query it rendered for) and useUrlFilterNavigation (the committed
 * URL), so the two can be compared exactly. Plain module: callable on both
 * the server and the client.
 */
export function canonicalQuery(input: URLSearchParams | Record<string, string | string[] | undefined>): string {
  const pairs: [string, string][] = [];
  if (input instanceof URLSearchParams) input.forEach((v, k) => pairs.push([k, v]));
  else for (const [k, v] of Object.entries(input)) for (const one of Array.isArray(v) ? v : v === undefined ? [] : [v]) pairs.push([k, one]);
  return pairs.sort(([a, x], [b, y]) => (a === b ? x.localeCompare(y) : a.localeCompare(b))).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
}
