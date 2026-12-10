// Cloudflare Pages Function: same-origin proxy to Koios' public API.
// Koios answers the CORS preflight but not the request itself with
// Access-Control-Allow-Origin, so a browser cannot call it directly.
//   /koios/<network>/<endpoint>  →  https://<network>.koios.rest/api/v1/<endpoint>
const HOSTS: Record<string, string> = {
  preprod: "https://preprod.koios.rest/api/v1",
  preview: "https://preview.koios.rest/api/v1",
  mainnet: "https://api.koios.rest/api/v1",
};

export const onRequest = async (context: {
  request: Request;
  params: { path?: string[] };
}): Promise<Response> => {
  const [network, ...rest] = context.params.path ?? [];
  const base = network ? HOSTS[network] : undefined;
  if (!base) return new Response("unknown network", { status: 404 });
  const target = `${base}/${rest.join("/")}${new URL(context.request.url).search}`;
  const headers = new Headers({ accept: "application/json" });
  const type = context.request.headers.get("content-type");
  if (type) headers.set("content-type", type);
  // Never forward Authorization: Mesh sends "Bearer undefined" without a token.
  const method = context.request.method;
  const res = await fetch(target, {
    method,
    headers,
    body: method === "GET" || method === "HEAD" ? undefined : await context.request.text(),
  });
  return new Response(res.body, {
    status: res.status,
    headers: { "content-type": res.headers.get("content-type") ?? "application/json" },
  });
};
