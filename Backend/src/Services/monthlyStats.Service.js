import { prisma } from "../config/db.prismaSQL.js";

/**
 * Uptime status definitions shared across the backend service.
 * UP and DEGRADED both count as available.
 */
export const UPTIME_STATUS = Object.freeze({
  UP: "UP",
  DEGRADED: "DEGRADED",
  DOWN: "DOWN",
});

export const VALID_STATUSES = Object.freeze(new Set(["UP", "DEGRADED", "DOWN"]));

/**
 * Normalizes BigInt / null fields for safe JSON transmission.
 *
 * @param {object} stat
 * @returns {object}
 */
export const formatMonthlyStat = (stat) => {
  if (!stat) return null;
  const total = Number(stat.totalChecks || 0);
  const up = Number(stat.upChecks || 0);
  const degraded = Number(stat.degradedChecks || 0);
  const down = Number(stat.downChecks || 0);
  const responseTimeCount = Number(stat.responseTimeCount || 0);
  const responseTimeSumMs = Number(stat.responseTimeSumMs || 0);
  const ttfbCount = Number(stat.ttfbCount || 0);
  const ttfbSumMs = Number(stat.ttfbSumMs || 0);
  const dnsCount = Number(stat.dnsCount || 0);
  const dnsSumMs = Number(stat.dnsSumMs || 0);

  // Read-time computed metrics
  const available = up + degraded;
  const uptimePercent =
    total > 0 ? Number(((available / total) * 100).toFixed(2)) : null;

  const avgResponseTime =
    responseTimeCount > 0
      ? Number((responseTimeSumMs / responseTimeCount).toFixed(2))
      : null;

  const avgTtfb =
    ttfbCount > 0 ? Number((ttfbSumMs / ttfbCount).toFixed(2)) : null;

  const avgDnsTime =
    dnsCount > 0 ? Number((dnsSumMs / dnsCount).toFixed(2)) : null;

  return {
    id: stat.id,
    monitorId: stat.monitorId,
    userId: stat.userId,
    year: stat.year,
    month: stat.month,
    totalChecks: total,
    upChecks: up,
    degradedChecks: degraded,
    downChecks: down,
    uptimePercent,
    responseTimeCount,
    avgResponseTime,
    minResponseTime: stat.minResponseTime !== null ? Number(stat.minResponseTime) : null,
    maxResponseTime: stat.maxResponseTime !== null ? Number(stat.maxResponseTime) : null,
    avgTtfb,
    avgDnsTime,
    incidentCount: Number(stat.incidentCount || 0),
    isFinal: Boolean(stat.isFinal),
    createdAt: stat.createdAt,
    updatedAt: stat.updatedAt,
  };
};

/**
 * Aggregates a single monitor's new UptimeResult records additively into MonthlyUptimeStat.
 *
 * Watermark & transaction reasoning:
 * 1. Locks the cursor row via SELECT ... FOR UPDATE (creates with epoch 1970-01-01 if missing).
 *    This serializes concurrent cron runs and manual user refreshes.
 * 2. Cutoff margin: now() - 5 minutes. Prevents skipping checks committed slightly out of order.
 * 3. Aggregates only rows where checkedAt > aggregatedUntil AND checkedAt <= cutoff.
 * 4. Counts transitions into DOWN (incidents) using LAG() with carry-over from cursor.lastStatus.
 * 5. Uses INSERT ... ON CONFLICT ("monitorId", "year", "month") DO UPDATE to ADD counters and sums.
 * 6. Advances aggregatedUntil to cutoff and updates cursor.lastStatus in the same transaction.
 *
 * @param {number} monitorId
 * @returns {Promise<{ aggregatedMonths: number, rowsProcessed: number, cutoff: Date }>}
 */
