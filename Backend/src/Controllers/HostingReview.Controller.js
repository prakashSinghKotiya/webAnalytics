import { z } from 'zod';
import { Prisma } from '@prisma/client';

import {
  computeProviderStats,
  listProviders,
  listProviderMonitors,
  validateProviderMonitorIds,
  MIN_CHECKS,
} from '../Services/Hostingreview.Service.js';
import { prisma } from '../config/db.prismaSQL.js';
import { safelyDeleteLocalImage } from '../Middleware/upload.Mw.js';
import { triggerPrerender } from '../Services/prerenderTrigger.Service.js';

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

export const RESERVED_REVIEW_SLUGS = Object.freeze(
  new Set(['admin', 'api', 'providers', 'all', 'create', 'refresh-stats', 'publish', 'comments', 'bulk'])
);

const slugify = (s) => {
  const base = s.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 200);
  if (RESERVED_REVIEW_SLUGS.has(base) || base === 'admin') {
    return `${base}-review`;
  }
  return base;
};

const sendError = (res, status, message, details) =>
  res.status(status).json({ success: false, message, ...(details ? { details } : {}) });

/**
 * Handles known Prisma errors and sends the appropriate HTTP response.
 * Returns true if the error was handled, false otherwise.
 */
function handlePrismaError(err, res) {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2002') {
      sendError(res, 409, 'A review for this provider already exists');
      return true;
    }
    if (err.code === 'P2025') {
      sendError(res, 404, 'Review not found');
      return true;
    }
  }
  return false;
}

/**
 * Wraps an async route handler with unified error handling.
 * Prisma known errors are handled inline; unknown errors are forwarded to Express.
 */
const wrap = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (handlePrismaError(err, res)) return;
    console.error('[HostingReview]', err);
    next(err);
  }
};

const parseId = (raw) => {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
};

/**
 * Parse a monitorIds query parameter (?monitorIds=1,2,3 or ?monitorIds=1&monitorIds=2)
 * into a deduplicated array of positive integers. Returns { valid: false } on malformed tokens.
 */
function parseMonitorIdsQuery(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return { valid: true, ids: [] };
  }
  const tokens = (Array.isArray(raw) ? raw : [raw])
    .flatMap((v) => String(v).split(','))
    .map((s) => s.trim())
    .filter(Boolean);

  if (!tokens.length) return { valid: true, ids: [] };

  const ids = [];
  for (const token of tokens) {
    if (!/^\d+$/.test(token)) return { valid: false, ids: [] };
    const n = Number(token);
    if (!Number.isInteger(n) || n <= 0) return { valid: false, ids: [] };
    ids.push(n);
  }
  return { valid: true, ids: [...new Set(ids)] };
}

/**
 * Compare two integer arrays as sets (order-insensitive).
 */
function sameIdSet(a = [], b = []) {
  const sa = new Set(Array.isArray(a) ? a.map(Number) : []);
  const sb = new Set(Array.isArray(b) ? b.map(Number) : []);
  if (sa.size !== sb.size) return false;
  for (const id of sa) {
    if (!sb.has(id)) return false;
  }
  return true;
}

/**
 * Invalidate all cached live-stats entries for a given providerKey.
 */
function invalidateProviderStatsCache(providerKey) {
  const prefix = `${providerKey}:`;
  for (const key of statsCache.keys()) {
    if (key === providerKey || key.startsWith(prefix)) {
      statsCache.delete(key);
    }
  }
}

/**
 * Safely parses and bounds pagination parameters from req.query.
 * Handles negative values, non-numeric strings, and sets bounded defaults.
 * Supports `all=true` or `paginate=false` to bypass pagination if required by admin dropdowns.
 */
export const parsePagination = (query = {}, defaultLimit = 10, maxLimit = 100) => {
  const isAll = query?.all === 'true' || query?.paginate === 'false';
  const page = Math.max(1, parseInt(query?.page, 10) || 1);
  const limit = isAll
    ? maxLimit
    : Math.min(maxLimit, Math.max(1, parseInt(query?.limit, 10) || defaultLimit));
  const skip = (page - 1) * limit;
  return { page, limit, skip, isAll };
};

/**
 * Builds standard compact pagination metadata.
 */
export const buildPagination = (total, page, limit, isAll = false) => {
  const effectiveLimit = isAll ? (total || 1) : limit;
  const totalPages = isAll ? (total > 0 ? 1 : 0) : (Math.ceil(total / effectiveLimit) || 0);
  const currentPage = isAll ? 1 : page;

  return {
    page: currentPage,
    limit: effectiveLimit,
    total,
    totalPages,
    hasNextPage: isAll ? false : currentPage < totalPages,
    hasPrevPage: isAll ? false : currentPage > 1,
  };
};

