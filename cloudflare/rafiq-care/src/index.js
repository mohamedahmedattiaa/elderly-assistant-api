const CORS_HEADERS = Object.freeze({
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'access-control-allow-headers':
    'Content-Type, Authorization, Idempotency-Key, X-Idempotency-Key, X-Request-Id',
});

function jsonResponse(payload, status = 200, method = 'GET') {
  return new Response(method === 'HEAD' ? null : JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
    },
  });
}

async function checkDatabase(db) {
  if (!db) {
    return 'unbound';
  }
  if (typeof db.prepare !== 'function') {
    return 'bound';
  }
  try {
    await db.prepare('SELECT 1 AS ok').first();
    return 'ok';
  } catch {
    return 'error';
  }
}

export default {
  async fetch(request, env, _ctx, fetchImpl = fetch) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (
      url.pathname === '/favicon.ico' &&
      (request.method === 'GET' || request.method === 'HEAD')
    ) {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (url.pathname === '/' && (request.method === 'GET' || request.method === 'HEAD')) {
      return jsonResponse(
        {
          status: 'ok',
          service: 'rafiq-care',
          environment: env.ENVIRONMENT || 'dev',
          backend_configured: Boolean(env.BACKEND_ORIGIN),
          endpoints: {
            health: '/health',
            api: '/api/*',
          },
          timestamp: new Date().toISOString(),
        },
        200,
        request.method
      );
    }

    if (url.pathname === '/health' && (request.method === 'GET' || request.method === 'HEAD')) {
      const dbStatus = await checkDatabase(env.DB);
      const isError = dbStatus === 'error';

      return jsonResponse(
        {
          status: isError ? 'degraded' : 'ok',
          service: 'rafiq-care',
          environment: env.ENVIRONMENT || 'dev',
          backend_configured: Boolean(env.BACKEND_ORIGIN),
          db_placeholder_bound: Boolean(env.DB),
          db_status: dbStatus,
          timestamp: new Date().toISOString(),
        },
        isError ? 503 : 200,
        request.method
      );
    }

    if (url.pathname.startsWith('/api/')) {
      const origin = (env.BACKEND_ORIGIN || '').replace(/\/+$/, '');
      if (!origin) {
        return jsonResponse(
          {
            error: {
              code: 'BACKEND_ORIGIN_NOT_CONFIGURED',
              message_ar: 'لم يتم ربط الخادم الخلفي بعد',
              message_en: 'Backend origin is not configured yet',
            },
          },
          503,
          request.method
        );
      }

      const headers = new Headers(request.headers);
      headers.delete('host');
      headers.set('x-forwarded-host', url.host);
      headers.set('x-forwarded-proto', url.protocol.replace(':', ''));

      const targetUrl = `${origin}${url.pathname}${url.search}`;
      const proxyRequest = new Request(targetUrl, {
        method: request.method,
        headers,
        body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
        redirect: 'manual',
      });

      try {
        return await fetchImpl(proxyRequest);
      } catch {
        return jsonResponse(
          {
            error: {
              code: 'BACKEND_UNAVAILABLE',
              message_ar: 'تعذر الاتصال بالخادم الخلفي حالياً',
              message_en: 'Upstream backend service is currently unavailable',
            },
          },
          503,
          request.method
        );
      }
    }

    return jsonResponse(
      {
        error: {
          code: 'NOT_FOUND',
          message_ar: 'المسار غير موجود',
          message_en: 'Route not found',
        },
      },
      404,
      request.method
    );
  },
};
