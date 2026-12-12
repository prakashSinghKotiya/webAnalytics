import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.prismaSQL.js";

const INTERVAL_MS_MAP = Object.freeze({
  "1m": 60_000,
  m1: 60_000,
  "5m": 300_000,
  m5: 300_000,
  "10m": 600_000,
  m10: 600_000,
  "15m": 900_000,
  m15: 900_000,
  "30m": 1_800_000,
  m30: 1_800_000,
  "1h": 3_600_000,
  h1: 3_600_000,
});

const UPDATE_CHUNK_SIZE = 500;
const PHASE_TOLERANCE_MS = 1_500;

/**
 * Deterministic 32-bit Knuth/FNV hash of monitor ID mapped into [0, intervalMs).
 *
 * @param {number} id
 * @param {number} intervalMs
 * @returns {number}
 */
export const computeDeterministicPhaseMs = (id, intervalMs) => {
  const mixed = Math.imul(Number(id) >>> 0, 2654435761) >>> 0;
  return mixed % intervalMs;
};

/**
 * Computes the idempotent phase-locked target nextCheckAt strictly in (nowMs, nowMs + intervalMs].
 * If the monitor's current nextCheckAt is already within (nowMs, nowMs + intervalMs] and aligned
 * to its deterministic phase (within PHASE_TOLERANCE_MS), returns null (no update needed).
 *
 * @param {{ id: number, interval: string, nextCheckAt: Date }} monitor
 * @param {number} nowMs
 * @returns {Date|null}
 */
export const computeIdempotentStaggerTarget = (monitor, nowMs = Date.now()) => {
  const intervalMs = INTERVAL_MS_MAP[monitor.interval] || 300_000;
  const phaseMs = computeDeterministicPhaseMs(monitor.id, intervalMs);

  const currentMs =
    monitor.nextCheckAt instanceof Date
      ? monitor.nextCheckAt.getTime()
      : new Date(monitor.nextCheckAt).getTime();

  // Check if already aligned to deterministic phase within [nowMs, nowMs + intervalMs]
  if (
    Number.isFinite(currentMs) &&
    currentMs > nowMs &&
    currentMs <= nowMs + intervalMs
  ) {
    const currentPhase = ((currentMs % intervalMs) + intervalMs) % intervalMs;
    const rawDiff = Math.abs(currentPhase - phaseMs);
    const circularDiff = Math.min(rawDiff, intervalMs - rawDiff);
    if (circularDiff <= PHASE_TOLERANCE_MS) {
      return null; // Already staggered cleanly; idempotent no-op
    }
  }

  const bucketStartMs = Math.floor(nowMs / intervalMs) * intervalMs;
  let targetMs = bucketStartMs + phaseMs;
  if (targetMs <= nowMs) {
    targetMs += intervalMs;
  }

  return new Date(targetMs);
};

export const runStaggerMonitors = async ({ dryRun = false } = {}) => {
  const nowMs = Date.now();

  const activeMonitors = await prisma.uptimeMonitor.findMany({
    where: { status: "active" },
    select: { id: true, interval: true, nextCheckAt: true },
    orderBy: { id: "asc" },
  });

  const plannedUpdates = [];
  let alreadyAligned = 0;
  const bucketCounts1m = new Array(6).fill(0); // 10s buckets across 60s for preview

  for (const mon of activeMonitors) {
    const intervalMs = INTERVAL_MS_MAP[mon.interval] || 300_000;
    const phaseMs = computeDeterministicPhaseMs(mon.id, intervalMs);
    if (intervalMs === 60_000) {
      bucketCounts1m[Math.min(5, Math.floor(phaseMs / 10_000))]++;
    }

    const target = computeIdempotentStaggerTarget(mon, nowMs);
    if (!target) {
      alreadyAligned++;
    } else {
      plannedUpdates.push({ id: mon.id, nextCheckAtIso: target.toISOString() });
    }
  }

  let updatedCount = 0;

  if (!dryRun && plannedUpdates.length > 0) {
    for (let i = 0; i < plannedUpdates.length; i += UPDATE_CHUNK_SIZE) {
      const chunk = plannedUpdates.slice(i, i + UPDATE_CHUNK_SIZE);
      const valueRows = chunk.map(
        (row) =>
          Prisma.sql`(${row.id}::int, (${row.nextCheckAtIso}::timestamptz AT TIME ZONE 'UTC'))`
      );

      const affected = await prisma.$executeRaw`
        UPDATE "UptimeMonitor" AS m
        SET "nextCheckAt" = v."nextCheckAt",
            "updatedAt" = (NOW() AT TIME ZONE 'UTC')
        FROM (VALUES ${Prisma.join(valueRows)}) AS v("id", "nextCheckAt")
        WHERE m."id" = v."id"
      `;
      updatedCount += Number(affected || 0);
    }
  }

  const summary = {
    dryRun,
    totalActive: activeMonitors.length,
    alreadyAligned,
    toUpdate: plannedUpdates.length,
    updated: dryRun ? 0 : updatedCount,
    oneMinuteTenSecondBuckets: bucketCounts1m,
  };

  console.log(JSON.stringify({ event: "uptime.stagger_monitors", ...summary }));
  return summary;
};

const isDirectExecution = (() => {
  if (!process.argv[1]) return false;
  try {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (isDirectExecution) {
  const dryRun = process.argv.includes("--dry-run");
  runStaggerMonitors({ dryRun })
    .then(async () => {
      await prisma.$disconnect();
      process.exit(0);
    })
    .catch(async (err) => {
      console.error("[stagger-monitors] Failed:", err);
      await prisma.$disconnect().catch(() => {});
      process.exit(1);
    });
}

export default runStaggerMonitors;
