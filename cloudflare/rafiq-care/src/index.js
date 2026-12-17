function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/health' && request.method === 'GET') {
      return jsonResponse({
        status: 'ok',
        service: 'rafiq-care',
        environment: env.ENVIRONMENT || 'dev',
        backend_configured: Boolean(env.BACKEND_ORIGIN),
        db_placeholder_bound: Boolean(env.DB),
        timestamp: new Date().toISOString(),
      });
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
          503
        );
      }

      const targetUrl = `${origin}${url.pathname}${url.search}`;
      const proxyRequest = new Request(targetUrl, {
        method: request.method,
        headers: request.headers,
        body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
        redirect: 'manual',
      });
      return fetch(proxyRequest);
    }

    return jsonResponse(
      {
        error: {
          code: 'NOT_FOUND',
          message_ar: 'المسار غير موجود',
          message_en: 'Route not found',
        },
      },
      404
    );
  },
};