/* ------------------------------------------------------------------ */
/* Zod validation schemas                                              */
/* ------------------------------------------------------------------ */

/**
 * editorial: all fields that an admin can write/edit.
 * providerKey is intentionally excluded — it is derived from live monitor data,
 * not supplied by the admin on updates.
 */
const editorial = z.object({
  title:              z.string().trim().min(5).max(200),
  reviewText:         z.string().trim().min(50).max(50_000),
  providerName:       z.string().trim().min(1).max(255),
  rating:             z.number().min(0).max(5),
  pros:               z.array(z.string().trim().min(1).max(300)).max(15),
  cons:               z.array(z.string().trim().min(1).max(300)).max(15),
  extra:              z.record(z.string(), z.unknown()),
  image:              z.string().trim().nullable().optional(),
  selectedMonitorIds: z.array(z.number().int().positive()).max(500).optional(),
});

/**
 * createSchema: title + reviewText are required; providerKey is required to
 * identify which provider's stats to pull. Everything else is optional.
 */
const createSchema = z.object({
  title:              z.string().trim().min(5).max(200),
  reviewText:         z.string().trim().min(50).max(50_000),
  providerKey:        z.string().trim().min(1).max(255),
  providerName:       z.string().trim().min(1).max(255).optional(),
  rating:             z.number().min(0).max(5).optional(),
  pros:               z.array(z.string().trim().min(1).max(300)).max(15).optional(),
  cons:               z.array(z.string().trim().min(1).max(300)).max(15).optional(),
  extra:              z.record(z.string(), z.unknown()).optional(),
  image:              z.string().trim().nullable().optional(),
  selectedMonitorIds: z.array(z.number().int().positive()).max(500).optional(),
});

/**
 * updateSchema: all editorial fields are optional; strict() rejects unknown keys
 * so the client cannot inject providerKey, stats, adminId, etc.
 */
const updateSchema = editorial.partial().strict();

/**
 * Normalizes request body fields when received via multipart/form-data or application/json.
 * In multipart/form-data, numbers, JSON arrays, and JSON objects arrive as string values.
 */
function normalizeReviewRequestBody(req) {
  const body = { ...(req.body || {}) };

  // Parse rating if passed as string
  if (typeof body.rating === 'string' && body.rating.trim() !== '') {
    const num = Number(body.rating);
    if (!Number.isNaN(num)) {
      body.rating = num;
    }
  }

  // Parse pros array from JSON string if needed
  if (typeof body.pros === 'string') {
    try {
      body.pros = JSON.parse(body.pros);
    } catch {
      body.pros = body.pros.split('\n').map((s) => s.trim()).filter(Boolean);
    }
  }

  // Parse cons array from JSON string if needed
  if (typeof body.cons === 'string') {
    try {
      body.cons = JSON.parse(body.cons);
    } catch {
      body.cons = body.cons.split('\n').map((s) => s.trim()).filter(Boolean);
    }
  }

  // Parse extra object from JSON string if needed
  if (typeof body.extra === 'string') {
    try {
      body.extra = JSON.parse(body.extra);
    } catch {
      body.extra = {};
    }
  }

  // Parse selectedMonitorIds from JSON array string or comma-separated string
  if (typeof body.selectedMonitorIds === 'string') {
    const raw = body.selectedMonitorIds.trim();
    if (raw === '') {
      body.selectedMonitorIds = [];
    } else {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          body.selectedMonitorIds = parsed.map((v) => Number(v));
        }
      } catch {
        body.selectedMonitorIds = raw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => Number(s));
      }
    }
  } else if (Array.isArray(body.selectedMonitorIds)) {
    body.selectedMonitorIds = body.selectedMonitorIds.map((v) => Number(v));
  }

  // If a file was uploaded, attach relative image path
  if (req.file) {
    const imagePath = `/uploads/images/hosting-reviews/${req.file.filename}`;
    body.image = imagePath;
    if (body.extra && typeof body.extra === 'object' && body.extra !== null) {
      body.extra.logoUrl = imagePath;
    }
  }

  // If a reviewer avatar file was uploaded, attach relative path to extra.expert.avatarUrl
  if (req.reviewerFile) {
    const reviewerPath = `/uploads/images/reviewers/${req.reviewerFile.filename}`;
    if (!body.extra || typeof body.extra !== 'object') {
      body.extra = {};
    }
    if (!body.extra.expert || typeof body.extra.expert !== 'object') {
      body.extra.expert = {};
    }
    body.extra.expert.avatarUrl = reviewerPath;
  }

  return body;
}

