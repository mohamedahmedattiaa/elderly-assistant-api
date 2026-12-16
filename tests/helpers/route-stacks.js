// Walks the real app's Express 5 router stack so inventories survive file moves.
import { createApp } from '../../src/app.js';

const DEMO3_MOUNTS = new Set([
  '/api/reminders',
  '/api/appointments',
  '/api/checkins',
  '/api/hospitals',
  '/api/elders',
  '/api/locations',
  '/api/notifications',
  '/api/way-home',
]);

function joinPath(mount, path) {
  return `${mount}${path === '/' ? '' : path}`;
}

// Returns [{ method, path, chain: [middlewareName, ...] }] for DEMO-3 routes.
export async function collectRoutes() {
  const app = createApp();
  const routes = [];
  for (const layer of app.router.stack) {
    if (layer.name !== 'router' || !DEMO3_MOUNTS.has(layer.rawPath)) continue;
    for (const inner of layer.handle.stack) {
      if (!inner.route) continue;
      const path = joinPath(layer.rawPath, inner.route.path);
      // DEMO-4 emergency contacts share the /api/elders mount and are out of scope.
      if (path.includes('/emergency-contacts')) continue;
      for (const method of Object.keys(inner.route.methods)) {
        routes.push({
          method: method.toUpperCase(),
          path,
          chain: inner.route.stack.map((l) => l.name || l.handle.name || 'anonymous'),
        });
      }
    }
  }
  return routes;
}

export function mountOrder() {
  const app = createApp();
  return app.router.stack.filter((l) => l.name === 'router').map((l) => l.rawPath);
}
