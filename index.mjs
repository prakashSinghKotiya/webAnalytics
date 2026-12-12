import http from "node:http";
import https from "node:https";
import dns from "node:dns";
import net from "node:net";
import crypto from "node:crypto";
import { monitorEventLoopDelay } from "node:perf_hooks";

// ---------- Helpers & Timing ----------
const round = (n) => (n == null ? null : Math.round(n * 100) / 100);

function median(arr) {
  if (!arr || arr.length === 0) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const loopDelay = monitorEventLoopDelay({ resolution: 10 });
loopDelay.enable();

// ---------- SSRF Protection (Connect-time validation) ----------
const blocked = new net.BlockList();
for (const [addr, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // Blocks AWS IMDS (169.254.169.254)
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
]) blocked.addSubnet(addr, bits, "ipv4");

for (const [addr, bits] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
]) blocked.addSubnet(addr, bits, "ipv6");

function isBlockedIp(ip, family) {
  if (family === 6 && ip.toLowerCase().startsWith("::ffff:")) {
    const v4 = ip.slice(7);
    if (net.isIPv4(v4)) return blocked.check(v4, "ipv4");
  }
  return blocked.check(ip, family === 6 ? "ipv6" : "ipv4");
}

function safeLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const safe = addresses.filter((a) => !isBlockedIp(a.address, a.family));
    if (safe.length === 0) {
      return callback(new Error("Blocked: target resolves to a private or non-public address"));
    }
    if (options.all) return callback(null, safe);
    callback(null, safe[0].address, safe[0].family);
  });
}

// ---------- Single High-Precision TTFB Measurement ----------
function measureOnce(url, timeoutMs) {
  return new Promise((resolve) => {
    const isHttps = url.protocol === "https:";
    const lib = isHttps ? https : http;
    const now = () => Number(process.hrtime.bigint()) / 1e6;

    const t = { start: now(), dns: 0, tcp: 0, tls: 0, sent: 0 };
    let settled = false;

    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const req = lib.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: url.pathname + url.search,
        method: "GET",
        lookup: safeLookup,
        agent: false, // Fresh socket => true cold-start TTFB measurement
        servername: net.isIP(url.hostname) ? undefined : url.hostname, // Accurate SNI
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Host: url.host,
          // Real desktop Chrome User-Agent to prevent Cloudflare / AWS WAF 403 blocks
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          Accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
          "Sec-Fetch-Dest": "document",
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Site": "none",
          "Sec-Fetch-User": "?1",
          "Upgrade-Insecure-Requests": "1",
          "Accept-Encoding": "identity", // Raw transfer avoids compression skew
          Connection: "close",
        },
      },
      (res) => {
        const t4 = now(); // First response byte arrived
        const totalTtfb = t4 - t.start; // Total: DNS + TCP + TLS + Wait
        const serverWait = t4 - (t.sent || t.start); // Chrome DevTools "Waiting (TTFB)"
        res.destroy();
        req.destroy();
        done({
          success: true,
          statusCode: res.statusCode,
          ok: res.statusCode >= 200 && res.statusCode < 400,
          ttfb: round(serverWait),
          totalToFirstByte: round(totalTtfb),
          dns: round(t.dns),
          tcp: round(t.tcp),
          tls: round(t.tls),
        });
      }
    );

    req.on("socket", (socket) => {
      let last = t.start;
      socket.once("lookup", () => {
        const n = now();
        t.dns = n - last;
        last = n;
      });
      socket.once("connect", () => {
        const n = now();
        t.tcp = n - last;
        last = n;
      });
      socket.once("secureConnect", () => {
        const n = now();
        t.tls = n - last;
        last = n;
      });
      socket.on("error", () => {}); // Prevent unhandled socket errors
    });

    req.on("finish", () => {
      t.sent = now();
    });

    req.on("error", (err) => {
      if (err.name === "AbortError" || err.code === "ABORT_ERR") {
        return done({ success: false, statusCode: 408, ttfb: null, error: "Request Timeout" });
      }
      done({ success: false, statusCode: null, ttfb: null, error: err.message || "Network Error" });
    });

    req.end();
  });
}