const validate = (schema, body, res) => {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  sendError(res, 400, 'Validation failed',
    parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  return null;
};

/* ------------------------------------------------------------------ */
/* In-memory TTL cache for public live stats (5-minute window)        */
/* ------------------------------------------------------------------ */

const STATS_TTL_MS = 5 * 60 * 1000;
const statsCache   = new Map();

async function cachedLiveStats(providerKey, selectedMonitorIds = []) {
  const ids = Array.isArray(selectedMonitorIds) && selectedMonitorIds.length > 0
    ? [...new Set(selectedMonitorIds.map(Number).filter((id) => Number.isInteger(id) && id > 0))].sort((a, b) => a - b)
    : [];
  const cacheKey = `${providerKey}:${ids.length ? ids.join(',') : 'all'}`;
  const hit = statsCache.get(cacheKey);
  if (hit && hit.expires > Date.now()) return hit.value;
  const value = await computeProviderStats(providerKey, ids);
  statsCache.set(cacheKey, { value, expires: Date.now() + STATS_TTL_MS });
  return value;
}

/** Extracts the key headline numbers for the public listing page. */
const headline = (stats) =>
  stats && {
    uptime:           stats.uptime?.percentage      ?? null,
    avgResponseTime:  stats.responseTime?.avg        ?? null,
    performanceScore: stats.performanceScore         ?? null,
    totalChecks:      stats.checks?.total            ?? 0,
  };

/* ------------------------------------------------------------------ */
/* ADMIN routes                                                        */
/* ------------------------------------------------------------------ */

/**
 * GET /review/admin/providers
 * Lists all providers currently tracked by uptime monitors, with check counts,
 * eligibility flag, and whether a review already exists for each.
 * Supports compact pagination (?page=1&limit=10) and filtering (?search=...&eligible=true/false&hasReview=true/false).
 */
export const getAvailableProviders = wrap(async (req, res) => {
  const { page, limit, skip, isAll } = parsePagination(req.query, 10, 100);

  const [providers, reviews] = await Promise.all([
    listProviders(),
    prisma.hostingReview.findMany({
      select: { id: true, providerKey: true, isPublished: true },
    }),
  ]);
  const byKey = new Map(reviews.map((r) => [r.providerKey, r]));
  let list = providers.map((p) => ({ ...p, review: byKey.get(p.key) ?? null }));

  // Optional search query (matches provider name or canonical key)
  const search = String(req.query.search || req.query.q || '').trim().toLowerCase();
  if (search) {
    list = list.filter((p) =>
      (p.name && p.name.toLowerCase().includes(search)) ||
      (p.key && p.key.toLowerCase().includes(search))
    );
  }

  // Optional eligibility filter (?eligible=true|false)
  if (req.query.eligible === 'true') {
    list = list.filter((p) => p.eligible === true);
  } else if (req.query.eligible === 'false') {
    list = list.filter((p) => p.eligible === false);
  }

  // Optional hasReview filter (?hasReview=true|false)
  if (req.query.hasReview === 'true') {
    list = list.filter((p) => p.review !== null);
  } else if (req.query.hasReview === 'false') {
    list = list.filter((p) => p.review === null);
  }

  const total = list.length;
  const paginatedData = isAll ? list : list.slice(skip, skip + limit);

  res.json({
    success:   true,
    minChecks: MIN_CHECKS,
    data:      paginatedData,
    pagination: buildPagination(total, page, limit, isAll),
  });
});

/**
 * GET /review/admin/providers/:providerKey/monitors
 * Lists every website (monitor) belonging to a provider with 30-day health metrics.
 * Admin-only so customer URLs are never exposed publicly.
 */
export const getProviderMonitors = wrap(async (req, res) => {
  const monitors = await listProviderMonitors(req.params.providerKey);
  if (!monitors) return sendError(res, 404, 'No monitors found for this provider');
  res.json({ success: true, minChecks: MIN_CHECKS, data: monitors });
});

/**
 * GET /review/admin/providers/:providerKey/stats
 * Live stats preview while the admin is writing or editing a review.
 * Accepts optional ?monitorIds=1,2,3 to filter stats to selected websites.
 */
export const previewProviderStats = wrap(async (req, res) => {
  const parsedIds = parseMonitorIdsQuery(req.query.monitorIds);
  if (!parsedIds.valid) {
    return sendError(res, 400, 'Invalid monitorIds query parameter; expected comma-separated positive integers');
  }

  if (parsedIds.ids.length > 0) {
    const check = await validateProviderMonitorIds(req.params.providerKey, parsedIds.ids);
    if (!check.exists) return sendError(res, 404, 'No monitors found for this provider');
    if (!check.valid) {
      return sendError(
        res,
        400,
        `Some selected monitor IDs do not belong to provider "${req.params.providerKey}": ${check.invalidIds.join(', ')}`,
      );
    }
  }

  const stats = await computeProviderStats(req.params.providerKey, parsedIds.ids);
  if (!stats) return sendError(res, 404, 'No monitors found for this provider');
  res.json({ success: true, data: stats });
});

/**
 * GET /review/admin/all
 * All reviews (published and draft) for the admin dashboard.
 * Supports compact pagination (?page=1&limit=10), status filtering (?status=published|draft),
 * search filtering (?search=...), and sorting (?sort=rating_desc|publishedAt_desc|updatedAt_asc).
 */
export const getAllReviewsAdmin = wrap(async (req, res) => {
  const { page, limit, skip, isAll } = parsePagination(req.query, 10, 100);

  const status = String(req.query.status || '').toLowerCase().trim();
  const publishedParam = req.query.published ?? req.query.isPublished;
  let publishedFilter;
  if (status === 'published' || publishedParam === 'true') {
    publishedFilter = true;
  } else if (status === 'draft' || status === 'unpublished' || publishedParam === 'false') {
    publishedFilter = false;
  }

  const search = String(req.query.search || req.query.q || '').trim();

  const where = {
    ...(publishedFilter !== undefined ? { isPublished: publishedFilter } : {}),
    ...(search
      ? {
          OR: [
            { providerName: { contains: search, mode: 'insensitive' } },
            { title: { contains: search, mode: 'insensitive' } },
            { providerKey: { contains: search, mode: 'insensitive' } },
          ],
        }
      : {}),
  };

  // Safe sorting
  let orderBy = { updatedAt: 'desc' };
  const sort = String(req.query.sort || '').toLowerCase().trim();
  if (sort === 'rating_desc' || sort === 'rating:desc') {
    orderBy = { rating: 'desc' };
  } else if (sort === 'rating_asc' || sort === 'rating:asc') {
    orderBy = { rating: 'asc' };
  } else if (sort === 'publishedat_desc' || sort === 'publishedat:desc') {
    orderBy = { publishedAt: 'desc' };
  } else if (sort === 'publishedat_asc' || sort === 'publishedat:asc') {
    orderBy = { publishedAt: 'asc' };
  } else if (sort === 'updatedat_asc' || sort === 'updatedat:asc' || sort === 'oldest') {
    orderBy = { updatedAt: 'asc' };
  } else if (sort === 'provider_asc' || sort === 'providername_asc') {
    orderBy = { providerName: 'asc' };
  }

  const [total, reviews] = await Promise.all([
    prisma.hostingReview.count({ where }),
    prisma.hostingReview.findMany({
      where,
      orderBy,
      ...(isAll ? {} : { skip, take: limit }),
      select: {
        id: true,
        providerKey: true,
        providerName: true,
        slug: true,
        title: true,
        rating: true,
        image: true,
        isPublished: true,
        publishedAt: true,
        statsUpdatedAt: true,
        updatedAt: true,
      },
    }),
  ]);

  res.json({
    success: true,
    data: reviews,
    pagination: buildPagination(total, page, limit, isAll),
  });
});

/**
 * GET /review/admin/:id
 * Full review record including stats snapshot (admin view).
 */
export const getReviewByIdAdmin = wrap(async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return sendError(res, 400, 'Invalid id');
  const review = await prisma.hostingReview.findUnique({ where: { id } });
  if (!review) return sendError(res, 404, 'Review not found');
  res.json({ success: true, data: review });
});

