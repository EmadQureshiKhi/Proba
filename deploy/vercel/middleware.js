/* global Headers, Response */
// Vercel routing middleware, on the join request only. Vercel knows each visitor's country from their IP but does
// not pass it to an API outside Vercel, so this copies it onto the request as x-proba-ip-country before the /api
// rewrite sends it to Proba's API. Every other header goes on unchanged; nothing else passes through here.
export const config = { matcher: "/api/campaigns/:id/enroll" };

export default function middleware(request) {
  const country = request.headers.get("x-vercel-ip-country");
  if (!country) return undefined;
  const headers = new Headers({ "x-middleware-next": "1" });
  const keys = [];
  for (const [key, value] of request.headers) {
    headers.set(`x-middleware-request-${key}`, value);
    keys.push(key);
  }
  headers.set("x-middleware-request-x-proba-ip-country", country);
  keys.push("x-proba-ip-country");
  headers.set("x-middleware-override-headers", keys.join(","));
  return new Response(null, { headers });
}
