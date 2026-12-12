import crypto from "node:crypto";
import { prisma } from "../config/db.prismaSQL.js";

const GUEST_COOKIE = "gid";
const GUEST_COOKIE_MAX_AGE_MS = 1000 * 60 * 60 * 24 * 30; // 30 days

export const getGuestCookieOptions = (req) => {
  const isHttps = req?.secure || req?.headers?.["x-forwarded-proto"] === "https";
  const isProd = process.env.NODE_ENV === "production" || isHttps;
  return {
    httpOnly: true,
    signed: true,
    maxAge: GUEST_COOKIE_MAX_AGE_MS,
    secure: true,
    sameSite: "lax",
  };
};

const validGuestId = (value) =>
  typeof value === "string" && /^[a-f0-9]{32}$/i.test(value);

const isUuid = (value) =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

/**
 * Optional actor middleware for demo services.
 * Identifies authenticated users first, then enforces a STRICT COOKIE-FIRST
 * policy for guests using signed HttpOnly cookies (gid).
 * Client-supplied headers cannot tamper with or bypass the server-signed cookie identity.
 */
export const optionalActor = async (req, res, next) => {
  try {
    // 1. Check for authenticated user via Bearer token, x-session-id header, or signed cookie
    const authHeader = req.headers.authorization;
    const bearerToken = authHeader && authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
    const sessionId = req.signedCookies?.sid || bearerToken || req.headers["x-session-id"];

    if (sessionId && isUuid(sessionId)) {
      const session = await prisma.session.findFirst({
        where: { id: sessionId, expiresAt: { gt: new Date() } },
        include: { user: { omit: { password: true } } },
      });
      if (session) {
        const user = session.user;
        if (user && !user.deleted) {
          req.user = user;
          req.sessionId = session.id;
          req.roomId = `user:${user.id}`;
          return next();
        }
      }
    }

    // 2. Strict Cookie-First: Check for signed guest cookie verified by express/cookieParser
    let guestId = req.signedCookies?.[GUEST_COOKIE];

    if (!validGuestId(guestId)) {
      // Missing or tampered cookie: Server generates a fresh cryptographically strong ID
      guestId = crypto.randomBytes(16).toString("hex");
      res.cookie(GUEST_COOKIE, guestId, getGuestCookieOptions(req));
    } else {
      // Refresh cookie expiry to maintain active session
      res.cookie(GUEST_COOKIE, guestId, getGuestCookieOptions(req));
    }

    // Expose header so clients (like frontend Socket.IO handshake) can read the server-assigned ID
    res.setHeader("x-guest-id", guestId);

    req.guestId = guestId;
    req.roomId = `guest:${guestId}`;
    return next();
  } catch (error) {
    return next(error);
  }
};

/**
 * Establishes the signed HttpOnly guest cookie and returns roomId before browser opens Socket.IO.
 * Strict cookie-first: Uses existing verified cookie if valid, otherwise mints a new one.
 */
export const initializeGuestDemo = (req, res) => {
  let guestId = req.signedCookies?.[GUEST_COOKIE];

  if (!validGuestId(guestId)) {
    guestId = crypto.randomBytes(16).toString("hex");
    res.cookie(GUEST_COOKIE, guestId, getGuestCookieOptions(req));
  } else {
    res.cookie(GUEST_COOKIE, guestId, getGuestCookieOptions(req));
  }

  res.setHeader("x-guest-id", guestId);

  const roomId = `guest:${guestId}`;
  return res.status(200).json({
    success: true,
    guestId,
    roomId,
  });
};

export const guestCookieName = GUEST_COOKIE;
