import { indiaUptimeRobotEvent } from "../../queue/uptime.QeventListner.js";
import { prisma } from "../../config/db.prismaSQL.js";

/**
 * Strips internal runner fields so client sockets never receive runner metadata.
 */
const sanitizeResultPayload = (rawResult) => {
  if (!rawResult || typeof rawResult !== "object") return rawResult;
  const { runnerName, runner, runnerId, ...clean } = rawResult;
  return clean;
};

/**
 * Resolves roomId and hostinginfo for a batch of completed/legacy items.
 * Uses userId and roomId directly from the payload and ONLY queries PostgreSQL
 * as a single batched fallback if userId/roomId are missing.
 *
 * @param {Array<object>} items
 * @returns {Promise<Map<number, { userId: number, hostinginfo: any }>>}
 */
const fetchMissingMonitorOwners = async (items) => {
  const missingIds = [];
  for (const data of items) {
    if (!data) continue;
    const hasUserId =
      data.userId !== undefined && data.userId !== null && data.userId !== "";
    if (!hasUserId && !data.roomId && data.monitorId != null) {
      const monId = parseInt(data.monitorId, 10);
      if (!Number.isNaN(monId)) {
        missingIds.push(monId);
      }
    }
  }

  const fallbackMap = new Map();
  if (missingIds.length === 0) {
    return fallbackMap;
  }

  const uniqueIds = Array.from(new Set(missingIds));
  const docs = await prisma.uptimeMonitor
    .findMany({
      where: { id: { in: uniqueIds } },
      select: { id: true, userId: true, hostinginfo: true },
    })
    .catch(() => []);

  for (const doc of docs) {
    fallbackMap.set(doc.id, doc);
  }
  return fallbackMap;
};

/**
 * Checks in O(1) whether a Socket.IO room currently has connected sockets when the
 * in-memory adapter Map is present. Returns null if adapter rooms cannot be inspected
 * (e.g., mocked io in tests or external adapter), meaning emits should still proceed.
 */
const getRoomSocketCount = (io, roomId) => {
  const rooms = io?.sockets?.adapter?.rooms;
  if (rooms && typeof rooms.get === "function") {
    return rooms.get(roomId)?.size || 0;
  }
  return null;
};

/**
 * Groups completed monitor results by roomId internally and emits the exact
 * per-item `uptime:result` and `uptimeCompleted` socket events expected by the frontend.
 */
export const emitCompletedBatchToRooms = async (items, defaultJobId, io) => {
  const validItems = (items || []).filter(Boolean);
  if (validItems.length === 0) return;

  const fallbackMap = await fetchMissingMonitorOwners(validItems);
  const groupedByRoom = new Map();

  for (const data of validItems) {
    const jobId = data.jobId || defaultJobId;
    const hasUserId =
      data.userId !== undefined && data.userId !== null && data.userId !== "";
    let userRoom = data.roomId || (hasUserId ? `user:${data.userId}` : null);
    let hostinginfo = data.hostinginfo || null;

    if (!userRoom && data.monitorId != null) {
      const monId = parseInt(data.monitorId, 10);
      const doc = !Number.isNaN(monId) ? fallbackMap.get(monId) : null;
      if (doc?.userId) {
        userRoom = `user:${doc.userId}`;
      }
      if (!hostinginfo && doc?.hostinginfo) {
        hostinginfo = doc.hostinginfo;
      }
    }

    if (!userRoom) {
      console.warn(`[Uptime] No roomId/userId found for completed job ${jobId}`);
      continue;
    }

    const payload = {
      jobId,
      roomId: userRoom,
      monitorId: data.monitorId,
      url: data.url,
      result: sanitizeResultPayload(data.result),
      status: data.status || "completed",
      hostinginfo,
    };

    if (!groupedByRoom.has(userRoom)) {
      groupedByRoom.set(userRoom, []);
    }
    groupedByRoom.get(userRoom).push(payload);
  }

  for (const [userRoom, payloads] of groupedByRoom.entries()) {
    const socketCount = getRoomSocketCount(io, userRoom);
    if (socketCount === 0) {
      continue;
    }

    const roomEmitter = io.to(userRoom);
    for (const payload of payloads) {
      roomEmitter.emit("uptime:result", payload);
      roomEmitter.emit("uptimeCompleted", payload);
    }
  }
};

/**
 * Groups failed monitor alerts by roomId internally and emits the exact
 * per-item `uptime:result` and `uptimeMonitor-failed` socket events.
 */