/**
 * POST /review/admin/create
 * Admin writes the editorial content; backend auto-computes and attaches stats.
 *
 * Accepts multipart/form-data or application/json.
 * If an image file is uploaded, saves it to /uploads/images/hosting-reviews/
 * and stores its relative URL in `image`.
 *
 * Requires providerKey (the normalised key from the providers list).
 * Rejects if the provider has fewer than MIN_CHECKS results.
 */
export const createReview = wrap(async (req, res) => {
  const normalizedBody = normalizeReviewRequestBody(req);
  const body = validate(createSchema, normalizedBody, res);
  if (!body) {
    if (req.file) await safelyDeleteLocalImage(`/uploads/images/hosting-reviews/${req.file.filename}`);
    if (req.reviewerFile) await safelyDeleteLocalImage(`/uploads/images/reviewers/${req.reviewerFile.filename}`);
    return;
  }

  const requestedIds = body.selectedMonitorIds ?? [];
  if (requestedIds.length > 0) {
    const check = await validateProviderMonitorIds(body.providerKey, requestedIds);
    if (!check.exists) {
      if (req.file) await safelyDeleteLocalImage(`/uploads/images/hosting-reviews/${req.file.filename}`);
      if (req.reviewerFile) await safelyDeleteLocalImage(`/uploads/images/reviewers/${req.reviewerFile.filename}`);
      return sendError(res, 404, 'No monitors found for this provider');
    }
    if (!check.valid) {
      if (req.file) await safelyDeleteLocalImage(`/uploads/images/hosting-reviews/${req.file.filename}`);
      if (req.reviewerFile) await safelyDeleteLocalImage(`/uploads/images/reviewers/${req.reviewerFile.filename}`);
      return sendError(
        res,
        400,
        `Some selected monitor IDs do not belong to provider "${body.providerKey}": ${check.invalidIds.join(', ')}`,
      );
    }
  }

  const normalizedMonitorIds = [...new Set(requestedIds)];
  const stats = await computeProviderStats(body.providerKey, normalizedMonitorIds);
  if (!stats) {
    if (req.file) await safelyDeleteLocalImage(`/uploads/images/hosting-reviews/${req.file.filename}`);
    if (req.reviewerFile) await safelyDeleteLocalImage(`/uploads/images/reviewers/${req.reviewerFile.filename}`);
    return sendError(res, 404, 'No monitors found for this provider');
  }
  if (!stats.meetsMinimumData) {
    if (req.file) await safelyDeleteLocalImage(`/uploads/images/hosting-reviews/${req.file.filename}`);
    if (req.reviewerFile) await safelyDeleteLocalImage(`/uploads/images/reviewers/${req.reviewerFile.filename}`);
    return sendError(
      res, 422,
      `Not enough monitoring data yet (${stats.checks.total}/${MIN_CHECKS} checks required)`,
    );
  }

  // req.user.id is an integer set by checkAuth from session.user (Prisma User model).
  const adminId      = req.user.id;
  const providerName = body.providerName ?? stats.provider.name;
  const candidateSlug = slugify(`${providerName}-review`);
  if (candidateSlug === 'admin') {
    if (req.file) await safelyDeleteLocalImage(`/uploads/images/hosting-reviews/${req.file.filename}`);
    if (req.reviewerFile) await safelyDeleteLocalImage(`/uploads/images/reviewers/${req.reviewerFile.filename}`);
    return sendError(res, 400, 'Cannot use reserved name for review slug');
  }

  const image = body.image || (body.extra && typeof body.extra === 'object' && body.extra.logoUrl) || null;

  try {
    const review = await prisma.hostingReview.create({
      data: {
        providerKey:        stats.provider.key,
        providerName,
        slug:               candidateSlug,
        title:              body.title,
        reviewText:         body.reviewText,
        rating:             body.rating    ?? null,
        pros:               body.pros      ?? [],
        cons:               body.cons      ?? [],
        extra:              body.extra     ?? {},   // Prisma Json field rejects undefined
        image,
        stats,
        statsUpdatedAt:     new Date(),
        selectedMonitorIds: normalizedMonitorIds,
        adminId,
      },
    });

    res.status(201).json({ success: true, data: review });
    if (review.isPublished) {
      triggerPrerender(review.slug, 'publish');
    }
  } catch (err) {
    if (req.file) {
      await safelyDeleteLocalImage(`/uploads/images/hosting-reviews/${req.file.filename}`);
    }
    if (req.reviewerFile) {
      await safelyDeleteLocalImage(`/uploads/images/reviewers/${req.reviewerFile.filename}`);
    }
    throw err;
  }
});

