import crypto from 'node:crypto';

/**
 * =============================================================================
 * Review Comments Configuration & Constants
 * =============================================================================
 * Single source of truth for comment moderation, spam prevention, and security.
 */

/**
 * Moderation Mode:
 *  - "pre" : New comments are saved with status="pending" and require admin approval before becoming visible.
 *  - "post": New comments are saved with status="approved" and are immediately visible to the public.
 * Default: "pre".
 */
export const COMMENT_MODERATION_MODE = (process.env.COMMENT_MODERATION_MODE || 'pre').toLowerCase() === 'post'
  ? 'post'
  : 'pre';

/** Valid status values for ReviewComment.status */
export const COMMENT_STATUS = Object.freeze({
  PENDING: 'pending',
  APPROVED: 'approved',
  REJECTED: 'rejected',
});

/** Valid array of statuses for validation */
export const VALID_COMMENT_STATUSES = Object.freeze([
  COMMENT_STATUS.PENDING,
  COMMENT_STATUS.APPROVED,
  COMMENT_STATUS.REJECTED,
]);

/** Max links (URLs) permitted in a single comment body */
export const MAX_LINKS_PER_COMMENT = 2;

/** Duplicate detection window in milliseconds (10 minutes) */
export const DUPLICATE_WINDOW_MS = 10 * 60 * 1000;

/** Reserved names forbidden from being used as guest display names */
export const RESERVED_GUEST_NAMES = Object.freeze([
  'admin',
  'administrator',
  'superadmin',
  'moderator',
  'owner',
  'official',
  'staff',
  'support',
  'monitormyhost',
  'system',
  'root',
]);

/**
 * Normalizes a guest display name for reserved-word collision checking:
 * lowercases and strips all internal and surrounding whitespace and punctuation.
 *
 * @param {string} name
 * @returns {string}
 */
export function normalizeGuestNameForCheck(name) {
  if (typeof name !== 'string') return '';
  return name.toLowerCase().replace(/[\s\-_.]+/g, '');
}

/**
 * Checks if a proposed guest name conflicts with any reserved name.
 *
 * @param {string} name
 * @returns {boolean} true if forbidden, false if allowed
 */
export function isReservedGuestName(name) {
  const normalized = normalizeGuestNameForCheck(name);
  if (!normalized) return false;
  return RESERVED_GUEST_NAMES.some((reserved) => {
    const normReserved = normalizeGuestNameForCheck(reserved);
    return normalized === normReserved || normalized.includes(normReserved);
  });
}

/**
 * Validates that COMMENT_IP_SECRET is configured.
 * Must be at least 16 characters long.
 * Throws a fatal Error if missing or insecure.
 */
export function getCommentIpSecret() {
  const secret = process.env.COMMENT_IP_SECRET;
  if (!secret || typeof secret !== 'string' || secret.trim().length < 16) {
    const errorMsg = '[ReviewComment] FATAL: COMMENT_IP_SECRET environment variable is missing or less than 16 characters. Refusing to hash raw IP without a secure HMAC secret.';
    console.error(errorMsg);
    throw new Error(errorMsg);
  }
  return secret.trim();
}

/**
 * Computes HMAC-SHA256 of a client IP address with the server secret.
 * Raw IPs are NEVER stored or returned.
 *
 * @param {string} ip - Client IP address (IPv4 or IPv6)
 * @returns {string} 64-character lowercase hex digest
 */
export function hashClientIp(ip) {
  if (!ip || typeof ip !== 'string') return null;
  const secret = getCommentIpSecret();
  const cleanIp = ip.trim().toLowerCase();
  return crypto.createHmac('sha256', secret).update(cleanIp).digest('hex');
}

/**
 * Counts the number of URL instances in a text body.
 * Checks for http://, https://, and www. patterns.
 *
 * @param {string} text
 * @returns {number}
 */
export function countUrls(text) {
  if (!text || typeof text !== 'string') return 0;
  const urlRegex = /(?:https?:\/\/|www\.)[^\s<>"'()]+/gi;
  const matches = text.match(urlRegex);
  return matches ? matches.length : 0;
}
