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

// Minimal 1x1 valid JPEG (134 bytes) representing download.jpg
const TEST_JPEG_BUFFER = Buffer.from(
  'ffd8ffe000104a46494600010101004800480000ffdb004300080606070605080707070909080a0c140d0c0b0b0c1912130f141d1a1f1e1d1a1c1c20242e2720222c231c1c2837292c30313434341f27393d38323c2e333432ffc0000b080001000101011100ffda0008010100003f00bf00ffd9',
  'hex'
);

async function run() {
  console.log('======================================================================');
  console.log('[Verification] Testing Hostinger Review 1 Logo Update & Public Flow');
  console.log('======================================================================');

  let server = null;
  try {
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    console.log(`[Setup] Server running on ${baseUrl}`);

    // Verify Review 1 exists
    const reviewBefore = await prisma.hostingReview.findUnique({ where: { id: 1 } });
    assert.ok(reviewBefore, 'Review 1 exists in DB');
    console.log('Current Review 1 slug:', reviewBefore.slug);
    console.log('Current Review 1 image prefix:', String(reviewBefore.image).substring(0, 40));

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

    console.log('Using admin session token:', adminSession.id);

    // 1. Prepare FormData multipart body for updating Review 1 with new logo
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

    addField('title', reviewBefore.title || 'HOSTINGER REVIEW : CRAZY');
    addField('reviewText', reviewBefore.reviewText || 'CRAZY CRAZY CRAZY CRAZY CRAZY CRAZY CRAZY CRAZY CRAZY CRAZY CRAZY CRAZY CRAZY CRAZY CRAZY CRAZY');
    addField('rating', String(reviewBefore.rating || 4.8));
    addField('pros', JSON.stringify(reviewBefore.pros || ['99% UPTIME ,COOL ,FAST', 'FAST XLR8']));
    addField('cons', JSON.stringify(reviewBefore.cons || ['WASTE , SLOW ,LOW', 'MOOOO SOLOW']));

    const extra = reviewBefore.extra ? { ...reviewBefore.extra } : {};
    addField('extra', JSON.stringify(extra));

    // Attach download.jpg as the new logo
    addFile('image', 'download.jpg', 'image/jpeg', TEST_JPEG_BUFFER);
    bodyBuffers.push(Buffer.from(`--${boundary}--\r\n`));

    const multipartPayload = Buffer.concat(bodyBuffers);

    console.log('\n[Step 1] Sending PUT /review/admin/1 with download.jpg...');
    const updateRes = await fetch(`${baseUrl}/review/admin/1`, {
      method: 'PUT',
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        Authorization: `Bearer ${adminSession.id}`,
      },
      body: multipartPayload,
    });

    const updateJson = await updateRes.json();
    console.log('Update response status:', updateRes.status);
    console.log('Update response body:', JSON.stringify(updateJson, null, 2));

    assert.equal(updateRes.status, 200, 'Expected 200 OK from PUT /review/admin/1');
    assert.ok(updateJson.success, 'Update succeeded');
    assert.match(updateJson.data.image, /^\/uploads\/images\/hosting-reviews\/.*\.jpg$/, 'New image path stored in data.image');
    assert.equal(updateJson.data.extra.logoUrl, updateJson.data.image, 'extra.logoUrl is synchronized with data.image');

    const newImagePath = updateJson.data.image;
    const filename = path.basename(newImagePath);
    const diskPath = path.join(HOSTING_REVIEWS_DIR, filename);

    // 2. Verify file exists on backend disk
    console.log('\n[Step 2] Verifying image file exists on disk...');
    assert.ok(fs.existsSync(diskPath), `Uploaded image file exists at: ${diskPath}`);
    console.log('✓ Disk file verified:', diskPath);

    // 3. Verify PostgreSQL database row
    console.log('\n[Step 3] Verifying PostgreSQL database row for Review 1...');
    const reviewAfter = await prisma.hostingReview.findUnique({ where: { id: 1 } });
    assert.equal(reviewAfter.image, newImagePath, 'Review 1 DB image matches uploaded path');
    assert.equal(reviewAfter.extra?.logoUrl, newImagePath, 'Review 1 DB extra.logoUrl matches uploaded path');
    console.log('✓ Database verified: Review 1 image is now:', reviewAfter.image);

    // 4. Verify static route serves the uploaded image
    console.log('\n[Step 4] Verifying static image serving at', `${baseUrl}${newImagePath}...`);
    const staticRes = await fetch(`${baseUrl}${newImagePath}`);
    assert.equal(staticRes.status, 200, `Expected 200 OK, got ${staticRes.status}`);
    assert.match(staticRes.headers.get('content-type'), /image\/jpeg/, 'Content-Type is image/jpeg');
    const imageBytes = Buffer.from(await staticRes.arrayBuffer());
    assert.equal(imageBytes.length, TEST_JPEG_BUFFER.length, 'Static image byte length matches uploaded');
    console.log('✓ Static route serves image successfully with correct headers');

    // 5. Verify public detail API returns the updated image
    console.log('\n[Step 5] Verifying public detail endpoint GET /review/hostinger-review...');
    const publicRes = await fetch(`${baseUrl}/review/hostinger-review`);
    const publicJson = await publicRes.json();
    assert.equal(publicRes.status, 200, `Expected 200 OK, got ${publicRes.status}`);
    assert.equal(publicJson.data.image, newImagePath, 'Public detail page returns new image path');
    assert.equal(publicJson.data.extra.logoUrl, newImagePath, 'Public detail page extra.logoUrl returns new image path');
    console.log('✓ Public review endpoint returns updated image path:', publicJson.data.image);

    // 6. Verify public list API returns the updated image
    console.log('\n[Step 6] Verifying public listing endpoint GET /review...');
    const listRes = await fetch(`${baseUrl}/review`);
    const listJson = await listRes.json();
    assert.equal(listRes.status, 200, `Expected 200 OK, got ${listRes.status}`);
    const hostingerCard = listJson.data.find((r) => r.slug === 'hostinger-review');
    assert.ok(hostingerCard, 'Hostinger review found in public listing');
    assert.equal(hostingerCard.image, newImagePath, 'Public listing returns new image path');
    console.log('✓ Public listing returns updated image path:', hostingerCard.image);

    console.log('\n======================================================================');
    console.log('🎉 HOSTINGER REVIEW 1 LOGO UPDATE VERIFIED END-TO-END!');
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