export const emitFailedBatchToRooms = async (
  { jobId, data, monitorIds = [], failedReason },
  io
) => {
  const baseRoom =
    data?.roomId ||
    (data?.userId !== undefined && data?.userId !== null && data?.userId !== ""
      ? `user:${data.userId}`
      : null);

  const targetIds =
    Array.isArray(monitorIds) && monitorIds.length > 0
      ? monitorIds
      : data?.monitorId != null
      ? [data.monitorId]
      : [];

  if (targetIds.length === 0 && baseRoom) {
    if (getRoomSocketCount(io, baseRoom) === 0) return;
    const failPayload = {
      jobId,
      roomId: baseRoom,
      monitorId: data?.monitorId,
      error: failedReason || "Uptime check failed",
      status: "failed",
    };
    const roomEmitter = io.to(baseRoom);
    roomEmitter.emit("uptime:result", failPayload);
    roomEmitter.emit("uptimeMonitor-failed", failPayload);
    return;
  }

  let fallbackMap = new Map();
  if (!baseRoom && targetIds.length > 0) {
    const numericIds = Array.from(
      new Set(
        targetIds
          .map((id) => parseInt(id, 10))
          .filter((id) => !Number.isNaN(id))
      )
    );
    if (numericIds.length > 0) {
      const docs = await prisma.uptimeMonitor
        .findMany({
          where: { id: { in: numericIds } },
          select: { id: true, userId: true },
        })
        .catch(() => []);
      fallbackMap = new Map(docs.map((d) => [d.id, d]));
    }
  }

  const groupedByRoom = new Map();
  for (const mId of targetIds) {
    let roomId = baseRoom;
    if (!roomId && mId != null) {
      const doc = fallbackMap.get(parseInt(mId, 10));
      if (doc?.userId) {
        roomId = `user:${doc.userId}`;
      }
    }
    if (!roomId) continue;

    if (!groupedByRoom.has(roomId)) {
      groupedByRoom.set(roomId, []);
    }
    groupedByRoom.get(roomId).push({
      jobId,
      roomId,
      monitorId: mId?.toString(),
      error: failedReason || "Uptime check failed",
      status: "failed",
    });
  }

  for (const [roomId, payloads] of groupedByRoom.entries()) {
    if (getRoomSocketCount(io, roomId) === 0) {
      continue;
    }
    const roomEmitter = io.to(roomId);
    for (const failPayload of payloads) {
      roomEmitter.emit("uptime:result", failPayload);
      roomEmitter.emit("uptimeMonitor-failed", failPayload);
    }
  }
};

export const UptimeRobotEventHandler = (io) => {
  UptimeRobotEventResult(indiaUptimeRobotEvent, io);
};

export const UptimeRobotEventResult = (event, io) => {
  // Avoid unhandled stream error crashes
  event.on("error", (err) => {
    console.error("[Uptime QueueEvents] Stream error:", err);
  });

  // Primary batch completion handler (grouped by room, per-item wire contract preserved)
  event.on("completedBatch", async ({ jobId, items }) => {
    try {
      await emitCompletedBatchToRooms(items, jobId, io);
    } catch (err) {
      console.error(
        `[Uptime] Error handling completedBatch event for job ${jobId}:`,
        err
      );
    }
  });

  // Legacy single-item completion fallback
  event.on("completed", async ({ jobId, returnvalue, returnValue }) => {
    try {
      const raw = returnvalue || returnValue;
      const data = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (!data) return;

      await emitCompletedBatchToRooms([data], jobId, io);
    } catch (err) {
      console.error(
        `[Uptime] Error handling completed event for job ${jobId}:`,
        err
      );
    }
  });

  // Batch failure handler
  event.on("failedBatch", async ({ jobId, failedReason, monitorIds, data }) => {
    console.error(`[Uptime] Batch job ${jobId} failed:`, failedReason);
    try {
      await emitFailedBatchToRooms(
        { jobId, data, monitorIds, failedReason },
        io
      );
    } catch (err) {
      console.error(
        `[Uptime] Error processing failedBatch event for job ${jobId}:`,
        err
      );
    }
  });

  // Legacy single-item failure handler
  event.on("failed", async ({ jobId, failedReason, data }) => {
    console.error(`[Uptime] Job ${jobId} failed:`, failedReason);
    try {
      await emitFailedBatchToRooms({ jobId, data, failedReason }, io);
    } catch (err) {
      console.error(
        `[Uptime] Error processing failed event for job ${jobId}:`,
        err
      );
    }
  });

  // Start consuming only after the listeners above are attached
  event.start().catch((err) => {
    console.error("[Uptime] Failed to start completion listener:", err);
  });
};

export default UptimeRobotEventHandler;