/**
 * PUT /review/admin/:id
 * Update editorial fields only. Stats are never updated here — use refresh-stats.
 * Accepts multipart/form-data (with optional new image file) or application/json.
 * If a new image is uploaded, replaces existing image and deletes the old local image
 * only AFTER successful DB update.
 */
export const updateReview = wrap(async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) {
    if (req.file) await safelyDeleteLocalImage(`/uploads/images/hosting-reviews/${req.file.filename}`);
    if (req.reviewerFile) await safelyDeleteLocalImage(`/uploads/images/reviewers/${req.reviewerFile.filename}`);
    return sendError(res, 400, 'Invalid id');
  }

  const existing = await prisma.hostingReview.findUnique({ where: { id } });
  if (!existing) {
    if (req.file) await safelyDeleteLocalImage(`/uploads/images/hosting-reviews/${req.file.filename}`);
    if (req.reviewerFile) await safelyDeleteLocalImage(`/uploads/images/reviewers/${req.reviewerFile.filename}`);
    return sendError(res, 404, 'Review not found');
  }

  const normalizedBody = normalizeReviewRequestBody(req);
  const body = validate(updateSchema, normalizedBody, res);
  if (!body) {
    if (req.file) await safelyDeleteLocalImage(`/uploads/images/hosting-reviews/${req.file.filename}`);
    if (req.reviewerFile) await safelyDeleteLocalImage(`/uploads/images/reviewers/${req.reviewerFile.filename}`);
    return;
  }

  if (!Object.keys(body).length && !req.file && !req.reviewerFile) {
    return sendError(res, 400, 'Nothing to update');
  }

  const data = { ...body };

  if (req.file) {
    const newImagePath = `/uploads/images/hosting-reviews/${req.file.filename}`;
    data.image = newImagePath;
    const currentExtra = (typeof data.extra === 'object' && data.extra !== null)
      ? data.extra
      : (typeof existing.extra === 'object' && existing.extra !== null ? { ...existing.extra } : {});
    currentExtra.logoUrl = newImagePath;
    data.extra = currentExtra;
  }

  if (req.reviewerFile) {
    const newReviewerPath = `/uploads/images/reviewers/${req.reviewerFile.filename}`;
    const currentExtra = (typeof data.extra === 'object' && data.extra !== null)
      ? data.extra
      : (typeof existing.extra === 'object' && existing.extra !== null ? { ...existing.extra } : {});
    const currentExpert = (typeof currentExtra.expert === 'object' && currentExtra.expert !== null)
      ? { ...currentExtra.expert }
      : {};
    currentExpert.avatarUrl = newReviewerPath;
    currentExtra.expert = currentExpert;
    data.extra = currentExtra;
  }

  // Regenerate slug if the display name changed.
  if (body.providerName) {
    const candidateSlug = slugify(`${body.providerName}-review`);
    if (candidateSlug === 'admin') {
      if (req.file) await safelyDeleteLocalImage(`/uploads/images/hosting-reviews/${req.file.filename}`);
      if (req.reviewerFile) await safelyDeleteLocalImage(`/uploads/images/reviewers/${req.reviewerFile.filename}`);
      return sendError(res, 400, 'Cannot use reserved name for review slug');
    }
    data.slug = candidateSlug;
  }

  // If selectedMonitorIds was provided and changed, validate and recompute stats snapshot
  let monitorSelectionChanged = false;
  if (body.selectedMonitorIds !== undefined) {
    const nextIds = [...new Set(body.selectedMonitorIds)];
    if (!sameIdSet(nextIds, existing.selectedMonitorIds)) {
      if (nextIds.length > 0) {
        const check = await validateProviderMonitorIds(existing.providerKey, nextIds);
        if (!check.exists) {
          if (req.file) await safelyDeleteLocalImage(`/uploads/images/hosting-reviews/${req.file.filename}`);
          if (req.reviewerFile) await safelyDeleteLocalImage(`/uploads/images/reviewers/${req.reviewerFile.filename}`);
          return sendError(res, 404, 'No monitors found for this provider');
        }
        if (!check.valid) {
          if (req.file) await safelyDeleteLocalImage(`/uploads/images/hosting-reviews/${req.file.filename}`);
          if (req.reviewerFile) await safelyDeleteLocalImage(`/uploads/images/reviewers/${req.reviewerFile.filename}`);
          return sendError(
            res,
            400,
            `Some selected monitor IDs do not belong to provider "${existing.providerKey}": ${check.invalidIds.join(', ')}`,
          );
        }
      }

      const recomputed = await computeProviderStats(existing.providerKey, nextIds);
      if (!recomputed || !recomputed.meetsMinimumData) {
        if (req.file) await safelyDeleteLocalImage(`/uploads/images/hosting-reviews/${req.file.filename}`);
        if (req.reviewerFile) await safelyDeleteLocalImage(`/uploads/images/reviewers/${req.reviewerFile.filename}`);
        const count = recomputed?.checks?.total ?? 0;
        return sendError(
          res,
          422,
          `Not enough monitoring data for the selected websites (${count}/${MIN_CHECKS} checks required)`,
        );
      }

      data.selectedMonitorIds = nextIds;
      data.stats = recomputed;
      data.statsUpdatedAt = new Date();
      monitorSelectionChanged = true;
    } else {
      // Keep canonical array without forcing unnecessary stats recompute
      delete data.selectedMonitorIds;
    }
  }

  let review;
  try {
    review = await prisma.hostingReview.update({ where: { id }, data });
  } catch (err) {
    // If DB update failed, delete the newly uploaded file and preserve the old image
    if (req.file) {
      await safelyDeleteLocalImage(`/uploads/images/hosting-reviews/${req.file.filename}`);
    }
    if (req.reviewerFile) {
      await safelyDeleteLocalImage(`/uploads/images/reviewers/${req.reviewerFile.filename}`);
    }
    throw err;
  }

  if (monitorSelectionChanged) {
    invalidateProviderStatsCache(existing.providerKey);
  }

  // If DB update succeeded and a new image was uploaded, safely delete previous local image
  const previousLocalImage = existing.image || (existing.extra && typeof existing.extra === 'object' && existing.extra.logoUrl);
  if (req.file && previousLocalImage && previousLocalImage !== data.image) {
    await safelyDeleteLocalImage(previousLocalImage);
  }

  // If DB update succeeded and a new reviewer image was uploaded, safely delete previous local reviewer avatar
  const previousReviewerImage = existing.extra?.expert?.avatarUrl;
  if (req.reviewerFile && previousReviewerImage && previousReviewerImage !== data.extra?.expert?.avatarUrl) {
    await safelyDeleteLocalImage(previousReviewerImage);
  }

  res.json({ success: true, data: review });
  if (review.isPublished) {
    const oldSlug = existing.slug && existing.slug !== review.slug ? existing.slug : undefined;
    triggerPrerender(review.slug, 'update', { oldSlug });
  }
});

