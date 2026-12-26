/** RFC 9457-style problem response shared by the proxy and the layouts handler. */
export function problem(status: number, code: string, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ type: 'about:blank', status, code }), {
    status,
    headers: { 'Content-Type': 'application/problem+json', ...extra },
  });
}
