// Minimal stand-in for 'cloudflare:workers' so worker/index.js runs under Node.
export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
