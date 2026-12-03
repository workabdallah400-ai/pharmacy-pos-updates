const fs = require('fs');
const path = require('path');
const https = require('https');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = pkg.version;
const owner = 'workabdallah400-ai';
const repo = 'pharmacy-pos-updates';
const tag = `v${version}`;

const files = [
  path.join(root, 'server', 'updates', 'latest.yml'),
  path.join(root, 'server', 'updates', 'latest.json'),
  path.join(root, 'server', 'updates', `PharmacyPOS-Setup-v${version}.exe.blockmap`),
  path.join(root, 'server', 'updates', `PharmacyPOS-Setup-v${version}.exe`)
];

const isMandatory = pkg.mandatoryUpdate === true || process.env.MANDATORY_UPDATE === '1';

const releaseBody = [
  `## إصدار PharmacyPOS ${tag}`,
  ...(isMandatory ? ['', '<!-- MANDATORY_UPDATE -->', '**تنبيه:** هذا تحديث إجباري.'] : []),
  '',
  '### أبرز التحسينات والإصلاحات:',
  '- **حفظ فوري ضد انقطاع الكهرباء (`fsync`):** حفظ وتفريغ فوري على القرص لكل عملية بيع أو مرتجع أو شراء أو وردية قبل إظهار رسالة النجاح.',
  '- **الوردية الليلية العابرة لمنتصف الليل:** الوردية المفتوحة يوم 29 والمستمرة بعد 12 بالليل تُنسب بالكامل ليوم فتحها (29) بدون تقسيم أو إغلاق تلقائي.',
  '- **الوضع الأوفلاين 100% افتراضياً:** إلغاء أي طلبات إنترنت أو فحص تحديثات تلقائي بدون تفعيل صريح من الإعدادات.',
  '- **قارئ باركود شامل:** يعمل على الكيبورد العربي والإنجليزي بدون تبديل لغة، مع التقاط تلقائي في شاشة الكاشير ودعم باركود 2D GS1 DataMatrix للأدوية المصرية.',
  '- **أداء خفيف لأجهزة 4GB RAM / HDD:** إلغاء تحميل 100 ألف صنف في الرام والاعتماد على استعلامات SQLite السريعة.',
  '- **إصلاح الوضع الفاتح (Light Mode) وتخفيف الواجهة:** إلغاء فلتر الألوان المقلوبة وبناء ألوان طبية واضحة وخفيفة للوضعين الفاتح والداكن.',
  '- **إعادة تعيين كلمة مرور المدير أوفلاين (`Ed25519`):** من خلال كود دعم فني صالح لمرة واحدة ولمدة محددة من أداة التراخيص.',
  '- **إلغاء فتح الدرج الإلكتروني** وتحديثات أمان شاملة لـ FEFO والمرتجعات والصلاحيات والنسخ الاحتياطي وتقارير الموبايل.'
].join('\n');

function getCredential() {
  const envToken = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (envToken) {
    return { username: 'x-access-token', password: envToken.trim() };
  }
  const r = spawnSync('git', ['credential', 'fill'], {
    input: 'protocol=https\nhost=github.com\npath=workabdallah400-ai/pharmacy-pos-updates.git\n\n',
    encoding: 'utf8',
    windowsHide: false,
    timeout: 60000
  });
  const out = String(r.stdout || '');
  const username = (out.match(/^username=(.*)$/m) || [])[1];
  const password = (out.match(/^password=(.*)$/m) || [])[1];
  if (username && password) return { username, password };
  throw new Error(
    `GitHub credential helper did not return credentials (status=${r.status}, err=${r.error?.message || r.stderr || 'none'}).`
  );
}

const cred = getCredential();
const auth = Buffer.from(`${cred.username}:${cred.password}`).toString('base64');

