import crypto from "node:crypto";
import { prisma } from "../config/db.prismaSQL.js";

export const GUEST_DAILY_LIMIT = 6;
export const IP_DAILY_LIMIT = 6; // Headroom for NAT/shared office/home Wi-Fi

export const startOfNextUtcDay = () => {
  const next = new Date();
  next.setUTCHours(24, 0, 0, 0);
  return next;
};

/**
 * Normalizes client IP to prevent IPv6 privacy address rotation bypass.
 * IPv4: "192.168.1.1" -> "192.168.1.1"
 * IPv6: "2001:0db8:85a3:0000:0000:8a2e:0370:7334" -> "2001:0db8:85a3:0000/64"
 */
export const normalizeClientIp = (req) => {
  const forwarded = req.headers["x-forwarded-for"];
  let rawIp = (forwarded ? forwarded.split(",")[0].trim() : req.ip) || req.socket?.remoteAddress || "127.0.0.1";

  // Normalize IPv4-mapped IPv6 (::ffff:127.0.0.1 -> 127.0.0.1)
  if (rawIp.toLowerCase().startsWith("::ffff:")) {
    rawIp = rawIp.slice(7);
  }

  // IPv6: Apply /64 subnet mask (first 4 hextets)
  if (rawIp.includes(":")) {
    const hextets = rawIp.split(":");
    return `${hextets.slice(0, 4).join(":")}/64`;
  }

  return rawIp;
};

/**
 * Centralized guest demo reservation middleware.
 * Enforces a COMPOUND quota:
 * 1. Strict per-device/guest limit of 6 requests per 24h across all demo services.
 * 2. Strict per-network/IP limit of 10 requests per 24h to prevent Incognito/Cookie-clear bypass.
 * Completely race-condition free via PostgreSQL atomic transactions with row-level conditional locks.
 */
export const reserveGuestDemo = (service) => async (req, res, next) => {
  // Authenticated users bypass demo limits entirely
  if (req.user) return next();

  if (!req.guestId) {
    return res.status(401).json({
      success: false,
      code: "GUEST_SESSION_REQUIRED",
      message: "Guest session required. Please initialize a demo session first.",
    });
  }

  const clientIp = normalizeClientIp(req);
  const reservationId = crypto.randomUUID();
  const day = new Date().toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
  const nextReset = startOfNextUtcDay();
  const expiresAt = new Date(nextReset.getTime() + 1000 * 60 * 60 * 24); // 24-hour retention buffer
  const targetUrl = req.targetUrl || req.targetHostname || req.body?.url;

  try {
    const outcome = await prisma.$transaction(async (tx) => {
      // 1. IP LIMIT: Idempotent insert of today's IP row
      await tx.guestIpUsage.createMany({
        data: [{ ipAddress: clientIp, day, expiresAt }],
        skipDuplicates: true,
      });

      // Atomic conditional increment for IP
      const { count: ipUpdated } = await tx.guestIpUsage.updateMany({
        where: { ipAddress: clientIp, day, count: { lt: IP_DAILY_LIMIT } },
        data: { count: { increment: 1 } },
      });

      if (ipUpdated === 0) {
        return { error: "IP_LIMIT_EXCEEDED" };
      }

      // 2. GUEST LIMIT: Idempotent insert of today's guest row
      await tx.guestDemoUsage.createMany({
        data: [{ guestId: req.guestId, day, expiresAt }],
        skipDuplicates: true,
      });

      // Atomic conditional increment for Guest ID
      const { count: guestUpdated } = await tx.guestDemoUsage.updateMany({
        where: { guestId: req.guestId, day, count: { lt: GUEST_DAILY_LIMIT } },
        data: { count: { increment: 1 } },
      });

      if (guestUpdated === 0) {
        // Revert IP increment since guest quota check failed
        await tx.guestIpUsage.updateMany({
          where: { ipAddress: clientIp, day, count: { gt: 0 } },
          data: { count: { decrement: 1 } },
        });
        return { error: "GUEST_LIMIT_EXCEEDED" };
      }

      // 3. Record audit history and retrieve the updated count
      const updatedGuest = await tx.guestDemoUsage.update({
        where: { guestId_day: { guestId: req.guestId, day } },
        data: {
          history: {
            create: {
              reservationId,
              service,
              url: targetUrl,
              usedAt: new Date(),
            },
          },
        },
        select: { count: true },
      });

      return { success: true, count: updatedGuest.count };
    } );

    if (outcome.error === "IP_LIMIT_EXCEEDED") {
      return res.status(429).json({
        success: false,
        code: "IP_DEMO_LIMIT_EXCEEDED",
        message: `Your network has reached the daily limit of ${IP_DAILY_LIMIT} free demo requests.`,
        limit: IP_DAILY_LIMIT,
        remaining: 0,
        nextAvailableAt: nextReset.toISOString(),
      });
    }

    if (outcome.error === "GUEST_LIMIT_EXCEEDED") {
      return res.status(429).json({
        success: false,
        code: "GUEST_DEMO_LIMIT_EXCEEDED",
        message: `You have reached the daily limit of ${GUEST_DAILY_LIMIT} free demo requests across all services.`,
        limit: GUEST_DAILY_LIMIT,
        remaining: 0,
        nextAvailableAt: nextReset.toISOString(),
      });
    }

    const currentCount = outcome.count;

    // 4. Attach quota and reservation information to req for controllers & response payloads
    req.guestDemoUsage = {
      guestId: req.guestId,
      clientIp,
      day,
      service,
      reservationId,
    };
    req.guestDemoRemaining = Math.max(0, GUEST_DAILY_LIMIT - currentCount);
    req.guestDemoTotalLimit = GUEST_DAILY_LIMIT;
    req.guestDemoNextAvailableAt = nextReset;

    return next();
  } catch (err) {
    console.error("[GuestDemoUsage] Error in reserveGuestDemo:", err);
    return next(err);
  }
};

/**
 * Rollback quota reservation if a request fails validation or queueing.
 * Decrements both guest and IP counters and cleans up history using reservationId.
 */
export const releaseGuestDemoReservation = async (req) => {
  if (!req?.guestDemoUsage) return;
  const { guestId, clientIp, day, reservationId } = req.guestDemoUsage;

  try {
    await prisma.$transaction(async (tx) => {
      // 1. Decrement guest count only if > 0
      await tx.guestDemoUsage.updateMany({
        where: { guestId, day, count: { gt: 0 } },
        data: { count: { decrement: 1 } },
      });

      // 2. Decrement IP count only if > 0
      if (clientIp) {
        await tx.guestIpUsage.updateMany({
          where: { ipAddress: clientIp, day, count: { gt: 0 } },
          data: { count: { decrement: 1 } },
        });
      }

      // 3. Remove history entry
      if (reservationId) {
        await tx.guestDemoUsageHistory.deleteMany({
          where: { reservationId, usage: { guestId, day } },
        });
      } else {
        const last = await tx.guestDemoUsageHistory.findFirst({
          where: { usage: { guestId, day } },
          orderBy: { id: "desc" },
          select: { id: true },
        });
        if (last) {
          await tx.guestDemoUsageHistory.delete({ where: { id: last.id } });
        }
      }
    });
  } catch (err) {
    console.error("[GuestDemoUsage] Error releasing reservation:", err.message);
  }
};