/**
 * POST /review/admin/:id/refresh-stats
 * Re-runs the stats computation and overwrites the stored snapshot.
 * Also invalidates the in-memory cache for this provider.
 */
export const refreshReviewStats = wrap(async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return sendError(res, 400, 'Invalid id');

  const existing = await prisma.hostingReview.findUnique({
    where:  { id },
    select: { providerKey: true, selectedMonitorIds: true },
  });
  if (!existing) return sendError(res, 404, 'Review not found');

  const stats = await computeProviderStats(existing.providerKey, existing.selectedMonitorIds);
  if (!stats || stats.checks.total === 0) {
    return sendError(res, 409, 'No live monitoring data available; existing snapshot was kept');
  }

  const review = await prisma.hostingReview.update({
    where: { id },
    data:  { stats, statsUpdatedAt: new Date() },
  });

  invalidateProviderStatsCache(existing.providerKey);
  res.json({ success: true, data: review });
  if (review.isPublished) {
    triggerPrerender(review.slug, 'update');
  }
});

/**
 * PATCH /review/admin/:id/publish
 * Toggle published state. On publish, freezes the latest stats into the snapshot.
 * Body: { published: boolean }
 */
export const setPublished = wrap(async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return sendError(res, 400, 'Invalid id');

  const parsed = z.object({ published: z.boolean() }).safeParse(req.body);
  if (!parsed.success) return sendError(res, 400, '`published` (boolean) is required');

  const existing = await prisma.hostingReview.findUnique({
    where:  { id },
    select: { providerKey: true, publishedAt: true, selectedMonitorIds: true },
  });
  if (!existing) return sendError(res, 404, 'Review not found');

  const data = { isPublished: parsed.data.published };

  if (parsed.data.published) {
    // Set publishedAt only on first publish; preserve original date on re-publish.
    data.publishedAt = existing.publishedAt ?? new Date();
    // Freeze the freshest numbers at publish time.
    // If live data is gone (e.g. monitor deleted), keep the existing snapshot.
    const stats = await computeProviderStats(existing.providerKey, existing.selectedMonitorIds);
    if (stats && stats.checks.total > 0) {
      data.stats          = stats;
      data.statsUpdatedAt = new Date();
    }
  }

  const review = await prisma.hostingReview.update({ where: { id }, data });
  invalidateProviderStatsCache(existing.providerKey);
  res.json({ success: true, data: review });
  triggerPrerender(review.slug, parsed.data.published ? 'publish' : 'unpublish');
});

