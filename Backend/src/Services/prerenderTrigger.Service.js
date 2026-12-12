import fs from 'node:fs';
import path from 'node:path';
import { fork } from 'node:child_process';

const SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/i;
const VALID_ACTIONS = new Set(['publish', 'update', 'unpublish', 'delete']);
const PRERENDER_TIMEOUT_MS = 20_000;

// Serialize prerender tasks so concurrent publishes/updates never race
// when rewriting /reviews/index.html or sitemap.xml.
let prerenderQueue = Promise.resolve();

function resolveFrontendDir() {
  if (process.env.FRONTEND_DIR && process.env.FRONTEND_DIR.trim()) {
    return path.resolve(process.env.FRONTEND_DIR.trim());
  }
  // Default sibling workspace layout: <parent>/speed/Backend -> <parent>/webanalyticsFrontend
  return path.resolve(import.meta.dirname, '..', '..', '..', 'webanalyticsFrontend');
}

function resolveApiBase() {
  if (process.env.PRERENDER_API_BASE && process.env.PRERENDER_API_BASE.trim()) {
    return process.env.PRERENDER_API_BASE.trim().replace(/\/+$/, '');
  }
  const numericPort = Number(process.env.PORT);
  const port = Number.isInteger(numericPort) && numericPort > 0 && numericPort < 65536 ? numericPort : 5000;
  return `http://127.0.0.1:${port}`;
}

function runPrerenderChild(slug, action, options = {}) {
  const frontendDir = resolveFrontendDir();
  const scriptPath = path.join(frontendDir, 'scripts', 'prerender-review.js');

  if (!fs.existsSync(scriptPath)) {
    console.warn(`[Prerender] Script not found at "${scriptPath}". Skipping on-demand prerender for /reviews/${slug}.`);
    return Promise.resolve(false);
  }

  const args = [slug, action];
  if (options.oldSlug && SLUG_REGEX.test(options.oldSlug)) {
    args.push(`--old-slug=${options.oldSlug}`);
  }

  const childEnv = {
    ...process.env,
    NODE_ENV: 'production',
    FRONTEND_DIR: frontendDir,
    PRERENDER_API_BASE: resolveApiBase(),
  };

  if (process.env.FRONTEND_DIST_DIR && process.env.FRONTEND_DIST_DIR.trim()) {
    childEnv.FRONTEND_DIST_DIR = path.resolve(process.env.FRONTEND_DIST_DIR.trim());
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };

    try {
      const child = fork(scriptPath, args, {
        cwd: frontendDir,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        env: childEnv,
      });

      const timer = setTimeout(() => {
        console.error(`[Prerender] Timed out after ${PRERENDER_TIMEOUT_MS}ms for /reviews/${slug} (${action})`);
        child.kill('SIGTERM');
        finish(false);
      }, PRERENDER_TIMEOUT_MS);

      child.stdout?.on('data', (chunk) => {
        const msg = chunk.toString().trim();
        if (msg) console.log(`[Prerender:${slug}] ${msg}`);
      });

      child.stderr?.on('data', (chunk) => {
        const msg = chunk.toString().trim();
        if (msg) console.error(`[Prerender:${slug}] ${msg}`);
      });

      child.on('exit', (code) => {
        clearTimeout(timer);
        if (code === 0) {
          console.log(`[Prerender] Successfully prerendered /reviews/${slug} (action: ${action})`);
          finish(true);
        } else {
          console.error(`[Prerender] Failed for /reviews/${slug} (action: ${action}, exit code: ${code})`);
          finish(false);
        }
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        console.error(`[Prerender] Fork error for /reviews/${slug}:`, err.message);
        finish(false);
      });
    } catch (err) {
      console.error(`[Prerender] Failed to launch prerender for /reviews/${slug}:`, err.message);
      finish(false);
    }
  });
}

/**
 * Queues non-blocking on-demand prerendering for a hosting review page.
 * Never throws or delays the HTTP response.
 *
 * @param {string} slug
 * @param {'publish'|'update'|'unpublish'|'delete'} [action='publish']
 * @param {{ oldSlug?: string }} [options]
 */
export function triggerPrerender(slug, action = 'publish', options = {}) {
  if (process.env.PRERENDER_ENABLED === 'false') {
    return;
  }

  const cleanSlug = typeof slug === 'string' ? slug.trim() : '';
  if (!cleanSlug || !SLUG_REGEX.test(cleanSlug)) {
    console.warn(`[Prerender] Skipping invalid slug: "${slug}"`);
    return;
  }

  if (!VALID_ACTIONS.has(action)) {
    console.warn(`[Prerender] Skipping invalid action: "${action}"`);
    return;
  }

  prerenderQueue = prerenderQueue
    .then(() => runPrerenderChild(cleanSlug, action, options))
    .catch((err) => {
      console.error(`[Prerender] Unexpected queue error for /reviews/${cleanSlug}:`, err.message);
    });
}