function requestJson(method, reqPath, body, hostname = 'api.github.com') {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : Buffer.from(JSON.stringify(body));
    const headers = {
      'User-Agent': 'PharmacyPOS-release-uploader',
      'Accept': 'application/vnd.github+json',
      'Authorization': `Basic ${auth}`,
      'X-GitHub-Api-Version': '2022-11-28'
    };
    if (payload) {
      headers['Content-Length'] = payload.length;
      headers['Content-Type'] = 'application/json';
    }
    const req = https.request({ hostname, method, path: reqPath, headers, timeout: 60000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        if (res.statusCode >= 200 && res.statusCode < 300) resolve(json || text);
        else reject(new Error(`GitHub API ${res.statusCode}: ${(json && (json.message || JSON.stringify(json))) || text.slice(0, 500)}`));
      });
    });
    req.on('timeout', () => req.destroy(new Error('Request timeout')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function uploadAssetStream(uploadBaseUrl, filePath, name) {
  return new Promise((resolve, reject) => {
    const stat = fs.statSync(filePath);
    const total = stat.size;
    const uploadUrl = new URL(uploadBaseUrl.replace('{?name,label}', ''));
    const reqPath = `${uploadUrl.pathname}?name=${encodeURIComponent(name)}`;
    const headers = {
      'User-Agent': 'PharmacyPOS-release-uploader',
      'Accept': 'application/vnd.github+json',
      'Authorization': `Basic ${auth}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/octet-stream',
      'Content-Length': total
    };
    const req = https.request({
      hostname: uploadUrl.hostname,
      method: 'POST',
      path: reqPath,
      headers,
      timeout: 1800000
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        if (res.statusCode >= 200 && res.statusCode < 300) resolve(json || text);
        else reject(new Error(`Upload ${name} HTTP ${res.statusCode}: ${(json && (json.message || JSON.stringify(json))) || text.slice(0, 500)}`));
      });
    });
    req.on('timeout', () => req.destroy(new Error(`Upload timeout for ${name}`)));
    req.on('error', reject);

    let sent = 0;
    let lastPct = -10;
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => {
      sent += chunk.length;
      const pct = Math.floor((sent / total) * 100);
      if (total > 1024 * 1024 && pct >= lastPct + 10) {
        lastPct = pct;
        console.log(`   ${name}: ${pct}% (${(sent / 1024 / 1024).toFixed(1)} / ${(total / 1024 / 1024).toFixed(1)} MB)`);
      }
    });
    stream.on('error', (err) => req.destroy(err));
    stream.pipe(req);
  });
}

(async () => {
  const base = `/repos/${owner}/${repo}`;
  let release;
  try {
    release = await requestJson('GET', `${base}/releases/tags/${encodeURIComponent(tag)}`);
    console.log(`Found existing release: ${tag} (id=${release.id})`);
  } catch (e) {
    if (!String(e.message).includes('GitHub API 404')) throw e;
    release = await requestJson('POST', `${base}/releases`, {
      tag_name: tag,
      target_commitish: 'main',
      name: `PharmacyPOS ${tag}`,
      body: releaseBody,
      draft: false,
      prerelease: false,
      make_latest: 'true'
    });
    console.log(`Created GitHub Release: ${tag} (id=${release.id})`);
  }

  const existing = await requestJson('GET', `${base}/releases/${release.id}/assets?per_page=100`);
  for (const file of files) {
    if (!fs.existsSync(file)) throw new Error(`Missing asset: ${file}`);
    const name = path.basename(file);
    const old = (existing || []).find((a) => a.name === name);
    if (old && old.state === 'uploaded') {
      console.log(`Asset already present: ${name}`);
      continue;
    }
    if (old && old.id) {
      await requestJson('DELETE', `${base}/releases/assets/${old.id}`).catch(() => {});
    }
    const sizeMb = (fs.statSync(file).size / 1024 / 1024).toFixed(2);
    console.log(`Uploading ${name} (${sizeMb} MB)...`);
    await uploadAssetStream(release.upload_url, file, name);
    console.log(`Uploaded: ${name}`);
  }

  const final = await requestJson('GET', `${base}/releases/tags/${encodeURIComponent(tag)}`);
  console.log('\n✅ RELEASE LIVE:', final.html_url);
  console.log('Assets:', (final.assets || []).map((a) => `${a.name} (${a.size} bytes)`));
})().catch((err) => {
  console.error('❌ Release publish failed:', err.message);
  process.exit(1);
});
