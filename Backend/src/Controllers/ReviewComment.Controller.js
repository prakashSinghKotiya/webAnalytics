import { z } from 'zod';
import { prisma } from '../config/db.prismaSQL.js';
import {
  COMMENT_MODERATION_MODE,
  COMMENT_STATUS,
  VALID_COMMENT_STATUSES,
  MAX_LINKS_PER_COMMENT,
  DUPLICATE_WINDOW_MS,
  hashClientIp,
  countUrls,
  isReservedGuestName,
} from '../config/comment.constants.js';

/**
 * =============================================================================
 * ReviewComment.Controller.js
 * =============================================================================
 * Handles public comment submissions & retrieval, and administrative moderation.
 * Conforms to strict security, plain-text storage, and anti-spam standards.
 */

/* ------------------------------------------------------------------ */
/* Helpers                                                            */
/* ------------------------------------------------------------------ */

/**
 * Extracts the real client IP address safely behind reverse proxies.
 * Checks cf-connecting-ip first, then req.ip.
 */
export function getClientIp(req) {
  const cfIp = req.headers['cf-connecting-ip'];
  if (cfIp && typeof cfIp === 'string') {
    return cfIp.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || '127.0.0.1';
}

/**
 * Strips zero-width characters and unprintable control characters.
 * Preserves normal whitespace, letters, numbers, punctuation, and emoji.
 */
export function sanitizeText(val) {
  if (typeof val !== 'string') return '';
  return val
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
}

/**
 * Sanitizes guest display name:
 * Strips control/zero-width chars, collapses multiple spaces into a single space, and trims.
 */
export function sanitizeGuestName(name) {
  const cleaned = sanitizeText(name);
  return cleaned.trim().replace(/\s+/g, ' ');
}

/**
 * Sanitizes comment body:
 * Normalizes line endings (\r\n and \r -> \n), collapses 3+ consecutive newlines into 2,
 * strips unprintable control chars, and trims.
 */
export function sanitizeCommentBody(body) {
  const cleaned = sanitizeText(body);
  const normalizedNewlines = cleaned.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const collapsedBlankLines = normalizedNewlines.replace(/\n{3,}/g, '\n\n');
  return collapsedBlankLines.trim();
}

/**
 * Parses and validates integer IDs (must be positive integer).
 */
export function parseIntegerId(val) {
  if (val === undefined || val === null || val === '') return null;
  const num = Number(val);
  return Number.isInteger(num) && num > 0 ? num : null;
}

/**
 * Standard error response helper matching existing codebase pattern.
 */
const sendError = (res, status, message, errors, details) => {
  return res.status(status).json({
    success: false,
    message,
    ...(errors ? { errors } : {}),
    ...(details ? { details } : {}),
  });
};

/* ------------------------------------------------------------------ */
/* Validation Schemas                                                 */
/* ------------------------------------------------------------------ */

const commentSubmissionSchema = z.object({
  guestName: z
    .string({ required_error: 'Display name is required' })
    .transform(sanitizeGuestName)
    .refine((val) => val.length >= 1, { message: 'Display name cannot be empty' })
    .refine((val) => val.length <= 100, { message: 'Display name cannot exceed 100 characters' })
    .refine((val) => !isReservedGuestName(val), {
      message: 'This display name is reserved. Please choose a different name.',
    }),
  body: z
    .string({ required_error: 'Comment body is required' })
    .transform(sanitizeCommentBody)
    .refine((val) => val.length >= 5, { message: 'Comment must be at least 5 characters long' })
    .refine((val) => val.length <= 2000, { message: 'Comment cannot exceed 2000 characters' })
    .refine((val) => countUrls(val) <= MAX_LINKS_PER_COMMENT, {
      message: `Comments may not contain more than ${MAX_LINKS_PER_COMMENT} links`,
    }),
  website: z.string().optional(), // Honeypot field
});

const statusUpdateSchema = z.object({
  status: z.enum(VALID_COMMENT_STATUSES, {
    errorMap: () => ({
      message: `Status must be one of: ${VALID_COMMENT_STATUSES.join(', ')}`,
    }),
  }),
});

const bulkActionSchema = z.object({
  ids: z
    .array(z.number().int().positive())
    .min(1, 'At least one comment ID is required')
    .max(100, 'Cannot perform bulk action on more than 100 comments at a time'),
  action: z.enum(['approve', 'reject', 'delete'], {
    errorMap: () => ({ message: "Action must be 'approve', 'reject', or 'delete'" }),
  }),
});

/* ------------------------------------------------------------------ */
/* PUBLIC CONTROLLERS                                                 */
/* ------------------------------------------------------------------ */

/**
 * POST /api/review/:slug/comments
 * Public endpoint to submit a comment on a published hosting review.
 * Protected by commentLimiter. No auth required.
 */
export async function submitCommentPublic(req, res) {
  try {
    const { slug } = req.params;
    if (!slug || typeof slug !== 'string') {
      return sendError(res, 400, 'Invalid review slug');
    }

    // 1. Honeypot check: If the hidden 'website' field was filled, simulate success silently without saving.
    if (req.body?.website && typeof req.body.website === 'string' && req.body.website.trim().length > 0) {
      if (COMMENT_MODERATION_MODE === 'post') {
        return res.status(200).json({
          success: true,
          message: 'Comment posted.',
          comment: {
            id: 0,
            guestName: sanitizeGuestName(req.body.guestName || 'Guest'),
            body: sanitizeCommentBody(req.body.body || ''),
            createdAt: new Date().toISOString(),
          },
        });
      }
      return res.status(200).json({
        success: true,
        message: 'Thanks! Your comment was submitted and will appear after review.',
      });
    }

    // 2. Validate input payload
    const parsed = commentSubmissionSchema.safeParse(req.body);
    if (!parsed.success) {
      const issues = parsed.error.issues;
      return sendError(
        res,
        400,
        'Validation failed',
        issues.map((i) => ({ field: i.path.join('.'), message: i.message })),
        issues.map((i) => ({ path: i.path.join('.'), message: i.message }))
      );
    }

    const { guestName, body } = parsed.data;

    // 3. Lookup review: must exist and be published
    const review = await prisma.hostingReview.findFirst({
      where: {
        slug: slug.trim(),
        isPublished: true,
      },
      select: {
        id: true,
        slug: true,
      },
    });

    if (!review) {
      return sendError(res, 404, 'Review not found or is currently unpublished');
    }

    // 4. Compute IP Hash (HMAC-SHA256 salted)
    const clientIp = getClientIp(req);
    const ipHash = hashClientIp(clientIp);

    // 5. Duplicate Guard: Same ipHash + identical body on same review within 10 minutes
    const tenMinutesAgo = new Date(Date.now() - DUPLICATE_WINDOW_MS);
    const existingDuplicate = await prisma.reviewComment.findFirst({
      where: {
        reviewId: review.id,
        ipHash,
        body,
        createdAt: { gte: tenMinutesAgo },
      },
      select: {
        id: true,
        guestName: true,
        body: true,
        createdAt: true,
      },
    });

    if (existingDuplicate) {
      if (COMMENT_MODERATION_MODE === 'post') {
        return res.status(200).json({
          success: true,
          message: 'Comment posted.',
          comment: existingDuplicate,
        });
      }
      return res.status(200).json({
        success: true,
        message: 'Thanks! Your comment was submitted and will appear after review.',
      });
    }

    // 6. Create comment with status determined by COMMENT_MODERATION_MODE
    const status = COMMENT_MODERATION_MODE === 'post'
      ? COMMENT_STATUS.APPROVED
      : COMMENT_STATUS.PENDING;

    const newComment = await prisma.reviewComment.create({
      data: {
        reviewId: review.id,
        guestName,
        body,
        status,
        ipHash,
      },
      select: {
        id: true,
        guestName: true,
        body: true,
        createdAt: true,
      },
    });

    if (COMMENT_MODERATION_MODE === 'post') {
      return res.status(201).json({
        success: true,
        message: 'Comment posted.',
        comment: newComment,
      });
    }

    return res.status(201).json({
      success: true,
      message: 'Thanks! Your comment was submitted and will appear after review.',
    });
  } catch (err) {
    console.error('[ReviewComment] submitCommentPublic error:', err.message);
    return sendError(res, 500, 'An unexpected error occurred while processing your comment');
  }
}

/**
 * GET /api/review/:slug/comments
 * Public endpoint to retrieve approved comments for a published review.
 * Supports pagination: ?page=1&limit=10.
 * Sets Cache-Control header.
 */
export async function getCommentsPublic(req, res) {
  try {
    const { slug } = req.params;
    if (!slug || typeof slug !== 'string') {
      return sendError(res, 400, 'Invalid review slug');
    }

    // 1. Verify review is published
    const review = await prisma.hostingReview.findFirst({
      where: {
        slug: slug.trim(),
        isPublished: true,
      },
      select: {
        id: true,
      },
    });

    if (!review) {
      return sendError(res, 404, 'Review not found or is currently unpublished');
    }

    // 2. Parse and bound pagination parameters (limit: 1..50, default: 10)
    const rawPage = parseInt(req.query.page, 10);
    const rawLimit = parseInt(req.query.limit, 10);

    const page = Number.isInteger(rawPage) && rawPage > 0 ? rawPage : 1;
    const limit = Number.isInteger(rawLimit) ? Math.min(50, Math.max(1, rawLimit)) : 10;
    const skip = (page - 1) * limit;

    const where = {
      reviewId: review.id,
      status: COMMENT_STATUS.APPROVED,
    };

    // 3. Query count and comments concurrently
    const [total, comments] = await Promise.all([
      prisma.reviewComment.count({ where }),
      prisma.reviewComment.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        select: {
          id: true,
          guestName: true,
          body: true,
          createdAt: true,
        },
      }),
    ]);

    const totalPages = Math.ceil(total / limit) || 0;

    // Cache-Control: short TTL for comments so approved comments show quickly
    res.set('Cache-Control', 'public, max-age=30');

    return res.status(200).json({
      success: true,
      comments,
      pagination: {
        page,
        limit,
        total,
        totalPages,
      },
    });
  } catch (err) {
    console.error('[ReviewComment] getCommentsPublic error:', err.message);
    return sendError(res, 500, 'An unexpected error occurred while fetching comments');
  }
}

