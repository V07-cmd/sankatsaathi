'use strict';

// Zero-dependency sliding-window per-IP rate limiter
function createRateLimiter({ windowMs = 60 * 1000, max = 60, name = 'api' } = {}) {
  const buckets = new Map();

  // Periodic cleanup to keep memory bounded
  const timer = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [key, timestamps] of buckets.entries()) {
      const recent = timestamps.filter((t) => t > cutoff);
      if (recent.length) buckets.set(key, recent);
      else buckets.delete(key);
    }
  }, Math.max(30000, windowMs));
  if (typeof timer.unref === 'function') timer.unref();

  return function rateLimitMiddleware(req, res, next) {
    const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
    const now = Date.now();
    const cutoff = now - windowMs;
    const prev = (buckets.get(ip) || []).filter((t) => t > cutoff);

    if (prev.length >= max) {
      const retryAfterSec = Math.max(1, Math.ceil((prev[0] + windowMs - now) / 1000));
      res.set('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        error: `Too many ${name} requests. Please retry in ${retryAfterSec}s.`
      });
    }

    prev.push(now);
    buckets.set(ip, prev);
    next();
  };
}

module.exports = { createRateLimiter };
