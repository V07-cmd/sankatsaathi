'use strict';

// Zero-dependency bounded sliding-window rate limiter using Express req.ip
function createRateLimiter({ windowMs = 60 * 1000, max = 60, maxBuckets = 10000, name = 'api' } = {}) {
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
    // Use req.ip (respects Express `trust proxy` only when explicitly configured) — never trust raw X-Forwarded-For!
    const key = String(req.ip || req.socket?.remoteAddress || 'unknown').slice(0, 128);
    const now = Date.now();
    const cutoff = now - windowMs;
    const prev = (buckets.get(key) || []).filter((t) => t > cutoff);

    if (prev.length >= max) {
      const retryAfterSec = Math.max(1, Math.ceil((prev[0] + windowMs - now) / 1000));
      res.set('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        error: `Too many ${name} requests. Please retry in ${retryAfterSec}s.`
      });
    }

    if (!buckets.has(key) && buckets.size >= maxBuckets) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey !== undefined) buckets.delete(oldestKey);
    }
    prev.push(now);
    buckets.set(key, prev);
    next();
  };
}

module.exports = { createRateLimiter };
