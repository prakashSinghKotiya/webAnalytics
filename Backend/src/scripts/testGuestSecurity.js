import assert from "node:assert/strict";
import crypto from "node:crypto";
import cookieParser from "cookie-parser";
import { prisma } from "../config/db.prismaSQL.js";
import {
  optionalActor,
  initializeGuestDemo,
  guestCookieName,
  getGuestCookieOptions,
} from "../Middleware/guestDemo.Mw.js";
import {
  reserveGuestDemo,
  releaseGuestDemoReservation,
  normalizeClientIp,
  GUEST_DAILY_LIMIT,
  IP_DAILY_LIMIT,
} from "../Middleware/guestDemoUsage.Mw.js";

const cookieSecret = process.env.COOKIE_SECRET || "default_test_secret";

async function runTests() {
  console.log("=".repeat(60));
  console.log("TESTING GUEST SECURITY & IP TRACKING ENFORCEMENT");
  console.log("=".repeat(60));

  // -------------------------------------------------------------
  // Test 1: normalizeClientIp helper
  // -------------------------------------------------------------
  console.log("\n[Test 1] Testing normalizeClientIp...");
  const reqIpv4 = { ip: "203.0.113.195", headers: {} };
  assert.equal(normalizeClientIp(reqIpv4), "203.0.113.195");

  const reqIpv4Mapped = { ip: "::ffff:198.51.100.4", headers: {} };
  assert.equal(normalizeClientIp(reqIpv4Mapped), "198.51.100.4");

  const reqIpv6 = { ip: "2001:0db8:85a3:0000:0000:8a2e:0370:7334", headers: {} };
  assert.equal(normalizeClientIp(reqIpv6), "2001:0db8:85a3:0000/64");

  const reqForwarded = { headers: { "x-forwarded-for": "192.0.2.1, 10.0.0.1" } };
  assert.equal(normalizeClientIp(reqForwarded), "192.0.2.1");
  console.log("✓ normalizeClientIp passed for IPv4, IPv4-mapped, IPv6 /64 subnet, and X-Forwarded-For.");

  // -------------------------------------------------------------
  // Test 2: Strict Cookie-First in optionalActor & initializeGuestDemo
  // -------------------------------------------------------------
  console.log("\n[Test 2] Testing Strict Cookie-First in optionalActor...");
  const legitimateGuestId = crypto.randomBytes(16).toString("hex");
  const attackerFakeGuestId = "ffffffffffffffffffffffffffffffff";

  // Simulate cookie signed by express cookieParser
  const signedCookieValue = cookieParser.signedCookie(
    cookieParser.signedCookies({ [guestCookieName]: legitimateGuestId }, cookieSecret)[guestCookieName] || "",
    cookieSecret
  );

  const mockRes = {
    cookies: {},
    headers: {},
    statusCode: 200,
    cookie(name, val, opts) { this.cookies[name] = { val, opts }; },
    setHeader(name, val) { this.headers[name] = val; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; },
  };

  const mockReqWithTamperedHeader = {
    headers: {
      "x-guest-id": attackerFakeGuestId, // Attacker trying to spoof guestId via header
    },
    signedCookies: {
      [guestCookieName]: legitimateGuestId, // Verified signed cookie
    },
  };

  let nextCalled = false;
  await optionalActor(mockReqWithTamperedHeader, mockRes, () => { nextCalled = true; });

  assert.equal(nextCalled, true);
  assert.equal(
    mockReqWithTamperedHeader.guestId,
    legitimateGuestId,
    "Signed cookie MUST override any attacker-supplied x-guest-id header"
  );
  assert.equal(
    mockReqWithTamperedHeader.roomId,
    `guest:${legitimateGuestId}`,
    "Room ID must match signed cookie"
  );
  console.log("✓ Strict Cookie-First passed: Attacker header spoofing was blocked and ignored.");

  // -------------------------------------------------------------
  // Test 3: New visitor mints server-signed cookie
  // -------------------------------------------------------------
  console.log("\n[Test 3] Testing new visitor cookie minting...");
  const mockResNew = {
    cookies: {},
    headers: {},
    statusCode: 200,
    cookie(name, val, opts) { this.cookies[name] = { val, opts }; },
    setHeader(name, val) { this.headers[name] = val; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; },
  };
  const mockReqNew = { headers: {}, signedCookies: {} };

  await optionalActor(mockReqNew, mockResNew, () => {});
  assert.ok(mockReqNew.guestId && mockReqNew.guestId.length === 32, "New 32-hex guestId must be generated");
  assert.ok(mockResNew.cookies[guestCookieName], "Signed cookie must be set on response");
  assert.equal(mockResNew.cookies[guestCookieName].opts.httpOnly, true, "Cookie MUST be httpOnly");
  assert.equal(mockResNew.cookies[guestCookieName].opts.signed, true, "Cookie MUST be signed");
  console.log("✓ New visitor passed: Server generated 32-hex ID and set HttpOnly signed cookie.");

  // -------------------------------------------------------------
  // Test 4: Compound Quota Enforcement (Guest Quota + IP Quota)
  // -------------------------------------------------------------
  console.log("\n[Test 4] Testing IP + Guest Compound Quota Enforcement...");
  const testIp = `test-ip-${Date.now()}`;
  const day = new Date().toISOString().slice(0, 10);

  try {
    // 4A: Clean up any test pollution
    await prisma.guestIpUsage.deleteMany({ where: { ipAddress: testIp } });

    const guest1 = crypto.randomBytes(16).toString("hex");

    // Run 6 requests for guest1 (should all succeed)
    for (let i = 1; i <= GUEST_DAILY_LIMIT; i++) {
      let passed = false;
      const req = {
        guestId: guest1,
        headers: { "x-forwarded-for": testIp },
        targetUrl: "https://example.com",
      };
      const res = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.payload = payload; return this; },
      };

      await reserveGuestDemo("ttfb")(req, res, () => { passed = true; });
      assert.equal(passed, true, `Guest 1 request ${i} must succeed`);
      assert.equal(req.guestDemoRemaining, GUEST_DAILY_LIMIT - i);
    }
    console.log(`✓ Guest 1 successfully used all ${GUEST_DAILY_LIMIT} requests.`);

    // Request 7 for guest1 must be blocked by GUEST_DEMO_LIMIT_EXCEEDED
    let passedGuest1Extra = false;
    const reqExtra = {
      guestId: guest1,
      headers: { "x-forwarded-for": testIp },
      targetUrl: "https://example.com",
    };
    const resExtra = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.payload = payload; return this; },
    };
    await reserveGuestDemo("ttfb")(reqExtra, resExtra, () => { passedGuest1Extra = true; });
    assert.equal(passedGuest1Extra, false, "Request 7 for guest1 must not pass");
    assert.equal(resExtra.statusCode, 429);
    assert.equal(resExtra.payload?.code, "GUEST_DEMO_LIMIT_EXCEEDED");
    console.log("✓ Guest 1 request 7 correctly rejected with GUEST_DEMO_LIMIT_EXCEEDED (429).");

    // 4B: Attacker clears cookies / opens Incognito (creates Guest 2 from SAME IP)
    console.log("\n[Test 5] Simulating Attacker Incognito / Cookie-Clear from same IP...");
    const guest2 = crypto.randomBytes(16).toString("hex");

    // IP already used 6 out of 10 requests. Guest 2 should be allowed 4 more requests before IP limit hits!
    const remainingForIp = IP_DAILY_LIMIT - GUEST_DAILY_LIMIT; // 10 - 6 = 4

    for (let i = 1; i <= remainingForIp; i++) {
      let passed = false;
      const req = {
        guestId: guest2,
        headers: { "x-forwarded-for": testIp },
        targetUrl: "https://example.com",
      };
      const res = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.payload = payload; return this; },
      };
      await reserveGuestDemo("ttfb")(req, res, () => { passed = true; });
      assert.equal(passed, true, `Guest 2 request ${i} from same IP must succeed up to IP limit`);
    }
    console.log(`✓ Guest 2 used remaining ${remainingForIp} requests allowed for this IP.`);

    // Now IP limit (10) is completely exhausted!
    // Try Guest 3 from the SAME IP: It MUST be blocked by IP_DEMO_LIMIT_EXCEEDED!
    console.log("\n[Test 6] Testing IP quota exhaustion on new Guest 3 from same IP...");
    const guest3 = crypto.randomBytes(16).toString("hex");
    let passedGuest3 = false;
    const reqIpExhausted = {
      guestId: guest3,
      headers: { "x-forwarded-for": testIp },
      targetUrl: "https://example.com",
    };
    const resIpExhausted = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.payload = payload; return this; },
    };

    await reserveGuestDemo("ttfb")(reqIpExhausted, resIpExhausted, () => { passedGuest3 = true; });
    assert.equal(passedGuest3, false, "Guest 3 must be blocked because IP quota is exhausted");
    assert.equal(resIpExhausted.statusCode, 429);
    assert.equal(resIpExhausted.payload?.code, "IP_DEMO_LIMIT_EXCEEDED");
    console.log("✓ Bypass Attempt Blocked! Guest 3 got 429 IP_DEMO_LIMIT_EXCEEDED even with new Guest ID!");

    // -------------------------------------------------------------
    // Test 7: Rollback / Release test
    // -------------------------------------------------------------
    console.log("\n[Test 7] Testing releaseGuestDemoReservation (rollback)...");
    // Release one reservation from guest2
    const rollbackReq = {
      guestDemoUsage: {
        guestId: guest2,
        clientIp: testIp,
        day,
      },
    };
    await releaseGuestDemoReservation(rollbackReq);

    // Now IP has 1 slot freed up! Guest 3 should now succeed once!
    let passedAfterRollback = false;
    const resAfterRollback = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.payload = payload; return this; },
    };
    await reserveGuestDemo("ttfb")(reqIpExhausted, resAfterRollback, () => { passedAfterRollback = true; });
    assert.equal(passedAfterRollback, true, "Request must succeed after quota rollback");
    console.log("✓ Rollback verified: Releasing quota successfully restored 1 attempt for the IP.");

  } finally {
    // Cleanup test records
    await prisma.guestIpUsage.deleteMany({ where: { ipAddress: testIp } });
    console.log("\n[Cleanup] Test records cleaned up successfully.");
  }

  console.log("\n" + "=".repeat(60));
  console.log("ALL GUEST SECURITY & IP TRACKING TESTS PASSED (100%)");
  console.log("=".repeat(60));
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Test failed:", err);
    process.exit(1);
  });