/**
 * DELETE /review/admin/:id
 * Permanently removes a review and cleans up its local image file if present.
 */
export const deleteReview = wrap(async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return sendError(res, 400, 'Invalid id');

  const existing = await prisma.hostingReview.findUnique({
    where: { id },
    select: { id: true, slug: true, isPublished: true, image: true, extra: true },
  });
  if (!existing) return sendError(res, 404, 'Review not found');

  await prisma.hostingReview.delete({ where: { id } });

  // Clean up local images if any
  if (existing.image) {
    await safelyDeleteLocalImage(existing.image);
  }
  if (existing.extra?.expert?.avatarUrl) {
    await safelyDeleteLocalImage(existing.extra.expert.avatarUrl);
  }

  res.json({ success: true, message: 'Review deleted' });
  if (existing.isPublished && existing.slug) {
    triggerPrerender(existing.slug, 'delete');
  }
});

/* ------------------------------------------------------------------ */
/* PUBLIC routes                                                       */
/* ------------------------------------------------------------------ */

/**
 * GET /review
 * Public listing of all published reviews.
 * Returns only headline stats (not the full stats blob) to keep the payload small.
 * Supports compact pagination (?page=1&limit=10), search filtering (?search=...),
 * and sorting (?sort=rating_desc|publishedAt_desc|oldest|provider_asc).
 */
