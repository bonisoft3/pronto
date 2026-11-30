// The rollback keeps an older entry's behavior while serving addressed bytes
// before origin substitution or navigation fallback can rewrite them.
export function retainedAssetWorker(previous) {
  return {
    ...previous,
    async fetch(request, env, ctx) {
      const pathname = new URL(request.url).pathname;
      if (!['GET', 'HEAD'].includes(request.method) || !/\/_immutable-[a-f0-9]{64}-[^/]+$/.test(pathname)) {
        return previous.fetch(request, env, ctx);
      }
      const response = await env.ASSETS.fetch(request);
      const result = new Response(request.method === 'HEAD' ? null : response.body, response);
      result.headers.set('cache-control', response.status === 200 ? 'public, max-age=31536000, immutable' : 'no-store');
      return result;
    },
  };
}