export const aggregateMonitor = async (monitorId, options = {}) => {
  const monId = Number(monitorId);
  if (!Number.isInteger(monId) || monId <= 0) {
    throw new Error(`Invalid monitorId: ${monitorId}`);
  }

  // Safety cutoff margin of 5 minutes before current time (or custom cutoff for testing)
  const cutoff =
    options.cutoff instanceof Date
      ? options.cutoff
      : new Date(Date.now() - 5 * 60 * 1000);

  return prisma.$transaction(async (tx) => {
    // 1. Verify monitor exists and get userId
    const monitor = await tx.uptimeMonitor.findUnique({
      where: { id: monId },
      select: { id: true, userId: true },
    });
    if (!monitor) {
      throw new Error(`Monitor ${monId} not found`);
    }

    // 2. Lock or initialize the cursor row
    const cursorRows = await tx.$queryRaw`
      SELECT "monitorId", "aggregatedUntil", "lastStatus"
      FROM "UptimeStatsCursor"
      WHERE "monitorId" = ${monId}
      FOR UPDATE
    `;

    let aggregatedUntil = new Date(0); // Epoch default for first run (aggregates all existing rows)
    let lastStatus = null;

    if (cursorRows && cursorRows.length > 0) {
      aggregatedUntil = new Date(cursorRows[0].aggregatedUntil);
      lastStatus = cursorRows[0].lastStatus;
    } else {
      // First run: insert cursor row locked in this transaction
      await tx.$executeRaw`
        INSERT INTO "UptimeStatsCursor" ("monitorId", "aggregatedUntil", "lastStatus", "updatedAt")
        VALUES (${monId}, ${aggregatedUntil}, NULL, NOW())
        ON CONFLICT ("monitorId") DO NOTHING
      `;
    }

    // If the cutoff is not strictly after aggregatedUntil, nothing to do
    if (cutoff <= aggregatedUntil) {
      return { aggregatedMonths: 0, rowsProcessed: 0, cutoff };
    }

    // 3. Aggregate counters & sums grouped by UTC year and month (PG 10 safe: CASE WHEN)
    const monthAggregates = await tx.$queryRaw`
      SELECT
        EXTRACT(YEAR FROM "checkedAt")::int AS "year",
        EXTRACT(MONTH FROM "checkedAt")::int AS "month",
        COUNT(*)::int AS "totalChecks",
        SUM(CASE WHEN result->>'status' = 'UP' THEN 1 ELSE 0 END)::int AS "upChecks",
        SUM(CASE WHEN result->>'status' = 'DEGRADED' THEN 1 ELSE 0 END)::int AS "degradedChecks",
        SUM(CASE WHEN result->>'status' = 'DOWN' THEN 1 ELSE 0 END)::int AS "downChecks",
        SUM(CASE
              WHEN (result->>'status' = 'UP' OR result->>'status' = 'DEGRADED')
                   AND result->>'responseTime' IS NOT NULL
              THEN (result->>'responseTime')::bigint
              ELSE 0
            END)::text AS "responseTimeSumMs",
        SUM(CASE
              WHEN (result->>'status' = 'UP' OR result->>'status' = 'DEGRADED')
                   AND result->>'responseTime' IS NOT NULL
              THEN 1
              ELSE 0
            END)::int AS "responseTimeCount",
        MIN(CASE
              WHEN (result->>'status' = 'UP' OR result->>'status' = 'DEGRADED')
                   AND result->>'responseTime' IS NOT NULL
                   AND (result->>'responseTime')::float > 0
              THEN (result->>'responseTime')::float
            END)::float8 AS "minResponseTime",
        MAX(CASE
              WHEN (result->>'status' = 'UP' OR result->>'status' = 'DEGRADED')
                   AND result->>'responseTime' IS NOT NULL
              THEN (result->>'responseTime')::float
            END)::float8 AS "maxResponseTime",
        SUM(CASE WHEN result->>'ttfb' IS NOT NULL THEN (result->>'ttfb')::float ELSE 0 END)::float8 AS "ttfbSumMs",
        SUM(CASE WHEN result->>'ttfb' IS NOT NULL THEN 1 ELSE 0 END)::int AS "ttfbCount",
        SUM(CASE WHEN result->>'DNSTime' IS NOT NULL THEN (result->>'DNSTime')::float ELSE 0 END)::float8 AS "dnsSumMs",
        SUM(CASE WHEN result->>'DNSTime' IS NOT NULL THEN 1 ELSE 0 END)::int AS "dnsCount"
      FROM "UptimeResult"
      WHERE "monitorId" = ${monId}
        AND "checkedAt" > ${aggregatedUntil}
        AND "checkedAt" <= ${cutoff}
        AND result->>'status' IN ('UP', 'DEGRADED', 'DOWN')
      GROUP BY 1, 2
      ORDER BY 1 ASC, 2 ASC
    `;

    // 4. Calculate incident transitions into DOWN per month using LAG() with cursor.lastStatus carry-over
    const incidentRows = await tx.$queryRaw`
      WITH ordered_window AS (
        SELECT
          EXTRACT(YEAR FROM "checkedAt")::int AS "year",
          EXTRACT(MONTH FROM "checkedAt")::int AS "month",
          result->>'status' AS "current_status",
          LAG(result->>'status') OVER (ORDER BY "checkedAt" ASC) AS "prev_status",
          ROW_NUMBER() OVER (ORDER BY "checkedAt" ASC) AS "row_num"
        FROM "UptimeResult"
        WHERE "monitorId" = ${monId}
          AND "checkedAt" > ${aggregatedUntil}
          AND "checkedAt" <= ${cutoff}
          AND result->>'status' IN ('UP', 'DEGRADED', 'DOWN')
      )
      SELECT
        "year",
        "month",
        COUNT(*)::int AS "incidentCount"
      FROM ordered_window
      WHERE "current_status" = 'DOWN'
        AND (
          ("row_num" = 1 AND (${lastStatus}::text IS NULL OR ${lastStatus}::text != 'DOWN'))
          OR ("row_num" > 1 AND "prev_status" != 'DOWN')
        )
      GROUP BY "year", "month"
    `;

    const incidentMap = new Map();
    for (const inc of incidentRows) {
      incidentMap.set(`${inc.year}-${inc.month}`, Number(inc.incidentCount));
    }

    // 5. Get the latest status in this window to advance cursor.lastStatus
    const latestCheck = await tx.$queryRaw`
      SELECT result->>'status' AS "status"
      FROM "UptimeResult"
      WHERE "monitorId" = ${monId}
        AND "checkedAt" > ${aggregatedUntil}
        AND "checkedAt" <= ${cutoff}
        AND result->>'status' IN ('UP', 'DEGRADED', 'DOWN')
      ORDER BY "checkedAt" DESC
      LIMIT 1
    `;

    const newLastStatus =
      latestCheck && latestCheck.length > 0 ? latestCheck[0].status : lastStatus;

    let rowsProcessed = 0;

    // 6. Additively upsert each month's metrics
    for (const agg of monthAggregates) {
      const year = Number(agg.year);
      const month = Number(agg.month);
      const totalChecks = Number(agg.totalChecks);
      const upChecks = Number(agg.upChecks);
      const degradedChecks = Number(agg.degradedChecks);
      const downChecks = Number(agg.downChecks);
      const responseTimeSumMs = BigInt(agg.responseTimeSumMs || "0");
      const responseTimeCount = Number(agg.responseTimeCount);
      const minResponseTime = agg.minResponseTime !== null ? Number(agg.minResponseTime) : null;
      const maxResponseTime = agg.maxResponseTime !== null ? Number(agg.maxResponseTime) : null;
      const ttfbSumMs = Number(agg.ttfbSumMs || 0);
      const ttfbCount = Number(agg.ttfbCount);
      const dnsSumMs = Number(agg.dnsSumMs || 0);
      const dnsCount = Number(agg.dnsCount);
      const incidentCount = incidentMap.get(`${year}-${month}`) || 0;

      rowsProcessed += totalChecks;

      await tx.$executeRaw`
        INSERT INTO "MonthlyUptimeStat" (
          "monitorId", "userId", "year", "month",
          "totalChecks", "upChecks", "degradedChecks", "downChecks",
          "responseTimeSumMs", "responseTimeCount",
          "minResponseTime", "maxResponseTime",
          "ttfbSumMs", "ttfbCount",
          "dnsSumMs", "dnsCount",
          "incidentCount", "isFinal",
          "createdAt", "updatedAt"
        ) VALUES (
          ${monId}, ${monitor.userId}, ${year}, ${month},
          ${totalChecks}, ${upChecks}, ${degradedChecks}, ${downChecks},
          ${responseTimeSumMs}, ${responseTimeCount},
          ${minResponseTime}, ${maxResponseTime},
          ${ttfbSumMs}, ${ttfbCount},
          ${dnsSumMs}, ${dnsCount},
          ${incidentCount}, false,
          NOW(), NOW()
        )
        ON CONFLICT ("monitorId", "year", "month") DO UPDATE SET
          "totalChecks"        = "MonthlyUptimeStat"."totalChecks" + EXCLUDED."totalChecks",
          "upChecks"           = "MonthlyUptimeStat"."upChecks" + EXCLUDED."upChecks",
          "degradedChecks"     = "MonthlyUptimeStat"."degradedChecks" + EXCLUDED."degradedChecks",
          "downChecks"         = "MonthlyUptimeStat"."downChecks" + EXCLUDED."downChecks",
          "responseTimeSumMs"  = "MonthlyUptimeStat"."responseTimeSumMs" + EXCLUDED."responseTimeSumMs",
          "responseTimeCount"  = "MonthlyUptimeStat"."responseTimeCount" + EXCLUDED."responseTimeCount",
          "minResponseTime"    = CASE
                                   WHEN "MonthlyUptimeStat"."minResponseTime" IS NULL THEN EXCLUDED."minResponseTime"
                                   WHEN EXCLUDED."minResponseTime" IS NULL THEN "MonthlyUptimeStat"."minResponseTime"
                                   ELSE LEAST("MonthlyUptimeStat"."minResponseTime", EXCLUDED."minResponseTime")
                                 END,
          "maxResponseTime"    = CASE
                                   WHEN "MonthlyUptimeStat"."maxResponseTime" IS NULL THEN EXCLUDED."maxResponseTime"
                                   WHEN EXCLUDED."maxResponseTime" IS NULL THEN "MonthlyUptimeStat"."maxResponseTime"
                                   ELSE GREATEST("MonthlyUptimeStat"."maxResponseTime", EXCLUDED."maxResponseTime")
                                 END,
          "ttfbSumMs"          = "MonthlyUptimeStat"."ttfbSumMs" + EXCLUDED."ttfbSumMs",
          "ttfbCount"          = "MonthlyUptimeStat"."ttfbCount" + EXCLUDED."ttfbCount",
          "dnsSumMs"           = "MonthlyUptimeStat"."dnsSumMs" + EXCLUDED."dnsSumMs",
          "dnsCount"           = "MonthlyUptimeStat"."dnsCount" + EXCLUDED."dnsCount",
          "incidentCount"      = "MonthlyUptimeStat"."incidentCount" + EXCLUDED."incidentCount",
          "updatedAt"          = NOW()
      `;
    }

    // 7. Advance the watermark in the same transaction
    await tx.$executeRaw`
      INSERT INTO "UptimeStatsCursor" ("monitorId", "aggregatedUntil", "lastStatus", "updatedAt")
      VALUES (${monId}, ${cutoff}, ${newLastStatus}, NOW())
      ON CONFLICT ("monitorId") DO UPDATE SET
        "aggregatedUntil" = ${cutoff},
        "lastStatus"      = ${newLastStatus},
        "updatedAt"       = NOW()
    `;

    return {
      aggregatedMonths: monthAggregates.length,
      rowsProcessed,
      cutoff,
    };
  });
};

