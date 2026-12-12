import 'dotenv/config';
process.env.NODE_ENV = 'test';
process.env.START_WORKERS_IN_SERVER = 'false';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { app } from '../server.js';
import { prisma } from '../config/db.prismaSQL.js';
import { HOSTING_REVIEWS_DIR, REVIEWERS_DIR } from '../Middleware/upload.Mw.js';

// Minimal 1x1 valid PNG (67 bytes)
const VALID_PNG_BUFFER = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);

// Minimal valid JPEG (134 bytes)
const VALID_JPEG_BUFFER = Buffer.from(
  'ffd8ffe000104a46494600010101004800480000ffdb004300080606070605080707070909080a0c140d0c0b0b0c1912130f141d1a1f1e1d1a1c1c20242e2720222c231c1c2837292c30313434341f27393d38323c2e333432ffc0000b080001000101011100ffda0008010100003f00bf00ffd9',
  'hex'
);

async function run() {
  console.log('======================================================================');
  console.log('[Test Suite] Reviewer ("Reviewed By") Avatar & Attribution Verification');
  console.log('======================================================================');

  let server = null;
  try {
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    console.log(`[Setup] Server running on ${baseUrl}`);

    // Get an active admin session
    let adminSession = await prisma.session.findFirst({
      where: {
        user: { role: { in: ['Admin', 'SuperAdmin'] } },
        expiresAt: { gt: new Date() },
      },
    });

    if (!adminSession) {
      const adminUser = await prisma.user.findFirst({
        where: { role: { in: ['Admin', 'SuperAdmin'] } },
      });
      adminSession = await prisma.session.create({
        data: { userId: adminUser.id },
      });
    }

    console.log('[Setup] Admin session token:', adminSession.id);

    // ------------------------------------------------------------------
    // TEST 1: Update Review 1 with Reviewer Name, Title, Bio & Reviewer Avatar
    // ------------------------------------------------------------------
    console.log('\n--- TEST 1: Update Hostinger Review 1 with Custom Reviewer Attribution & Avatar ---');

    const review1Before = await prisma.hostingReview.findUnique({ where: { id: 1 } });
    assert.ok(review1Before, 'Review 1 exists');

    const boundary = '----WebKitFormBoundary' + Math.random().toString(36).substring(2);
    const bodyBuffers = [];

    function addField(name, value) {
      bodyBuffers.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
    }
    function addFile(name, filename, mime, buffer) {
      bodyBuffers.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`));
      bodyBuffers.push(buffer);
      bodyBuffers.push(Buffer.from('\r\n'));
    }

    const currentExtra = review1Before.extra ? { ...review1Before.extra } : {};
    currentExtra.expert = {
      name: 'Prakash Kotiya',
      title: 'Principal Performance Engineer',
      bio: 'Personally benchmarks TTFB and performs deep synthetic packet analysis round the clock.',
      avatarUrl: '', // Will be filled by uploaded reviewerImage
    };

    addField('title', review1Before.title || 'HOSTINGER REVIEW : CRAZY');
    addField('reviewText', review1Before.reviewText || 'CRAZY CRAZY CRAZY CRAZY CRAZY CRAZY CRAZY CRAZY CRAZY CRAZY CRAZY CRAZY CRAZY CRAZY CRAZY CRAZY');
    addField('rating', String(review1Before.rating || 4.8));
    addField('extra', JSON.stringify(currentExtra));

    // Upload reviewer avatar
    addFile('reviewerImage', 'prakash-avatar.jpg', 'image/jpeg', VALID_JPEG_BUFFER);
    bodyBuffers.push(Buffer.from(`--${boundary}--\r\n`));

    const multipartPayload = Buffer.concat(bodyBuffers);

    const updateRes = await fetch(`${baseUrl}/review/admin/1`, {
      method: 'PUT',
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        Authorization: `Bearer ${adminSession.id}`,
      },
      body: multipartPayload,
    });

    const updateJson = await updateRes.json();
    assert.equal(updateRes.status, 200, `Expected 200 OK, got ${updateRes.status}: ${JSON.stringify(updateJson)}`);
    assert.ok(updateJson.success, 'Update succeeded');
    assert.equal(updateJson.data.extra?.expert?.name, 'Prakash Kotiya', 'Reviewer name saved correctly');
    assert.equal(updateJson.data.extra?.expert?.title, 'Principal Performance Engineer', 'Reviewer title saved correctly');
    assert.match(
      updateJson.data.extra?.expert?.avatarUrl,
      /^\/uploads\/images\/reviewers\/.*\.jpg$/,
      'Reviewer avatar path is stored under /uploads/images/reviewers/'
    );

    const reviewerAvatarPath1 = updateJson.data.extra.expert.avatarUrl;
    const reviewerFilename1 = path.basename(reviewerAvatarPath1);
    const reviewerDiskPath1 = path.join(REVIEWERS_DIR, reviewerFilename1);

    assert.ok(fs.existsSync(reviewerDiskPath1), `Reviewer avatar exists on disk: ${reviewerDiskPath1}`);
    console.log('✓ TEST 1 passed: Reviewer details and avatar uploaded to', reviewerAvatarPath1);

    // ------------------------------------------------------------------
    // TEST 2: Static Image Serving for Reviewer Avatar
    // ------------------------------------------------------------------
    console.log('\n--- TEST 2: Static Serving for Reviewer Avatar ---');
    const staticRes = await fetch(`${baseUrl}${reviewerAvatarPath1}`);
    assert.equal(staticRes.status, 200, `Expected 200 OK, got ${staticRes.status}`);
    assert.match(staticRes.headers.get('content-type'), /image\/jpeg/, 'Content-Type is image/jpeg');
    assert.equal(staticRes.headers.get('cross-origin-resource-policy'), 'cross-origin', 'CORP header set');
    const staticBytes = Buffer.from(await staticRes.arrayBuffer());
    assert.equal(staticBytes.length, VALID_JPEG_BUFFER.length, 'Bytes match uploaded buffer');
    console.log('✓ TEST 2 passed: Backend serves reviewer avatar statically with 200 OK');

    // ------------------------------------------------------------------
    // TEST 3: Public Review Detail Page Reflects Reviewer Attribution
    // ------------------------------------------------------------------
    console.log('\n--- TEST 3: Public Review Detail Page Reflects Custom Reviewer ---');
    const publicRes = await fetch(`${baseUrl}/review/hostinger-review`);
    const publicJson = await publicRes.json();
    assert.equal(publicRes.status, 200, 'Expected 200 OK');
    assert.equal(publicJson.data.extra?.expert?.name, 'Prakash Kotiya');
    assert.equal(publicJson.data.extra?.expert?.title, 'Principal Performance Engineer');
    assert.equal(publicJson.data.extra?.expert?.avatarUrl, reviewerAvatarPath1);
    console.log('✓ TEST 3 passed: Public review returns reviewer name:', publicJson.data.extra.expert.name);
    console.log('                 and reviewer avatar URL:', publicJson.data.extra.expert.avatarUrl);

    // ------------------------------------------------------------------
    // TEST 4: Replace Reviewer Avatar & Clean Up Old Avatar File
    // ------------------------------------------------------------------
    console.log('\n--- TEST 4: Replace Reviewer Avatar and Clean Up Previous File ---');
    const boundary2 = '----WebKitFormBoundary' + Math.random().toString(36).substring(2);
    const bodyBuffers2 = [];

    bodyBuffers2.push(Buffer.from(`--${boundary2}\r\nContent-Disposition: form-data; name="title"\r\n\r\nHOSTINGER REVIEW : CRAZY UPDATED\r\n`));
    bodyBuffers2.push(Buffer.from(`--${boundary2}\r\nContent-Disposition: form-data; name="reviewerImage"; filename="new-avatar.png"\r\nContent-Type: image/png\r\n\r\n`));
    bodyBuffers2.push(VALID_PNG_BUFFER);
    bodyBuffers2.push(Buffer.from(`\r\n--${boundary2}--\r\n`));

    const updateRes2 = await fetch(`${baseUrl}/review/admin/1`, {
      method: 'PUT',
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary2}`,
        Authorization: `Bearer ${adminSession.id}`,
      },
      body: Buffer.concat(bodyBuffers2),
    });

    const updateJson2 = await updateRes2.json();
    assert.equal(updateRes2.status, 200, 'Expected 200 OK');
    assert.match(
      updateJson2.data.extra?.expert?.avatarUrl,
      /^\/uploads\/images\/reviewers\/.*\.png$/,
      'New reviewer avatar path is stored'
    );

    const reviewerAvatarPath2 = updateJson2.data.extra.expert.avatarUrl;
    const reviewerDiskPath2 = path.join(REVIEWERS_DIR, path.basename(reviewerAvatarPath2));

    assert.ok(fs.existsSync(reviewerDiskPath2), 'New reviewer avatar exists on disk');
    assert.ok(!fs.existsSync(reviewerDiskPath1), 'Previous reviewer avatar was safely deleted from disk');
    console.log('✓ TEST 4 passed: Old avatar unlinked, new avatar active at', reviewerAvatarPath2);

    // ------------------------------------------------------------------
    // TEST 5: Simultaneous Upload of Logo and Reviewer Avatar
    // ------------------------------------------------------------------
    console.log('\n--- TEST 5: Simultaneous Upload of Provider Logo & Reviewer Avatar ---');
    const boundary3 = '----WebKitFormBoundary' + Math.random().toString(36).substring(2);
    const bodyBuffers3 = [];

    bodyBuffers3.push(Buffer.from(`--${boundary3}\r\nContent-Disposition: form-data; name="title"\r\n\r\nHOSTINGER REVIEW : DUAL UPLOAD\r\n`));
    bodyBuffers3.push(Buffer.from(`--${boundary3}\r\nContent-Disposition: form-data; name="image"; filename="provider-logo.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`));
    bodyBuffers3.push(VALID_JPEG_BUFFER);
    bodyBuffers3.push(Buffer.from('\r\n'));
    bodyBuffers3.push(Buffer.from(`--${boundary3}\r\nContent-Disposition: form-data; name="reviewerImage"; filename="reviewer-final.png"\r\nContent-Type: image/png\r\n\r\n`));
    bodyBuffers3.push(VALID_PNG_BUFFER);
    bodyBuffers3.push(Buffer.from(`\r\n--${boundary3}--\r\n`));

    const updateRes3 = await fetch(`${baseUrl}/review/admin/1`, {
      method: 'PUT',
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary3}`,
        Authorization: `Bearer ${adminSession.id}`,
      },
      body: Buffer.concat(bodyBuffers3),
    });

    const updateJson3 = await updateRes3.json();
    assert.equal(updateRes3.status, 200, 'Expected 200 OK');
    assert.match(updateJson3.data.image, /^\/uploads\/images\/hosting-reviews\/.*\.jpg$/, 'Provider logo saved in hosting-reviews');
    assert.match(updateJson3.data.extra?.expert?.avatarUrl, /^\/uploads\/images\/reviewers\/.*\.png$/, 'Reviewer avatar saved in reviewers');

    const logoDiskPath = path.join(HOSTING_REVIEWS_DIR, path.basename(updateJson3.data.image));
    const revDiskPath = path.join(REVIEWERS_DIR, path.basename(updateJson3.data.extra.expert.avatarUrl));

    assert.ok(fs.existsSync(logoDiskPath), 'Provider logo disk file exists');
    assert.ok(fs.existsSync(revDiskPath), 'Reviewer avatar disk file exists');
    console.log('✓ TEST 5 passed: Both logo and reviewer avatar uploaded simultaneously in one request');

    console.log('\n======================================================================');
    console.log('🎉 ALL REVIEWER ATTRIBUTION & AVATAR TESTS PASSED SUCCESSFULLY!');
    console.log('======================================================================');
  } finally {
    if (server) {
      server.close();
    }
    await prisma.$disconnect();
    process.exit(0);
  }
}

run().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