export const getAllReviews = wrap(async (req, res) => {
  const { page, limit, skip, isAll } = parsePagination(req.query, 10, 100);

  const search = String(req.query.search || req.query.q || '').trim();
  const where = {
    isPublished: true,
    ...(search
      ? {
          OR: [
            { providerName: { contains: search, mode: 'insensitive' } },
            { title: { contains: search, mode: 'insensitive' } },
          ],
        }
      : {}),
  };

  // Safe sorting
  let orderBy = { publishedAt: 'desc' };
  const sort = String(req.query.sort || '').toLowerCase().trim();
  if (sort === 'rating_desc' || sort === 'rating:desc') {
    orderBy = { rating: 'desc' };
  } else if (sort === 'rating_asc' || sort === 'rating:asc') {
    orderBy = { rating: 'asc' };
  } else if (sort === 'oldest' || sort === 'publishedat_asc' || sort === 'publishedat:asc') {
    orderBy = { publishedAt: 'asc' };
  } else if (sort === 'provider_asc' || sort === 'providername_asc') {
    orderBy = { providerName: 'asc' };
  }

  const [total, reviews] = await Promise.all([
    prisma.hostingReview.count({ where }),
    prisma.hostingReview.findMany({
      where,
      orderBy,
      ...(isAll ? {} : { skip, take: limit }),
      select: {
        slug: true,
        providerName: true,
        title: true,
        rating: true,
        image: true,
        publishedAt: true,
        stats: true,
        extra: true,
      },
    }),
  ]);

  res.set('Cache-Control', 'public, max-age=60');
  res.json({
    success: true,
    data: reviews.map(({ stats, ...r }) => ({ ...r, headline: headline(stats) })),
    pagination: buildPagination(total, page, limit, isAll),
  });
});

/**
 * GET /review/:slug
 * Full public review page.
 *
 * Stats strategy:
 *  - Try to serve live stats (cached 5 min) so numbers stay fresh.
 *  - Fall back to the frozen snapshot if live data is unavailable
 *    (e.g. monitor deleted, provider no longer tracked).
 *  - adminId is stripped from the public response.
 *  - snapshot is NOT sent separately — the frontend always reads `stats`.
 */
export const getReviewBySlug = wrap(async (req, res) => {
  const review = await prisma.hostingReview.findFirst({
    where: { slug: req.params.slug, isPublished: true },
  });
  if (!review) return sendError(res, 404, 'Review not found');

  let live = null;
  try {
    live = await cachedLiveStats(review.providerKey, review.selectedMonitorIds);
  } catch (err) {
    console.error('[HostingReview] live stats failed, falling back to snapshot:', err.message);
  }

  const useLive = live && live.checks.total > 0;

  // Strip internal fields before sending to public.
  const { adminId, stats: snapshot, ...publicReview } = review;

  res.set('Cache-Control', 'public, max-age=60');
  res.json({
    success: true,
    data: {
      ...publicReview,
      stats:       useLive ? live : snapshot,
      statsSource: useLive ? 'live' : 'snapshot',
    },
  });
});