/* ------------------------------------------------------------------ */
/* ADMIN CONTROLLERS                                                  */
/* ------------------------------------------------------------------ */

/**
 * GET /api/review/admin/comments
 * Admin moderation view across all reviews.
 * Query parameters:
 *  - status: "pending" | "approved" | "rejected" | "all" (default: "pending")
 *  - search: text query over guestName and body
 *  - reviewId: optional integer filter
 *  - page, limit: pagination
 * Returns list of comments, counts per status for tab badges, and pagination.
 */
export async function getCommentsAdmin(req, res) {
  try {
    // 1. Validate status filter
    const rawStatus = (req.query.status || 'pending').toLowerCase().trim();
    let statusFilter = null;

    if (rawStatus === 'all') {
      statusFilter = 'all';
    } else if (VALID_COMMENT_STATUSES.includes(rawStatus)) {
      statusFilter = rawStatus;
    } else {
      return sendError(res, 400, "Invalid status filter. Allowed values: 'pending', 'approved', 'rejected', 'all'");
    }

    // 2. Validate optional reviewId
    let parsedReviewId = null;
    if (req.query.reviewId !== undefined && req.query.reviewId !== null && req.query.reviewId !== '') {
      parsedReviewId = parseIntegerId(req.query.reviewId);
      if (!parsedReviewId) {
        return sendError(res, 400, 'Invalid reviewId parameter: must be a positive integer');
      }
    }

    // 3. Search query
    const search = typeof req.query.search === 'string'
      ? req.query.search.trim()
      : (typeof req.query.q === 'string' ? req.query.q.trim() : '');

    // 4. Pagination
    const rawPage = req.query.page !== undefined ? Number(req.query.page) : 1;
    const rawLimit = req.query.limit !== undefined ? Number(req.query.limit) : 10;

    if (!Number.isInteger(rawPage) || rawPage < 1) {
      return sendError(res, 400, 'Invalid page parameter: must be an integer >= 1');
    }
    if (!Number.isInteger(rawLimit) || rawLimit < 1) {
      return sendError(res, 400, 'Invalid limit parameter: must be an integer >= 1');
    }

    const page = rawPage;
    const limit = Math.min(100, Math.max(1, rawLimit));
    const skip = (page - 1) * limit;

    // 5. Build filter objects
    const reviewScope = parsedReviewId ? { reviewId: parsedReviewId } : {};

    const where = {
      ...reviewScope,
      ...(statusFilter !== 'all' ? { status: statusFilter } : {}),
      ...(search
        ? {
            OR: [
              { guestName: { contains: search, mode: 'insensitive' } },
              { body: { contains: search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    // 6. Query comments, total matching, and status counts concurrently
    const [total, comments, pendingCount, approvedCount, rejectedCount] = await Promise.all([
      prisma.reviewComment.count({ where }),
      prisma.reviewComment.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        select: {
          id: true,
          reviewId: true,
          guestName: true,
          body: true,
          status: true,
          moderatedBy: true,
          moderatedAt: true,
          createdAt: true,
          updatedAt: true,
          review: {
            select: {
              id: true,
              title: true,
              slug: true,
              providerName: true,
            },
          },
        },
      }),
      prisma.reviewComment.count({ where: { ...reviewScope, status: COMMENT_STATUS.PENDING } }),
      prisma.reviewComment.count({ where: { ...reviewScope, status: COMMENT_STATUS.APPROVED } }),
      prisma.reviewComment.count({ where: { ...reviewScope, status: COMMENT_STATUS.REJECTED } }),
    ]);

    const totalPages = Math.ceil(total / limit) || 0;

    return res.status(200).json({
      success: true,
      comments,
      counts: {
        pending: pendingCount,
        approved: approvedCount,
        rejected: rejectedCount,
        all: pendingCount + approvedCount + rejectedCount,
      },
      pagination: {
        page,
        limit,
        total,
        totalPages,
      },
    });
  } catch (err) {
    console.error('[ReviewComment] getCommentsAdmin error:', err.message);
    return sendError(res, 500, 'An unexpected error occurred while fetching moderation comments');
  }
}

/**
 * PATCH /api/review/admin/comments/:id/status
 * Updates moderation status of a comment (approved, rejected, pending).
 * Sets moderatedBy (req.user.id) and moderatedAt (UTC timestamp).
 */
export async function updateCommentStatusAdmin(req, res) {
  try {
    const id = parseIntegerId(req.params.id);
    if (!id) {
      return sendError(res, 400, 'Invalid comment ID format');
    }

    const parsed = statusUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      const issues = parsed.error.issues;
      return sendError(
        res,
        400,
        'Validation failed',
        issues.map((i) => ({ field: i.path.join('.'), message: i.message }))
      );
    }

    const newStatus = parsed.data.status;

    // Check existence
    const existing = await prisma.reviewComment.findUnique({
      where: { id },
      select: { id: true },
    });

    if (!existing) {
      return sendError(res, 404, 'Comment not found');
    }

    const updated = await prisma.reviewComment.update({
      where: { id },
      data: {
        status: newStatus,
        moderatedBy: req.user?.id || null,
        moderatedAt: new Date(),
      },
      select: {
        id: true,
        reviewId: true,
        guestName: true,
        body: true,
        status: true,
        moderatedBy: true,
        moderatedAt: true,
        createdAt: true,
        updatedAt: true,
        review: {
          select: {
            id: true,
            title: true,
            slug: true,
            providerName: true,
          },
        },
      },
    });

    return res.status(200).json({
      success: true,
      message: `Comment status updated to '${newStatus}'`,
      comment: updated,
    });
  } catch (err) {
    console.error('[ReviewComment] updateCommentStatusAdmin error:', err.message);
    return sendError(res, 500, 'An unexpected error occurred while updating comment status');
  }
}

/**
 * DELETE /api/review/admin/comments/:id
 * Hard delete of a comment by ID.
 */
export async function deleteCommentAdmin(req, res) {
  try {
    const id = parseIntegerId(req.params.id);
    if (!id) {
      return sendError(res, 400, 'Invalid comment ID format');
    }

    const existing = await prisma.reviewComment.findUnique({
      where: { id },
      select: { id: true },
    });

    if (!existing) {
      return sendError(res, 404, 'Comment not found');
    }

    await prisma.reviewComment.delete({
      where: { id },
    });

    return res.status(200).json({
      success: true,
      message: 'Comment permanently deleted',
      id,
    });
  } catch (err) {
    console.error('[ReviewComment] deleteCommentAdmin error:', err.message);
    return sendError(res, 500, 'An unexpected error occurred while deleting comment');
  }
}

/**
 * POST /api/review/admin/comments/bulk
 * Bulk action on comments: approve, reject, or delete.
 * Maximum 100 IDs per operation.
 */
export async function bulkModerateCommentsAdmin(req, res) {
  try {
    const parsed = bulkActionSchema.safeParse(req.body);
    if (!parsed.success) {
      const issues = parsed.error.issues;
      return sendError(
        res,
        400,
        'Validation failed',
        issues.map((i) => ({ field: i.path.join('.'), message: i.message }))
      );
    }

    const { ids, action } = parsed.data;

    let resultCount = 0;

    if (action === 'delete') {
      const deleteResult = await prisma.reviewComment.deleteMany({
        where: { id: { in: ids } },
      });
      resultCount = deleteResult.count;
    } else {
      const targetStatus = action === 'approve'
        ? COMMENT_STATUS.APPROVED
        : COMMENT_STATUS.REJECTED;

      const updateResult = await prisma.reviewComment.updateMany({
        where: { id: { in: ids } },
        data: {
          status: targetStatus,
          moderatedBy: req.user?.id || null,
          moderatedAt: new Date(),
        },
      });
      resultCount = updateResult.count;
    }

    return res.status(200).json({
      success: true,
      message: `Successfully executed bulk ${action} on ${resultCount} comments`,
      action,
      count: resultCount,
    });
  } catch (err) {
    console.error('[ReviewComment] bulkModerateCommentsAdmin error:', err.message);
    return sendError(res, 500, 'An unexpected error occurred during bulk moderation');
  }
}
