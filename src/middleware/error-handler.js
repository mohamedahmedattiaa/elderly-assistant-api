export class AppError extends Error {
  constructor(status, code, messageAr, messageEn) {
    super(messageEn);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.messageAr = messageAr;
    this.messageEn = messageEn;
  }
}

export function createAppError(status, code, messageAr, messageEn) {
  return new AppError(status, code, messageAr, messageEn);
}

export function notFoundHandler(_req, _res, next) {
  next(
    new AppError(404, 'NOT_FOUND', 'المسار المطلوب غير موجود', 'Requested endpoint was not found')
  );
}

export function errorHandler(err, _req, res, _next) {
  console.log('[ERROR HANDLER REACHED]');

  if (err instanceof AppError) {
    return res.status(err.status).json({
      error: {
        code: err.code,
        message_ar: err.messageAr,
        message_en: err.messageEn,
      },
    });
  }

  if (err?.name === 'ZodError') {
    return res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message_ar: 'البيانات المدخلة غير صالحة',
        message_en: 'Invalid request payload',
      },
    });
  }

  console.error('[SERVER ERROR]', err);

  return res.status(500).json({
    error: {
      code: 'INTERNAL_ERROR',
      message_ar: 'حدث خطأ غير متوقع في الخادم',
      message_en: 'An unexpected server error occurred',
    },
  });
}
