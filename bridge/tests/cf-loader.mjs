// Node module hook: resolve 'cloudflare:workers' to the local stub.
export async function resolve(spec, ctx, next) {
  if (spec === 'cloudflare:workers') return { url: new URL('./cf-stub.mjs', import.meta.url).href, shortCircuit: true };
  return next(spec, ctx);
}