/**
 * Marks past calendar months (older than the current UTC month) as finalized.
 *
 * @returns {Promise<number>} Number of rows updated
 */
export const finalizePreviousMonths = async () => {
  const now = new Date();
  const currentYear = now.getUTCFullYear();
  const currentMonth = now.getUTCMonth() + 1;

  const result = await prisma.$executeRaw`
    UPDATE "MonthlyUptimeStat"
    SET "isFinal" = true, "updatedAt" = NOW()
    WHERE "isFinal" = false
      AND ("year" < ${currentYear} OR ("year" = ${currentYear} AND "month" < ${currentMonth}))
  `;

  return result;
};

/**
 * Sequentially aggregates monthly stats for all monitors (both active and paused).
 * Processed in sequential chunks so individual failures never halt the batch.
 *
 * @param {number} [batchSize=50]
 * @returns {Promise<{ processed: number, failed: number, totalRows: number }>}
 */
export const aggregateAllMonitors = async (batchSize = 50) => {
  let processed = 0;
  let failed = 0;
  let totalRows = 0;
  let cursorId = 0;

  while (true) {
    const monitors = await prisma.uptimeMonitor.findMany({
      where: { id: { gt: cursorId } },
      select: { id: true, url: true, status: true },
      orderBy: { id: "asc" },
      take: batchSize,
    });

    if (!monitors || monitors.length === 0) {
      break;
    }

    for (const mon of monitors) {
      try {
        const result = await aggregateMonitor(mon.id);
        totalRows += result.rowsProcessed;
        processed++;
        if (result.rowsProcessed > 0) {
          console.log(
            `[MonthlyStats] Monitor ${mon.id} (${mon.url}): aggregated ${result.rowsProcessed} checks across ${result.aggregatedMonths} month(s).`
          );
        }
      } catch (err) {
        failed++;
        console.error(
          `[MonthlyStats] Failed to aggregate monitor ${mon.id} (${mon.url}):`,
          err.message
        );
      }
    }

    cursorId = monitors[monitors.length - 1].id;
  }

  // Finalize any past months once the pass is done
  await finalizePreviousMonths().catch((err) => {
    console.error("[MonthlyStats] Error finalizing previous months:", err);
  });

  return { processed, failed, totalRows };
};