// ---------- Multi-Sample Median Estimator ----------
export async function measureTTFB(targetUrl, timeoutMs = 20000, samples = 3) {
  let normalized = String(targetUrl || "").trim();
  if (!/^https?:\/\//i.test(normalized)) normalized = `https://${normalized}`;

  let url;
  try {
    url = new URL(normalized);
  } catch (e) {
    return { success: false, statusCode: null, ttfb: null, error: e.message || "Invalid URL" };
  }

  loopDelay.reset();
  const results = [];
  const sampleCount = Math.max(1, Math.min(Number(samples) || 3, 5));

  for (let i = 0; i < sampleCount; i++) {
    const r = await measureOnce(url, timeoutMs);
    results.push(r);
    // Don't waste time retrying if destination host timed out or was SSRF blocked
    if (!r.success && (r.statusCode === 408 || r.error?.includes("Blocked"))) break;
  }

  const good = results.filter((r) => r.success);
  if (good.length === 0) return results[results.length - 1];

  const pick = (k) => round(median(good.map((r) => r[k])));
  const lagMs = loopDelay.mean / 1e6;

  return {
    success: true,
    statusCode: good[good.length - 1].statusCode,
    ok: good[good.length - 1].ok,
    ttfb: pick("ttfb"),
    totalToFirstByte: pick("totalToFirstByte"),
    dns: pick("dns"),
    tcp: pick("tcp"),
    tls: pick("tls"),
    min: round(Math.min(...good.map((r) => r.ttfb))),
    max: round(Math.max(...good.map((r) => r.ttfb))),
    samples: good.length,
    reliable: lagMs < 50,
  };
}

// Constant-time string comparison to prevent timing attacks
function verifySecret(received, expected) {
  if (typeof received !== "string" || typeof expected !== "string" || !expected) {
    return false;
  }
  const bufA = Buffer.from(received, "utf8");
  const bufB = Buffer.from(expected, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// ---------- AWS Lambda Handler ----------
export const handler = async (event) => {
  const headers = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, x-worker-secret, x-runner-secret",
  };

  // 1. Handle CORS Preflight OPTIONS requests
  const httpMethod =
    event.requestContext?.http?.method || event.httpMethod || "POST";
  if (httpMethod.toUpperCase() === "OPTIONS") {
    return { statusCode: 200, headers, body: JSON.stringify({ ok: true }) };
  }

  // 2. Secret Authentication
  const expectedSecret = process.env.WORKER_SECRET;
  const headerKeys = event.headers || {};
  const receivedSecret =
    headerKeys["x-worker-secret"] ||
    headerKeys["X-Worker-Secret"] ||
    headerKeys["x-runner-secret"] ||
    headerKeys["X-Runner-Secret"] ||
    event.queryStringParameters?.secret;

  if (expectedSecret && !verifySecret(receivedSecret, expectedSecret)) {
    return {
      statusCode: 401,
      headers,
      body: JSON.stringify({ error: "Unauthorized: Invalid or missing worker secret" }),
    };
  }

  // 3. Body Parsing
  let payload = event;
  if (typeof event.body === "string") {
    try {
      payload = JSON.parse(event.body);
    } catch {
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({ error: "Invalid JSON body" }),
      };
    }
  }

  const targetUrl = payload?.targetUrl;
  if (!targetUrl) {
    return {
      statusCode: 400,
      headers,
      body: JSON.stringify({ error: "Missing 'targetUrl' in request body" }),
    };
  }

  const timeoutMs = Number(payload.timeoutMs) || 20000;
  const samples = Number(payload.samples) || 3;

  // 4. Execute Measurement
  try {
    const result = await measureTTFB(targetUrl, timeoutMs, samples);
    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        ...result,
        measuredFrom: process.env.REGION_LABEL || process.env.AWS_REGION || "remote",
      }),
    };
  } catch (err) {
    // Return 200 with error details so Lambda Function URL doesn't throw a generic 500/502
    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        success: false,
        statusCode: null,
        ttfb: null,
        error: err.message || "Measurement error",
      }),
    };
  }
};
