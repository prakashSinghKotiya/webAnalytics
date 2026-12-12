import 'dotenv/config';
process.env.NODE_ENV = 'test';
process.env.START_WORKERS_IN_SERVER = 'false';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { app } from '../server.js';
import { prisma } from '../config/db.prismaSQL.js';
import { HOSTING_REVIEWS_DIR } from '../Middleware/upload.Mw.js';

// Minimal 1x1 valid PNG (67 bytes)
const VALID_PNG_BUFFER = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);

// Minimal valid JPEG header + data (134 bytes)
const VALID_JPEG_BUFFER = Buffer.from(
  'ffd8ffe000104a46494600010101004800480000ffdb004300080606070605080707070909080a0c140d0c0b0b0c1912130f141d1a1f1e1d1a1c1c20242e2720222c231c1c2837292c30313434341f27393d38323c2e333432ffc0000b080001000101011100ffda0008010100003f00bf00ffd9',
  'hex'
);

// Fake PNG (invalid magic bytes)
const FAKE_PNG_BUFFER = Buffer.from('NOT_A_REAL_PNG_HEADER_PAYLOAD');

async function run() {
  console.log('======================================================================');
  console.log('[Test Suite] Hosting Review Image Upload & Storage Verification');
  console.log('======================================================================');

  let server = null;
  let baseUrl = '';

  let adminUser = null;
  let adminSession = null;
  let normalUser = null;
  let normalSession = null;
  let testMonitor = null;

  try {
    // Start test server
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    baseUrl = `http://127.0.0.1:${port}`;
    console.log(`[Setup] Test server running on ${baseUrl}`);

    // Create test admin user and session
    adminUser = await prisma.user.create({
      data: {
        name: 'Upload Test Admin',
        email: `upload-admin-${Date.now()}@test.local`,
        role: 'Admin',
      },
    });
    adminSession = await prisma.session.create({
      data: { userId: adminUser.id },
    });

    // Create normal user and session
    normalUser = await prisma.user.create({
      data: {
        name: 'Upload Test User',
        email: `upload-user-${Date.now()}@test.local`,
        role: 'User',
      },
    });
    normalSession = await prisma.session.create({
      data: { userId: normalUser.id },
    });

    // Create a dummy monitor with 150 checks to satisfy MIN_CHECKS (100)
    const providerName = 'Upload Test Host';
    const providerKey = 'upload-test-host'; // normalizeProvider('Upload Test Host') => 'upload-test-host'
    testMonitor = await prisma.uptimeMonitor.create({
      data: {
        userId: adminUser.id,
        url: `https://${providerKey}-${Date.now()}.com`,
        interval: 'm5',
        status: 'active',
        hostinginfo: {
          hostedBy: providerName,
        },
      },
    });

    // Seed results so computeProviderStats finds >= 100 checks
    const resultsData = Array.from({ length: 105 }, (_, i) => ({
      monitorId: testMonitor.id,
      userId: adminUser.id,
      result: {
        status: 'UP',
        responseTime: 180 + (i % 20),
        checks: 1,
      },
      checkedAt: new Date(Date.now() - i * 60000),
    }));
    await prisma.uptimeResult.createMany({ data: resultsData });

    console.log('[Setup] Created test users and monitor with 105 checks for providerKey:', providerKey);

    // ------------------------------------------------------------------
    // TEST 1: Create Review with Uploaded Image (multipart/form-data)
    // ------------------------------------------------------------------
    console.log('\n--- TEST 1: Create Review with Uploaded Image ---');

    const boundary = '----WebKitFormBoundary' + Math.random().toString(36).substring(2);
    let bodyBuffers = [];

    function addField(name, value) {
      bodyBuffers.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
    }
    function addFile(name, filename, mime, buffer) {
      bodyBuffers.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`));
      bodyBuffers.push(buffer);
      bodyBuffers.push(Buffer.from('\r\n'));
    }

    addField('providerKey', providerKey);
    addField('providerName', 'Upload Test Host');
    addField('title', 'Great Hosting Provider for Upload Test');
    addField('reviewText', 'This review has at least 50 characters to satisfy the Zod minimum length validation requirement easily.');
    addField('rating', '4.7');
    addField('pros', JSON.stringify(['Fast NVMe', 'Low latency']));
    addField('cons', JSON.stringify(['Pricey renewal']));
    addField('extra', JSON.stringify({ bestFor: 'Developers', startingPrice: '$3.99' }));
    addFile('image', 'logo.png', 'image/png', VALID_PNG_BUFFER);
    bodyBuffers.push(Buffer.from(`--${boundary}--\r\n`));

    const multipartPayload = Buffer.concat(bodyBuffers);

    const createRes = await fetch(`${baseUrl}/review/admin/create`, {
      method: 'POST',
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        Authorization: `Bearer ${adminSession.id}`,
      },
      body: multipartPayload,
    });

    const createJson = await createRes.json();
    assert.equal(createRes.status, 201, `Expected 201 Created, got ${createRes.status}: ${JSON.stringify(createJson)}`);
    assert.ok(createJson.success, 'Review creation reported success');
    assert.ok(createJson.data.id, 'Created review has an ID');
    assert.ok(createJson.data.image, 'Created review has an image path');
    assert.match(createJson.data.image, /^\/uploads\/images\/hosting-reviews\/.*\.png$/, 'Image path has correct format');

    const reviewId = createJson.data.id;
    const initialImagePath = createJson.data.image;
    const initialFilename = path.basename(initialImagePath);
    const initialDiskPath = path.join(HOSTING_REVIEWS_DIR, initialFilename);

    assert.ok(fs.existsSync(initialDiskPath), `Uploaded image file exists on disk: ${initialDiskPath}`);
    console.log('✓ TEST 1 passed: Created review with uploaded image stored at', initialImagePath);

    // ------------------------------------------------------------------
    // TEST 2: Static Image Serving
    // ------------------------------------------------------------------
    console.log('\n--- TEST 2: Static Image Serving ---');
    const staticRes = await fetch(`${baseUrl}${initialImagePath}`);
    assert.equal(staticRes.status, 200, `Expected 200 OK from static image, got ${staticRes.status}`);
    assert.match(staticRes.headers.get('content-type'), /image\/png/, 'Content-Type header is image/png');
    assert.ok(staticRes.headers.get('cache-control')?.includes('max-age'), 'Cache-Control header set');
    assert.equal(staticRes.headers.get('cross-origin-resource-policy'), 'cross-origin', 'CORP header set for cross-origin access');
    const imageBytes = Buffer.from(await staticRes.arrayBuffer());
    assert.equal(imageBytes.length, VALID_PNG_BUFFER.length, 'Static image byte length matches original');
    console.log('✓ TEST 2 passed: Backend serves image with correct headers and content');

    // ------------------------------------------------------------------
    // TEST 3: Update Review Details Without Changing Image
    // ------------------------------------------------------------------
    console.log('\n--- TEST 3: Update Review Details Without Changing Image ---');
    const updateRes1 = await fetch(`${baseUrl}/review/admin/${reviewId}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminSession.id}`,
      },
      body: JSON.stringify({
        title: 'Updated Title for Review Test 3',
        rating: 4.9,
      }),
    });
    const updateJson1 = await updateRes1.json();
    assert.equal(updateRes1.status, 200, `Expected 200 OK, got ${updateRes1.status}`);
    assert.equal(updateJson1.data.title, 'Updated Title for Review Test 3');
    assert.equal(updateJson1.data.image, initialImagePath, 'Image path was preserved');
    assert.ok(fs.existsSync(initialDiskPath), 'Original image file is still preserved on disk');
    console.log('✓ TEST 3 passed: Review updated without changing image, file preserved');

    // ------------------------------------------------------------------
    // TEST 4: Update Review With New Image (Replacement)
    // ------------------------------------------------------------------
    console.log('\n--- TEST 4: Update Review With New Image (Replacement) ---');
    const boundary2 = '----WebKitFormBoundary' + Math.random().toString(36).substring(2);
    let bodyBuffers2 = [];
    bodyBuffers2.push(Buffer.from(`--${boundary2}\r\nContent-Disposition: form-data; name="title"\r\n\r\nTitle Replaced Image Test\r\n`));
    bodyBuffers2.push(Buffer.from(`--${boundary2}\r\nContent-Disposition: form-data; name="image"; filename="newlogo.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`));
    bodyBuffers2.push(VALID_JPEG_BUFFER);
    bodyBuffers2.push(Buffer.from(`\r\n--${boundary2}--\r\n`));

    const updateRes2 = await fetch(`${baseUrl}/review/admin/${reviewId}`, {
      method: 'PUT',
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary2}`,
        Authorization: `Bearer ${adminSession.id}`,
      },
      body: Buffer.concat(bodyBuffers2),
    });
    const updateJson2 = await updateRes2.json();
    assert.equal(updateRes2.status, 200, `Expected 200 OK, got ${updateRes2.status}`);
    assert.ok(updateJson2.data.image, 'Updated review has an image path');
    assert.notEqual(updateJson2.data.image, initialImagePath, 'Image path changed to new upload');
    assert.match(updateJson2.data.image, /\.jpg$/, 'New image has .jpg extension');

    const newImagePath = updateJson2.data.image;
    const newFilename = path.basename(newImagePath);
    const newDiskPath = path.join(HOSTING_REVIEWS_DIR, newFilename);

    assert.ok(fs.existsSync(newDiskPath), 'New image exists on disk');
    assert.ok(!fs.existsSync(initialDiskPath), 'Old image was safely deleted from disk');
    console.log('✓ TEST 4 passed: Old image deleted, new image stored and active');

    // ------------------------------------------------------------------
    // TEST 5: Reject Invalid Magic Bytes / Fake Image
    // ------------------------------------------------------------------
    console.log('\n--- TEST 5: Reject Invalid File Content (Magic Bytes Check) ---');
    const boundary3 = '----WebKitFormBoundary' + Math.random().toString(36).substring(2);
    let bodyBuffers3 = [];
    bodyBuffers3.push(Buffer.from(`--${boundary3}\r\nContent-Disposition: form-data; name="title"\r\n\r\nInvalid Image Test\r\n`));
    bodyBuffers3.push(Buffer.from(`--${boundary3}\r\nContent-Disposition: form-data; name="image"; filename="fake.png"\r\nContent-Type: image/png\r\n\r\n`));
    bodyBuffers3.push(FAKE_PNG_BUFFER);
    bodyBuffers3.push(Buffer.from(`\r\n--${boundary3}--\r\n`));

    const fakeRes = await fetch(`${baseUrl}/review/admin/${reviewId}`, {
      method: 'PUT',
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary3}`,
        Authorization: `Bearer ${adminSession.id}`,
      },
      body: Buffer.concat(bodyBuffers3),
    });
    const fakeJson = await fakeRes.json();
    assert.equal(fakeRes.status, 400, `Expected 400 Bad Request for fake image, got ${fakeRes.status}`);
    assert.ok(fakeJson.message.includes('signature') || fakeJson.message.includes('format'), 'Meaningful error message returned');
    assert.ok(fs.existsSync(newDiskPath), 'Current valid image is still untouched on disk');
    console.log('✓ TEST 5 passed: File with invalid magic bytes rejected and unlinked');

    // ------------------------------------------------------------------
    // TEST 6: Reject Oversized Image (> 5 MB)
    // ------------------------------------------------------------------
    console.log('\n--- TEST 6: Reject Oversized File (> 5 MB) ---');
    const largeBuffer = Buffer.alloc(5.5 * 1024 * 1024, 0x41); // 5.5 MB
    const boundary4 = '----WebKitFormBoundary' + Math.random().toString(36).substring(2);
    let bodyBuffers4 = [];
    bodyBuffers4.push(Buffer.from(`--${boundary4}\r\nContent-Disposition: form-data; name="title"\r\n\r\nOversized Test\r\n`));
    bodyBuffers4.push(Buffer.from(`--${boundary4}\r\nContent-Disposition: form-data; name="image"; filename="large.png"\r\nContent-Type: image/png\r\n\r\n`));
    bodyBuffers4.push(largeBuffer);
    bodyBuffers4.push(Buffer.from(`\r\n--${boundary4}--\r\n`));

    const largeRes = await fetch(`${baseUrl}/review/admin/${reviewId}`, {
      method: 'PUT',
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary4}`,
        Authorization: `Bearer ${adminSession.id}`,
      },
      body: Buffer.concat(bodyBuffers4),
    });
    const largeJson = await largeRes.json();
    assert.equal(largeRes.status, 400, `Expected 400 Bad Request for >5MB, got ${largeRes.status}`);
    assert.ok(largeJson.message.includes('5 MB') || largeJson.message.includes('exceeds'), 'Proper error message returned');
    console.log('✓ TEST 6 passed: Oversized file rejected');

    // ------------------------------------------------------------------
    // TEST 7: Authorization Check (Unauthenticated & Non-Admin)
    // ------------------------------------------------------------------
    console.log('\n--- TEST 7: Authorization Check ---');
    const unauthRes = await fetch(`${baseUrl}/review/admin/${reviewId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Hacked Title' }),
    });
    assert.equal(unauthRes.status, 401, 'Unauthenticated request blocked with 401');

    const nonAdminRes = await fetch(`${baseUrl}/review/admin/${reviewId}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${normalSession.id}`,
      },
      body: JSON.stringify({ title: 'Hacked Title 2' }),
    });
    assert.equal(nonAdminRes.status, 403, 'Non-admin user blocked with 403');
    console.log('✓ TEST 7 passed: Unauthorized uploads prevented');

    // ------------------------------------------------------------------
    // TEST 8: Delete Review Cleans Up Image File
    // ------------------------------------------------------------------
    console.log('\n--- TEST 8: Delete Review Cleans Up Local Image ---');
    assert.ok(fs.existsSync(newDiskPath), 'Image file exists before review delete');
    const delRes = await fetch(`${baseUrl}/review/admin/${reviewId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminSession.id}` },
    });
    assert.equal(delRes.status, 200, 'Delete review succeeded');
    assert.ok(!fs.existsSync(newDiskPath), 'Image file was cleaned up on review delete');
    console.log('✓ TEST 8 passed: Local image deleted when review is deleted');

    console.log('\n======================================================================');
    console.log('🎉 ALL BACKEND IMAGE UPLOAD TESTS PASSED SUCCESSFULLY!');
    console.log('======================================================================');
  } finally {
    // Teardown
    if (server) {
      server.close();
    }
    if (adminUser) {
      await prisma.user.deleteMany({ where: { id: { in: [adminUser.id, normalUser?.id].filter(Boolean) } } });
    }
    if (testMonitor) {
      await prisma.uptimeResult.deleteMany({ where: { monitorId: testMonitor.id } });
      await prisma.uptimeMonitor.deleteMany({ where: { id: testMonitor.id } });
    }
  }
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('Test failed with error:', err);
    process.exit(1);
  });
