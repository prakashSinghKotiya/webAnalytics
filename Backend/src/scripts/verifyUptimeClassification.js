import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import {
  checkUrl,
  evaluateMonitorResult,
  STATUS,
} from "../Services/uptimeChecker.Service.js";

/**
 * Automated verification for intelligent reachability classification & down alert gating:
 * - Verifies HTTP error codes (403, 404, 500, 503, 429) with valid DNS + TTFB become DEGRADED (not DOWN).
 * - Verifies WAF challenge headers are flagged as WAF_CHALLENGE without false retries or DOWN status.
 * - Verifies transient 503 recovery on retry becomes UP.
 * - Verifies true reachability failures (DNS fail, TTFB timeout, connection refused, mid-body reset) are DOWN.
 * - Verifies legacy AWS Lambda DOWN payloads with HTTP error codes + valid DNS/TTFB are normalized to DEGRADED.
 * - Verifies processResult sends alert emails ONLY on genuine reachability DOWN failures.
 *
 * Usage:
 *   node --env-file=.env src/scripts/verifyUptimeClassification.js
 */

const startStubServer = () =>
  new Promise((resolve, reject) => {
    let flakyHits = 0;
    const server = http.createServer((req, res) => {
      if (req.url === "/ok") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("ok");
        return;
      }
      if (req.url === "/slow-ok") {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "Content-Type": "text/plain" });
            res.end("slow");
          }
        }, 160);
        return;
      }
      if (req.url === "/waf-403") {
        res.writeHead(403, {
          "Content-Type": "text/html",
          server: "cloudflare",
          "cf-mitigated": "challenge",
          "cf-ray": "abc12345-BOM",
        });
        res.end("Attention Required");
        return;
      }
      if (req.url === "/plain-403") {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("Forbidden");
        return;
      }
      if (req.url === "/not-found-404") {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not Found");
        return;
      }
      if (req.url === "/server-500") {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("Internal Server Error");
        return;
      }
      if (req.url === "/server-503") {
        res.writeHead(503, { "Content-Type": "text/plain" });
        res.end("Service Unavailable");
        return;
      }
      if (req.url === "/waf-503") {
        res.writeHead(503, {
          "Content-Type": "text/html",
          server: "cloudflare",
          "cf-ray": "waf503-BOM",
        });
        res.end("Checking your browser");
        return;
      }
      if (req.url === "/flaky-503-then-200") {
        flakyHits++;
        if (flakyHits === 1) {
          res.writeHead(503, { "Content-Type": "text/plain" });
          res.end("Temporary 503");
        } else {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("Recovered");
        }
        return;
      }
      if (req.url === "/rate-429") {
        res.writeHead(429, { "Content-Type": "text/plain" });
        res.end("Too Many Requests");
        return;
      }
      if (req.url === "/timeout") {
        return; // Hold open until checkUrl timeout aborts
      }
      if (req.url === "/mid-body-drop") {
        res.writeHead(200, {
          "Content-Type": "text/plain",
          "Content-Length": "5000",
        });
        res.write("partial-chunk");
        setTimeout(() => res.socket?.destroy(), 20);
        return;
      }
      res.writeHead(200);
      res.end("default");
    });

    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: server.address().port,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });

const findUnusedPort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });

async function run() {
  const stub = await startStubServer();
  const closedPort = await findUnusedPort();
  const baseUrl = `http://127.0.0.1:${stub.port}`;

  try {
    // 1. Live probe tests via checkUrl
    const okRes = await checkUrl(`${baseUrl}/ok`, { allowPrivateNetworks: true, retries: 0 });
    assert.equal(okRes.status, STATUS.UP);
    assert.equal(okRes.reason, "HTTP_OK");
    assert.equal(okRes.httpStatus, 200);
    assert.notEqual(okRes.ttfb, null);
    assert.notEqual(okRes.responseTime, null);

    const slowRes = await checkUrl(`${baseUrl}/slow-ok`, {
      allowPrivateNetworks: true,
      degradedThreshold: 100,
      retries: 0,
    });
    assert.equal(slowRes.status, STATUS.DEGRADED);
    assert.equal(slowRes.reason, "HIGH_RESPONSE_TIME");
    assert.equal(slowRes.httpStatus, 200);

    const waf403 = await checkUrl(`${baseUrl}/waf-403`, { allowPrivateNetworks: true, retries: 0 });
    assert.equal(waf403.status, STATUS.DEGRADED);
    assert.equal(waf403.reason, "WAF_CHALLENGE");
    assert.equal(waf403.httpStatus, 403);
    assert.notEqual(waf403.ttfb, null);
    assert.notEqual(waf403.responseTime, null);

    const plain403 = await checkUrl(`${baseUrl}/plain-403`, { allowPrivateNetworks: true, retries: 0 });
    assert.equal(plain403.status, STATUS.DEGRADED);
    assert.equal(plain403.reason, "ACCESS_RESTRICTED");
    assert.equal(plain403.httpStatus, 403);

    const notFound404 = await checkUrl(`${baseUrl}/not-found-404`, { allowPrivateNetworks: true, retries: 0 });
    assert.equal(notFound404.status, STATUS.DEGRADED);
    assert.equal(notFound404.reason, "HTTP_NOT_FOUND");
    assert.equal(notFound404.httpStatus, 404);
    assert.notEqual(notFound404.ttfb, null);

    const server500 = await checkUrl(`${baseUrl}/server-500`, { allowPrivateNetworks: true, retries: 0 });
    assert.equal(server500.status, STATUS.DEGRADED);
    assert.equal(server500.reason, "SERVER_ERROR");
    assert.equal(server500.httpStatus, 500);
    assert.notEqual(server500.ttfb, null);

    const server503 = await checkUrl(`${baseUrl}/server-503`, { allowPrivateNetworks: true, retries: 0 });
    assert.equal(server503.status, STATUS.DEGRADED);
    assert.equal(server503.reason, "SERVER_ERROR");
    assert.equal(server503.httpStatus, 503);

    const waf503 = await checkUrl(`${baseUrl}/waf-503`, { allowPrivateNetworks: true, retries: 1 });
    assert.equal(waf503.status, STATUS.DEGRADED);
    assert.equal(waf503.reason, "WAF_CHALLENGE");
    assert.equal(waf503.httpStatus, 503);

    const recovered503 = await checkUrl(`${baseUrl}/flaky-503-then-200`, {
      allowPrivateNetworks: true,
      retries: 1,
      retryDelay: 20,
    });
    assert.equal(recovered503.status, STATUS.UP);
    assert.equal(recovered503.httpStatus, 200);

    const rate429 = await checkUrl(`${baseUrl}/rate-429`, { allowPrivateNetworks: true, retries: 0 });
    assert.equal(rate429.status, STATUS.DEGRADED);
    assert.equal(rate429.reason, "RATE_LIMITED");
    assert.equal(rate429.httpStatus, 429);

    const timeoutRes = await checkUrl(`${baseUrl}/timeout`, {
      allowPrivateNetworks: true,
      timeout: 1000,
      retries: 0,
    });
    assert.equal(timeoutRes.status, STATUS.DOWN);
    assert.equal(timeoutRes.reason, "TIMEOUT");
    assert.equal(timeoutRes.ttfb, null);
    assert.equal(timeoutRes.responseTime, null);

    const refusedRes = await checkUrl(`http://127.0.0.1:${closedPort}/`, {
      allowPrivateNetworks: true,
      retries: 0,
    });
    assert.equal(refusedRes.status, STATUS.DOWN);
    assert.equal(refusedRes.reason, "CONNECTION_REFUSED");
    assert.equal(refusedRes.ttfb, null);
    assert.equal(refusedRes.responseTime, null);

    const dropRes = await checkUrl(`${baseUrl}/mid-body-drop`, {
      allowPrivateNetworks: true,
      retries: 0,
    });
    assert.equal(dropRes.status, STATUS.DOWN);
    assert.equal(dropRes.reason, "CONNECTION_RESET");
    assert.equal(dropRes.responseTime, null);

    const dnsFailRes = await checkUrl("https://nonexistent.invalid.domain.test/", {
      retries: 0,
    });
    assert.equal(dnsFailRes.status, STATUS.DOWN);
    assert.equal(dnsFailRes.reason, "DNS_ERROR");
    assert.equal(dnsFailRes.DNSTime, null);
    assert.equal(dnsFailRes.dnsAddress, null);
    assert.equal(dnsFailRes.ttfb, null);
    assert.equal(dnsFailRes.responseTime, null);

    // 2. Central evaluator normalization tests (including legacy AWS Lambda DOWN responses)
    const lambda403 = evaluateMonitorResult({
      status: "DOWN",
      reason: "HTTP_ERROR",
      httpStatus: 403,
      DNSTime: 12,
      dnsAddress: "104.21.1.1",
      ttfb: 35,
      responseTime: 44,
    });
    assert.equal(lambda403.normalizedResult.status, STATUS.DEGRADED);
    assert.equal(lambda403.normalizedResult.reason, "ACCESS_RESTRICTED");
    assert.equal(lambda403.isDown, false);

    const lambda404 = evaluateMonitorResult({
      status: "DOWN",
      reason: "HTTP_ERROR",
      httpStatus: 404,
      DNSTime: 9,
      dnsAddress: "93.184.216.34",
      ttfb: 22,
      responseTime: 28,
    });
    assert.equal(lambda404.normalizedResult.status, STATUS.DEGRADED);
    assert.equal(lambda404.normalizedResult.reason, "HTTP_NOT_FOUND");
    assert.equal(lambda404.isDown, false);

    const lambda500 = evaluateMonitorResult({
      status: "DOWN",
      reason: "SERVER_ERROR",
      httpStatus: 500,
      DNSTime: 14,
      dnsAddress: "93.184.216.34",
      ttfb: 85,
      responseTime: 96,
    });
    assert.equal(lambda500.normalizedResult.status, STATUS.DEGRADED);
    assert.equal(lambda500.normalizedResult.reason, "SERVER_ERROR");
    assert.equal(lambda500.isDown, false);

    const lambdaDnsFail = evaluateMonitorResult({
      status: "DOWN",
      reason: "DNS_ERROR",
      httpStatus: null,
      DNSTime: 11, // Even if an older runner populated DNSTime on DNS failure
      dnsAddress: null,
      ttfb: null,
      responseTime: 11,
    });
    assert.equal(lambdaDnsFail.normalizedResult.status, STATUS.DOWN);
    assert.equal(lambdaDnsFail.isDown, true);

    const lambdaTtfbTimeout = evaluateMonitorResult({
      status: "DOWN",
      reason: "TIMEOUT",
      httpStatus: null,
      DNSTime: 11,
      dnsAddress: "93.184.216.34",
      ttfb: null,
      responseTime: 10002,
    });
    assert.equal(lambdaTtfbTimeout.normalizedResult.status, STATUS.DOWN);
    assert.equal(lambdaTtfbTimeout.isDown, true);

    // 3. processResult email alert gating tests (dynamically imported so pg-boss only starts if configured)
    let emailCalls = [];
    const mockSendEmail = async (payload) => {
      emailCalls.push(payload);
      return { success: true, messageId: "mock-id" };
    };

    if (process.env.DATABASE_URL) {
      const { processResult } = await import("../Workers/uptime.Worker.js");
      const { stopUptimeQueue } = await import("../queue/uptime.queue.js");

      const baseMonitor = {
        id: 999999,
        userId: 1,
        url: "https://example.com",
        interval: "15m",
        lastResult: null,
        user: { id: 1, name: "Tester", email: "tester@example.com" },
      };

      const rawLambda403 = {
        status: "DOWN",
        reason: "HTTP_ERROR",
        httpStatus: 403,
        DNSTime: 12,
        dnsAddress: "104.21.1.1",
        ttfb: 35,
        responseTime: 44,
      };
      const rawLambda404 = {
        status: "DOWN",
        reason: "HTTP_ERROR",
        httpStatus: 404,
        DNSTime: 9,
        dnsAddress: "93.184.216.34",
        ttfb: 22,
        responseTime: 28,
      };
      const rawLambda500 = {
        status: "DOWN",
        reason: "SERVER_ERROR",
        httpStatus: 500,
        DNSTime: 14,
        dnsAddress: "93.184.216.34",
        ttfb: 85,
        responseTime: 96,
      };

      // HTTP 404 / 403 / 500 / 503 with valid DNS & TTFB => DEGRADED, 0 emails
      for (const resPayload of [
        waf403,
        plain403,
        notFound404,
        server500,
        server503,
        rawLambda403,
        rawLambda404,
        rawLambda500,
      ]) {
        const out = await processResult(baseMonitor, resPayload, new Date(), {
          sendEmail: mockSendEmail,
        });
        assert.equal(out.result.status, STATUS.DEGRADED, `Expected DEGRADED for HTTP ${resPayload.httpStatus}`);
        assert.equal(out.status, "up");
        assert.equal(out.alertSent, false);
      }
      assert.equal(emailCalls.length, 0, "No emails should be sent for HTTP status errors when DNS+TTFB succeed");

      // Empty/malformed payload must fail safely rather than reporting UP
      const malformedEval = evaluateMonitorResult({});
      assert.equal(malformedEval.normalizedResult.status, STATUS.DOWN);
      assert.equal(malformedEval.isDown, true);

      // Missing from runner => 0 emails
      const missingOut = await processResult(
        baseMonitor,
        { status: "DOWN", reason: "RUNNER_MISSING", error: "Missing" },
        new Date(),
        { sendEmail: mockSendEmail, isMissingFromRunner: true }
      );
      assert.equal(missingOut.alertSent, false);
      assert.equal(emailCalls.length, 0);

      // True DNS error => DOWN + email sent
      const dnsOut = await processResult(baseMonitor, dnsFailRes, new Date(), {
        sendEmail: mockSendEmail,
      });
      assert.equal(dnsOut.result.status, STATUS.DOWN);
      assert.equal(dnsOut.status, "down");
      assert.equal(dnsOut.alertSent, true);
      assert.equal(emailCalls.length, 1);

      // True TTFB timeout => DOWN + email sent
      const timeoutOut = await processResult(baseMonitor, timeoutRes, new Date(), {
        sendEmail: mockSendEmail,
      });
      assert.equal(timeoutOut.result.status, STATUS.DOWN);
      assert.equal(timeoutOut.status, "down");
      assert.equal(timeoutOut.alertSent, true);
      assert.equal(emailCalls.length, 2);

      await stopUptimeQueue().catch(() => {});
    }

    console.log("ALL UPTIME CLASSIFICATION & ALERT GATING VERIFICATIONS PASSED!");
  } finally {
    await stub.close();
  }
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Verification failed:", err);
    process.exit(1);
  });
