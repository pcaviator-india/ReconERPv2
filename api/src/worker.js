// Cloudflare Worker entry point for RECON ERP API
// Uses cloudflare:node httpServerHandler to bridge Express → Workers fetch API
globalThis.__IS_CF_WORKER__ = true;
process.env.CF_WORKER = 'true';

import './pdfkit-worker-init.js';
import { httpServerHandler } from 'cloudflare:node';
import app from './index.js';
import { Database } from './db.js';

if (globalThis.__PDFKIT_TEMP_DOCUMENT__) {
  delete globalThis.document;
  delete globalThis.__PDFKIT_TEMP_DOCUMENT__;
}

const PORT = 8080;
app.listen(PORT);

const handler = httpServerHandler({ port: PORT });

export default {
  async fetch(request, env, ctx) {
    // Inject D1 database binding into Express app.locals so routes can access it
    if (env && env.DB) {
      app.locals.db = new Database(env);
    }

    // Inject R2 bucket binding into Express app.locals so routes can access it
    if (env && env.RECON_STORAGE) {
      app.locals.r2 = env.RECON_STORAGE;
    }

    // Inject Cloudflare env vars into process.env for JWT and other middleware
    const jwtSecret = env && (env.JWT_SIGNING_SECRET || env.JWT_SECRET);
    if (jwtSecret) {
      process.env.JWT_SECRET = jwtSecret;
    }
    if (env && env.JWT_EXPIRES_IN) {
      process.env.JWT_EXPIRES_IN = env.JWT_EXPIRES_IN;
    }
    if (env && env.API_BASE_URL) {
      process.env.API_BASE_URL = env.API_BASE_URL;
    }
    for (const key of [
      'GRAPH_TENANT_ID',
      'GRAPH_CLIENT_ID',
      'GRAPH_CLIENT_SECRET',
    ]) {
      if (env && env[key]) process.env[key] = env[key];
    }

    return handler.fetch(request, env, ctx);
  }
};
