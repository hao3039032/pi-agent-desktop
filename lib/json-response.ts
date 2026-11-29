/**
 * Return JSON bytes, leaving HTTP content negotiation and compression to Next.
 * Next's Node response adapter removes handler-supplied framing/encoding
 * headers before sending a response. Pre-compressing here therefore makes
 * clients decode gzip bytes as JSON (or receive a doubly-compressed body).
 * Keep the request argument for callers; it no longer selects an encoding.
 */
export function jsonResponse(
  request: Request,
  data: unknown,
  init: ResponseInit = {},
): Response {
  void request;
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json; charset=utf-8");
  // The new JSON body cannot inherit another body's framing or encoding.
  headers.delete("Content-Encoding");
  headers.delete("Content-Length");
  headers.delete("Transfer-Encoding");
  return new Response(JSON.stringify(data), { ...init, headers });
}
