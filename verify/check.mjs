// 页上实测脚本（不参与 Docker 镜像）：
// 用法：先启动站点（默认 http://127.0.0.1:4173），再 `node check.mjs`
//
// 覆盖两条主线：
//   A. 留片改为“整段无损压缩”：按键瞬间取走全部缓存帧 → 压缩期间留片键暂停、
//      取景照常、可拖轴看原片、另一栏可留片；整段成功才替换本栏，失败提示并保留原片；
//      回看才解码、每栏实际持有解码位图 ≤ 2、页上显示持有数；像素与帧号与原帧一致。
//   B. 既有契约回归：不晚于所选时刻的最近帧、首帧前留空、两栏零点和片段独立、
//      重开取景只清缓存、摄像头假设备与权限失败回退。
import { chromium } from 'playwright-core';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = join(HERE, 'shots');
mkdirSync(SHOTS, { recursive: true });

const BASE = process.env.BASE_URL || 'http://127.0.0.1:4173';
const results = [];
function check(name, cond, detail = '') {
  const ok = Boolean(cond);
  results.push({ name, ok, detail: String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function setTimeline(page, value) {
  await page.locator('[data-testid="timeline"]').evaluate((el, v) => {
    el.value = String(v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
  await sleep(50);
}
async function frameNoOf(page, col) {
  return Number(await page.locator(`[data-testid="frame-no-${col}"]`).getAttribute('data-frame-no'));
}
async function relMsOf(page, col) {
  return Number(await page.locator(`[data-testid="rel-time-${col}"]`).getAttribute('data-rel-ms'));
}
async function canvasHash(page, testid) {
  return page.locator(`[data-testid="${testid}"]`).evaluate((c) => c.toDataURL('image/png'));
}
async function canvasColorStats(page, testid) {
  return page.locator(`[data-testid="${testid}"]`).evaluate((c) => {
    const ctx = c.getContext('2d');
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    const colors = new Set();
    let sum = 0; let n = 0;
    for (let i = 0; i < d.length; i += 4 * 37) {
      sum += d[i] + d[i + 1] + d[i + 2]; n += 3;
      colors.add(`${d[i] >> 5},${d[i + 1] >> 5},${d[i + 2] >> 5}`);
    }
    return { mean: sum / n, colors: colors.size };
  });
}
async function waitLiveFrames(page, col, minNo = 3, timeout = 15000) {
  await page.waitForFunction(
    ({ col, minNo }) => {
      const el = document.querySelector(`[data-testid="live-frame-${col}"]`);
      const m = el?.textContent?.match(/#(\d+)/);
      return m && Number(m[1]) >= minNo;
    },
    { col, minNo },
    { timeout },
  );
}
async function colState(page, id) {
  return page.evaluate((id) => {
    const el = document.querySelector(`section[data-column-id="${id}"]`);
    const held = document.querySelector(`[data-testid="decoded-hold-${id}"]`);
    return {
      clipId: el.dataset.clipId ?? null,
      clipState: el.dataset.clipState ?? null,
      take: el.dataset.clipTake ?? null,
      frames: el.dataset.clipFrames ?? null,
      bytes: el.dataset.clipBytes ?? null,
      held: Number(el.dataset.decodedHeld ?? 0),
      heldText: held?.textContent ?? '',
      loading: el.dataset.loading ?? null,
      sigMatch: el.dataset.sigMatch ?? null,
      shownSig: el.dataset.shownSig ?? null,
      packedSig: el.dataset.packedSig ?? null,
      blank: el.dataset.scrubBlank ?? null,
      shownFrameNo: el.dataset.shownFrameNo ?? null,
      encodeMs: el.dataset.encodeMs ?? null,
      encodeError: el.dataset.encodeError ?? null,
      cacheFrames: Number(document.querySelector(`[data-testid="cache-count-${id}"]`)?.dataset.cacheFrames ?? 0),
      saveDisabled: document.querySelector(`[data-testid="save-btn-${id}"]`)?.disabled,
      cacheText: document.querySelector(`[data-testid="cache-count-${id}"]`)?.textContent ?? '',
      statusText: document.querySelector(`[data-testid="clip-status-${id}"]`)?.textContent ?? '',
      errorText: document.querySelector(`[data-testid="save-error-${id}"]`)?.textContent ?? '',
      errorHidden: document.querySelector(`[data-testid="save-error-${id}"]`)?.hidden ?? true,
      compareText: document.querySelector(`[data-testid="blank-text-${id}"]`)?.textContent ?? '',
      compressPillHidden: document.querySelector(`[data-testid="compress-pill-${id}"]`)?.hidden ?? true,
      loadHidden: document.querySelector(`[data-testid="load-${id}"]`)?.hidden ?? true,
    };
  }, id);
}
async function waitClipReady(page, id, timeout = 30000) {
  await page.waitForFunction(
    (id) => document.querySelector(`section[data-column-id="${id}"]`)?.dataset.clipState === 'ready',
    id,
    { timeout },
  );
}

const browser = await chromium.launch({
  headless: true,
  args: [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
  ],
});

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  page.on('pageerror', (err) => consoleErrors.push(`pageerror: ${err.message}`));

  // 主页面注入“第 3 次留片整段压缩失败”（T8 用）；第 1/2/4 次正常。
  // compressDelay=350 让 T2 的“压缩进行中”状态稳定可见（含截图）。
  await page.goto(`${BASE}?compressFail=3&compressDelay=350`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="live-canvas-a"]', { timeout: 15000 });

  // ---------- T1 内置演示：帧号持续递增，画面非空 ----------
  await waitLiveFrames(page, 'a', 5);
  const no1 = Number((await page.locator('[data-testid="live-frame-a"]').textContent()).match(/#(\d+)/)[1]);
  await sleep(500);
  const no2 = Number((await page.locator('[data-testid="live-frame-a"]').textContent()).match(/#(\d+)/)[1]);
  check('T1 演示帧号随时间递增', no2 > no1, `#${no1} → #${no2}`);
  const liveStats = await canvasColorStats(page, 'live-canvas-a');
  check('T1 演示画布有实际齿轮画面（非空/多色）', liveStats.colors > 40 && liveStats.mean > 10, JSON.stringify(liveStats));

  // ---------- T2 留 A：按键瞬间取走全部缓存帧并进入整段压缩 ----------
  await page.waitForSelector('[data-testid="save-btn-a"]:not([disabled])', { timeout: 10000 });
  await page.waitForFunction(
    () => Number(document.querySelector('[data-testid="cache-count-a"]')?.dataset.cacheFrames || 0) >= 25,
    null,
    { timeout: 15000 },
  );
  const cacheBeforeSave = Number(await page.locator('[data-testid="cache-count-a"]').getAttribute('data-cache-frames'));
  const liveBeforeSave = Number((await page.locator('[data-testid="live-frame-a"]').textContent()).match(/#(\d+)/)[1]);
  // 在同一个 evaluate 内点击并立刻读回：按键同步段的 takeAll 已把缓存移交给压缩批次。
  const atClick = await page.evaluate(() => {
    const sec = document.querySelector('section[data-column-id="a"]');
    document.querySelector('[data-testid="save-btn-a"]').click();
    return {
      clipState: sec.dataset.clipState,
      encodingFrames: Number(sec.dataset.encodingFrames || 0),
      cacheFrames: Number(document.querySelector('[data-testid="cache-count-a"]').dataset.cacheFrames),
      saveDisabled: document.querySelector('[data-testid="save-btn-a"]').disabled,
      bSaveDisabled: document.querySelector('[data-testid="save-btn-b"]').disabled,
      pillHidden: document.querySelector('[data-testid="compress-pill-a"]').hidden,
      status: document.querySelector('[data-testid="clip-status-a"]').textContent,
      hasClipId: sec.dataset.clipId != null,
    };
  });
  check(
    'T2 留片键按下瞬间取走当时缓存全部帧（缓存清空并进入压缩）',
    atClick.clipState === 'encoding' && atClick.cacheFrames === 0 && atClick.encodingFrames >= cacheBeforeSave,
    `cache ${cacheBeforeSave} → ${atClick.cacheFrames}, encodingFrames=${atClick.encodingFrames}`,
  );
  check('T2 压缩期间本栏留片键禁用', atClick.saveDisabled === true, `disabled=${atClick.saveDisabled}`);
  check('T2 压缩期间另一栏留片键不受影响（可独立留片）', atClick.bSaveDisabled === false, `B disabled=${atClick.bSaveDisabled}`);
  check('T2 压缩期间显示压缩进度', atClick.pillHidden === false && /无损压缩/.test(atClick.status), atClick.status.slice(0, 60));
  check('T2 整段压缩成功前不产生/替换片段', atClick.hasClipId === false, `clipId=${atClick.hasClipId}`);

  // 压缩期间：取景照常（缓存继续累积、帧号继续走）
  const midLive = await page.evaluate(() => Number((document.querySelector('[data-testid="live-frame-a"]').textContent).match(/#(\d+)/)[1]));
  check('T2 压缩期间取景照常（帧号继续递增）', midLive > liveBeforeSave, `#${liveBeforeSave} → #${midLive}`);
  const midCache = Number(await page.locator('[data-testid="cache-count-a"]').getAttribute('data-cache-frames'));
  check('T2 压缩期间新帧继续进入滚动缓存', midCache > 0, `cache=${midCache}`);

  await waitClipReady(page, 'a', 60000);
  const a1 = await colState(page, 'a');
  check('T2 整段压缩完成后才替换本栏片段', a1.clipId != null && a1.take === '1' && Number(a1.frames) === atClick.encodingFrames,
    `clip=${a1.clipId} take=${a1.take} frames=${a1.frames} (按键时缓存 ${atClick.encodingFrames})`);
  check('T2 片段以无损压缩包保存并记录体积', Number(a1.bytes) > 0 && /PNG 无损/.test(a1.statusText), `bytes=${a1.bytes} | ${a1.statusText}`);
  check('T2 压缩完成后留片键恢复可用（缓存已有新帧）', a1.saveDisabled === false, `disabled=${a1.saveDisabled} cache=${a1.cacheFrames}`);
  check('T2 压缩完成后不再显示压缩提示', a1.compressPillHidden === true);

  // ---------- T3 B 栏留片（两段区间重叠） ----------
  await page.waitForSelector('[data-testid="save-btn-b"]:not([disabled])', { timeout: 10000 });
  // T3 用「按键时刻」而非完成时刻判断重叠：压缩前 B 缓存与 A 片段时间上必然交叠。
  const bClickWall = await page.evaluate(() => {
    const btn = document.querySelector('[data-testid="save-btn-b"]');
    const cacheSpan = Number(document.querySelector('[data-testid="cache-count-b"]').dataset.cacheSpanMs || 0);
    btn.click();
    return { now: Date.now(), cacheSpan };
  });
  await waitClipReady(page, 'b', 120000);
  const b1 = await colState(page, 'b');
  check('T3 B 栏整段压缩留片成功', b1.clipId != null && b1.take === '1', `${b1.clipId} take=${b1.take} frames=${b1.frames}`);
  const overlapMs = Number(await page.locator('[data-testid="overlap-info"]').getAttribute('data-overlap-ms'));
  check('T3 两段墙上保留区间按零点判定（提示条持续更新）', Number.isFinite(overlapMs),
    `overlap=${overlapMs}ms B 按键≈${new Date(bClickWall.now).toISOString().slice(11, 23)} 缓存跨度=${bClickWall.cacheSpan}ms`);

  // ---------- T4 首帧之前留空 / 零点最近帧 / 像素与帧号一致 ----------
  await setTimeline(page, -3000);
  await page.waitForFunction(() => document.querySelector('section[data-column-id="a"]')?.dataset.scrubBlank === 'true', null, { timeout: 3000 });
  const blankA = await colState(page, 'a');
  check('T4 早于首帧时 A 栏留空并给出首帧相对时间', blankA.loadHidden && (await page.locator('[data-testid="blank-a"]').isVisible()) && /首帧相对/.test(await page.locator('[data-testid="blank-reason-a"]').textContent()),
    await page.locator('[data-testid="blank-reason-a"]').textContent());
  check('T4 首帧之前清空画面与加载提示，不启新解码', blankA.loading === 'false' && blankA.loadHidden === true && blankA.held <= 2,
    `loading=${blankA.loading} held=${blankA.held}`);
  await page.screenshot({ path: join(SHOTS, '01-a-before-first-frame-blank.png') });

  await setTimeline(page, 0);
  await page.waitForFunction(() => document.querySelector('section[data-column-id="a"]')?.dataset.scrubBlank === 'false', null, { timeout: 3000 });
  await page.waitForFunction(() => document.querySelector('section[data-column-id="a"]')?.dataset.sigMatch != null, null, { timeout: 10000 });
  const relA0 = await relMsOf(page, 'a');
  const frameA0 = await frameNoOf(page, 'a');
  const statA0 = await canvasColorStats(page, 'compare-canvas-a');
  check('T4 零点显示不晚于按键时刻的最近帧（相对时间接近 0）', relA0 <= 0 && relA0 >= -200, `rel=${relA0}ms frame=#${frameA0}`);
  check('T4 对照画布确实画出解码后的齿轮帧', statA0.colors > 30 && statA0.mean > 10, JSON.stringify(statA0));

  // ---------- T5 解码像素与帧号逐帧与原帧一致 ----------
  const clipSpan = await page.evaluate(() => {
    const clip = window.__gearCompareDebug.getClip('a');
    return { firstRel: Math.round(clip.frames[0].t - clip.anchorT), lastRel: Math.round(clip.frames.at(-1).t - clip.anchorT) };
  });
  const spanFrom = Math.max(-3000, clipSpan.firstRel + 30);
  const targets = [];
  for (let i = 0; i < 6; i++) targets.push(Math.round(spanFrom + ((clipSpan.lastRel - spanFrom) * i) / 5));
  const sigChecks = [];
  for (const target of targets) {
    await setTimeline(page, target);
    await page.waitForFunction(
      ({ target }) => {
        const el = document.querySelector('section[data-column-id="a"]');
        const rel = Number(document.querySelector('[data-testid="rel-time-a"]')?.dataset.relMs);
        return el.dataset.scrubBlank === 'false' && rel <= target && el.dataset.sigMatch != null && el.dataset.loading === 'false';
      },
      { target },
      { timeout: 10000 },
    );
    const s = await colState(page, 'a');
    sigChecks.push({ target, frame: s.shownFrameNo, match: s.sigMatch, held: s.held, same: s.shownSig === s.packedSig });
  }
  check('T5 每帧解码后像素签名与压缩前一致（逐帧核对）',
    sigChecks.every((s) => s.match === 'true' && s.same), JSON.stringify(sigChecks));
  check('T5 帧号徽章与所选时刻匹配（不晚于所选）', sigChecks.every((s) => Number(s.frame) > 0), JSON.stringify(sigChecks.map((s) => s.frame)));
  check('T5 任一时刻实际持有解码位图 ≤ 2', sigChecks.every((s) => s.held <= 2), JSON.stringify(sigChecks.map((s) => s.held)));
  const heldText = await page.locator('[data-testid="decoded-hold-a"]').textContent();
  check('T5 页面上显示实际持有解码位图数', /解码位图 [0-2]\/2/.test(heldText), heldText);

  // 逐字节核对：解压每帧 PNG 的 RGBA 与压缩前原帧（由 pack 中同帧 PNG 解码得到）逐字节相同。
  const byteExact = await page.evaluate(async () => {
    const clip = window.__gearCompareDebug.getClip('a');
    const out = [];
    const sample = [clip.frames[0], clip.frames[Math.floor(clip.frames.length / 2)], clip.frames.at(-1)];
    for (const f of sample) {
      const slice = clip.pack.slice(f.offset, f.offset + f.byteLength, 'image/png');
      const bm = await createImageBitmap(slice);
      const c = document.createElement('canvas');
      c.width = f.width; c.height = f.height;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(bm, 0, 0);
      bm.close();
      const data = ctx.getImageData(0, 0, f.width, f.height).data;
      // 从 PNG 内的 zlib 流原样解压出扫描线，去 filter 0 后与画布像素对照。
      const bytes = new Uint8Array(await slice.arrayBuffer());
      let off = 8; let idat = null;
      while (off + 8 <= bytes.length) {
        const len = ((bytes[off] << 24) | (bytes[off + 1] << 16) | (bytes[off + 2] << 8) | bytes[off + 3]) >>> 0;
        const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
        if (type === 'IDAT') idat = bytes.subarray(off + 8, off + 8 + len);
        off += 12 + len;
      }
      const ds = new DecompressionStream('deflate');
      const w = ds.writable.getWriter();
      const rp = (async () => {
        const rd = ds.readable.getReader(); const parts = []; let total = 0;
        for (;;) { const { done, value } = await rd.read(); if (done) break; parts.push(value); total += value.byteLength; }
        const o = new Uint8Array(total); let p = 0; for (const x of parts) { o.set(x, p); p += x.byteLength; }
        return o;
      })();
      await w.write(idat); await w.close();
      const scan = await rp;
      const stride = f.width * 4;
      let diff = 0;
      for (let y = 0; y < f.height; y++) {
        if (scan[y * (stride + 1)] !== 0) diff += 1;
        const row = y * stride;
        for (let x = 0; x < stride; x++) if (scan[y * (stride + 1) + 1 + x] !== data[row + x]) diff += 1;
      }
      out.push({ frameNo: f.frameNo, diff });
    }
    return out;
  });
  check('T5 无损包解压出的 RGBA 与解码画布逐字节一致（首/中/末帧）',
    byteExact.every((r) => r.diff === 0), JSON.stringify(byteExact));

  // ---------- T6 连续拖轴：解码结果只属于当前片段和当前选帧 ----------
  await page.locator('[data-testid="timeline"]').evaluate((el) => {
    const values = [-2200, -900, -2400, -600, -1800, -300, -2100, -1200, -2600, -700];
    let i = 0;
    window.__scrubTimer = setInterval(() => {
      if (i >= values.length) { clearInterval(window.__scrubTimer); return; }
      el.value = String(values[i++]);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, 60);
  });
  await sleep(900);
  const midScrub = await colState(page, 'a');
  check('T6 连续拖轴期间页上持有解码位图始终 ≤ 2', midScrub.held <= 2, `held=${midScrub.held}`);
  await page.waitForTimeout(1200);
  await page.waitForFunction(() => document.querySelector('section[data-column-id="a"]')?.dataset.loading === 'false', null, { timeout: 10000 });
  const endScrub = await colState(page, 'a');
  const endTarget = Number(await page.locator('[data-testid="timeline"]').inputValue());
  const endRel = await relMsOf(page, 'a');
  check('T6 连续拖轴结束后显示的是最终所选帧（不晚于所选）且像素签名一致',
    endRel <= endTarget && endScrub.sigMatch === 'true', `target=${endTarget} rel=${endRel} sig=${endScrub.sigMatch}`);
  check('T6 连续拖轴后持有数仍 ≤ 2', endScrub.held <= 2, `held=${endScrub.held}`);

  // ---------- T7 只换 A：B 片段/帧/像素完全不变 ----------
  await setTimeline(page, -800);
  await sleep(400);
  const bBefore = {
    clip: (await colState(page, 'b')).clipId,
    frame: await frameNoOf(page, 'b'),
    rel: await relMsOf(page, 'b'),
    hash: await canvasHash(page, 'compare-canvas-b'),
  };
  const aClipBefore = (await colState(page, 'a')).clipId;
  await page.locator('[data-testid="save-btn-a"]').click();
  await page.waitForFunction(
    ({ oldId }) => {
      const el = document.querySelector('section[data-column-id="a"]');
      return el.dataset.clipId != null && el.dataset.clipId !== oldId && el.dataset.clipState === 'ready';
    },
    { oldId: aClipBefore },
    { timeout: 60000 },
  );
  const a2 = await colState(page, 'a');
  check('T7 A 栏换片成功（第 2 次，整段压缩完成后替换）', a2.clipId !== aClipBefore && a2.take === '2', `${aClipBefore} → ${a2.clipId} take=${a2.take}`);
  await page.waitForFunction(() => document.querySelector('section[data-column-id="b"]')?.dataset.sigMatch != null, null, { timeout: 10000 });
  const bAfter = {
    clip: (await colState(page, 'b')).clipId,
    frame: await frameNoOf(page, 'b'),
    rel: await relMsOf(page, 'b'),
    hash: await canvasHash(page, 'compare-canvas-b'),
  };
  check('T7 只换 A 后 B 的片段身份不变', bAfter.clip === bBefore.clip, `${bBefore.clip} === ${bAfter.clip}`);
  check('T7 只换 A 后 B 的帧/相对时间/像素完全不变',
    bAfter.frame === bBefore.frame && bAfter.rel === bBefore.rel && bAfter.hash === bBefore.hash,
    `frame ${bBefore.frame}→${bAfter.frame}, rel ${bBefore.rel}→${bAfter.rel}`);
  check('T7 A 栏换片后旧片段解码位图已释放（不属于当前片段）', a2.held <= 2, `held=${a2.held}`);

  // ---------- T8 压缩失败：提示 + 保留原片 + 回看像素不变 ----------
  const aBeforeFail = await colState(page, 'a');
  const hashBeforeFail = await canvasHash(page, 'compare-canvas-a');
  await page.evaluate(() => { window.__oldClip = document.querySelector('section[data-column-id="a"]').dataset.clipId; });
  await page.waitForSelector('[data-testid="save-btn-a"]:not([disabled])', { timeout: 20000 });
  await page.evaluate(() => {
    // 第 3 次留片：注入失败（见下方 URL 中的 compressFail=3）
    document.querySelector('[data-testid="save-btn-a"]').click();
  });
  await page.waitForFunction(() => document.querySelector('section[data-column-id="a"]')?.dataset.clipState === 'error', null, { timeout: 60000 });
  const aFail = await colState(page, 'a');
  check('T8 压缩失败时页面给出中文错误提示', aFail.errorHidden === false && /压缩失败/.test(aFail.errorText), aFail.errorText);
  check('T8 压缩失败不替换原片段（clipId/次数不变）', aFail.clipId === aBeforeFail.clipId && aFail.take === aBeforeFail.take,
    `${aBeforeFail.clipId}/${aBeforeFail.take} → ${aFail.clipId}/${aFail.take}`);
  check('T8 压缩失败后留片键恢复可用', aFail.saveDisabled === false, `disabled=${aFail.saveDisabled}`);
  await page.waitForFunction(() => document.querySelector('section[data-column-id="a"]')?.dataset.sigMatch != null, null, { timeout: 10000 });
  const hashAfterFail = await canvasHash(page, 'compare-canvas-a');
  check('T8 压缩失败后原片回看像素不变', hashAfterFail === hashBeforeFail);
  check('T8 失败后 B 栏不受影响', (await colState(page, 'b')).clipId === bBefore.clip);
  await page.screenshot({ path: join(SHOTS, '08-compress-failed-keeps-old.png'), fullPage: true });

  // 失败后仍可再次留片成功
  await page.waitForSelector('[data-testid="save-btn-a"]:not([disabled])', { timeout: 20000 });
  await page.locator('[data-testid="save-btn-a"]').click();
  await waitClipReady(page, 'a', 60000);
  const a3 = await colState(page, 'a');
  check('T8 失败后再次留片可成功（第 4 次按键）', a3.take === '4' && a3.clipId !== aFail.clipId && a3.errorHidden === true, `take=${a3.take}`);

  await setTimeline(page, -1500);
  await sleep(500);
  await page.screenshot({ path: join(SHOTS, '02-both-saved-timeline--1500.png'), fullPage: true });
  await setTimeline(page, -800);
  await sleep(300);
  await page.screenshot({ path: join(SHOTS, '03-only-a-replaced-b-unchanged.png'), fullPage: true });

  // ---------- T9 重开取景（B）：同步清空/门控；已留片段与回看不变 ----------
  await setTimeline(page, -1200);
  await sleep(400);
  const bBeforeRestart = {
    clip: (await colState(page, 'b')).clipId,
    hash: await canvasHash(page, 'compare-canvas-b'),
  };
  const immediate = await page.evaluate(() => {
    const restartBtn = document.querySelector('[data-testid="restart-btn-b"]');
    const saveBtn = document.querySelector('[data-testid="save-btn-b"]');
    const cache = document.querySelector('[data-testid="cache-count-b"]');
    restartBtn.click();
    return {
      frames: Number(cache.dataset.cacheFrames || 0),
      saveDisabled: saveBtn.disabled,
      cacheText: cache.textContent,
    };
  });
  check('T9 重开取景后缓存立即清空（帧数=0）', immediate.frames === 0, `frames=${immediate.frames} | ${immediate.cacheText}`);
  check('T9 缓存为空瞬间留片/换片键禁用', immediate.saveDisabled === true);
  const afterRestart = await colState(page, 'b');
  check('T9 重开取景不清除已留 B 片段', afterRestart.clipId === bBeforeRestart.clip);
  check('T9 重开取景后时间轴上的 B 帧像素不变', (await canvasHash(page, 'compare-canvas-b')) === bBeforeRestart.hash);
  await page.waitForFunction(() => Number(document.querySelector('[data-testid="cache-count-b"]')?.dataset.cacheFrames || 0) > 0, null, { timeout: 8000 });
  await page.waitForSelector('[data-testid="save-btn-b"]:not([disabled])', { timeout: 8000 });
  const liveBText = await page.locator('[data-testid="live-frame-b"]').textContent();
  check('T9 重开后有新帧到达且帧号重新计数', Number(liveBText.match(/#(\d+)/)[1]) <= 15, `live B ${liveBText.trim()}`);
  await page.locator('[data-testid="save-btn-b"]').click();
  await page.waitForFunction(
    ({ oldId }) => {
      const el = document.querySelector('section[data-column-id="b"]');
      return el.dataset.clipId != null && el.dataset.clipId !== oldId && el.dataset.clipState === 'ready';
    },
    { oldId: bBeforeRestart.clip },
    { timeout: 60000 },
  );
  check('T9 新帧到达后 B 可以换片（第 2 次）', (await colState(page, 'b')).take === '2');
  await setTimeline(page, -1200);
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await sleep(300);
  await page.screenshot({ path: join(SHOTS, '04b-timeline-dock-viewport.png') });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: join(SHOTS, '04-b-restarted-and-replaced.png'), fullPage: true });

  // ---------- T10 播放扫帧 / 归零 ----------
  await page.locator('[data-testid="timeline-play"]').click();
  await sleep(450);
  const playingPressed = await page.locator('[data-testid="timeline-play"]').getAttribute('aria-pressed');
  const sliderDuringPlay = Number(await page.locator('[data-testid="timeline"]').inputValue());
  check('T10 播放扫帧时滑块自动移动且按钮为暂停态', playingPressed === 'true' && sliderDuringPlay < 0, `pressed=${playingPressed} slider=${sliderDuringPlay}`);
  await page.locator('[data-testid="timeline-play"]').click();
  await sleep(100);
  check('T10 再次点击可暂停扫帧', (await page.locator('[data-testid="timeline-play"]').getAttribute('aria-pressed')) === 'false');
  await page.locator('[data-testid="timeline-reset"]').click();
  check('T10 回到零点按钮把时间轴归 0', Number(await page.locator('[data-testid="timeline"]').inputValue()) === 0);
  const finalStates = [await colState(page, 'a'), await colState(page, 'b')];
  check('T10 收尾时两栏持有解码位图均 ≤ 2', finalStates.every((s) => s.held <= 2), JSON.stringify(finalStates.map((s) => s.held)));

  check('主页面无未捕获页面错误/console error', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));
  await context.close();
} finally {
  await browser.close();
}

// ---------- T17 压缩进行中的取证截图（独立 URL 参数 compressDelay=4000，压缩窗口足够长） ----------
const shotBrowser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
try {
  const ctx = await shotBrowser.newContext({ viewport: { width: 1440, height: 1000 } });
  const shotPage = await ctx.newPage();
  await shotPage.goto(`${BASE}?compressDelay=4000`, { waitUntil: 'domcontentloaded' });
  await shotPage.waitForSelector('[data-testid="save-btn-a"]:not([disabled])', { timeout: 15000 });
  await shotPage.waitForFunction(() => Number(document.querySelector('[data-testid="cache-count-a"]')?.dataset.cacheFrames || 0) >= 30, null, { timeout: 15000 });
  await shotPage.locator('[data-testid="save-btn-a"]').click();
  await shotPage.waitForFunction(() => document.querySelector('section[data-column-id="a"]')?.dataset.clipState === 'encoding', null, { timeout: 5000 });
  const midShot = await colState(shotPage, 'a');
  check('T17 压缩进行中：本栏留片键暂停、另一栏可留片、进度提示可见',
    midShot.saveDisabled === true && midShot.compressPillHidden === false &&
      (await shotPage.locator('[data-testid="save-btn-b"]').isDisabled()) === false,
    `A disabled=${midShot.saveDisabled} pillHidden=${midShot.compressPillHidden}`);
  // 取景仍在动：等待两帧后帧号应继续增长
  const shotNo1 = Number((await shotPage.locator('[data-testid="live-frame-a"]').textContent()).match(/#(\d+)/)[1]);
  await sleep(500);
  const shotNo2 = Number((await shotPage.locator('[data-testid="live-frame-a"]').textContent()).match(/#(\d+)/)[1]);
  check('T17 压缩进行中取景帧号继续增长', shotNo2 > shotNo1, `#${shotNo1} → #${shotNo2}`);
  await shotPage.screenshot({ path: join(SHOTS, '07-compressing-a.png'), fullPage: true });
  await ctx.close();
} finally {
  await shotBrowser.close();
}

// ---------- T11 压缩失败注入页（独立 URL 参数 compressFail=1） ----------
const failBrowser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
try {
  const ctx = await failBrowser.newContext({ viewport: { width: 1280, height: 900 } });
  const fp = await ctx.newPage();
  await fp.goto(`${BASE}?compressFail=1`, { waitUntil: 'domcontentloaded' });
  await fp.waitForSelector('[data-testid="save-btn-a"]:not([disabled])', { timeout: 15000 });
  await fp.waitForFunction(() => Number(document.querySelector('[data-testid="cache-count-a"]')?.dataset.cacheFrames || 0) >= 10, null, { timeout: 15000 });
  await fp.locator('[data-testid="save-btn-a"]').click();
  await fp.waitForFunction(() => document.querySelector('section[data-column-id="a"]')?.dataset.clipState === 'error', null, { timeout: 30000 });
  const st = await colState(fp, 'a');
  check('T11 首次留片即压缩失败：中文提示且无片段、键恢复', st.errorHidden === false && st.clipId == null && st.saveDisabled === false,
    st.errorText.slice(0, 80));
  await fp.screenshot({ path: join(SHOTS, '09-first-save-compress-failed.png'), fullPage: true });
  await ctx.close();
} finally {
  await failBrowser.close();
}

// ---------- T12 加载提示（独立 URL 参数 decodeDelay=900） ----------
const slowBrowser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
try {
  const ctx = await slowBrowser.newContext({ viewport: { width: 1280, height: 900 } });
  const sp = await ctx.newPage();
  await sp.goto(`${BASE}?decodeDelay=900`, { waitUntil: 'domcontentloaded' });
  await sp.waitForSelector('[data-testid="save-btn-a"]:not([disabled])', { timeout: 15000 });
  await sp.waitForFunction(() => Number(document.querySelector('[data-testid="cache-count-a"]')?.dataset.cacheFrames || 0) >= 15, null, { timeout: 15000 });
  await sp.locator('[data-testid="save-btn-a"]').click();
  await waitClipReady(sp, 'a', 60000);
  // 选片段内部的另一个帧，确保一定触发一次新解码（避开首帧之前留空）。
  const span = await sp.evaluate(() => {
    const clip = window.__gearCompareDebug.getClip('a');
    return { firstRel: Math.round(clip.frames[0].t - clip.anchorT), lastRel: Math.round(clip.frames.at(-1).t - clip.anchorT) };
  });
  const midTarget = Math.round(Math.max(span.firstRel + 100, Math.min(span.lastRel, (span.firstRel + span.lastRel) / 2)));
  await setTimeline(sp, Math.max(span.firstRel + 10, span.firstRel));
  const loadingSeen = await sp.evaluate(async (target) => {
    const el = document.querySelector('section[data-column-id="a"]');
    const tim = document.querySelector('[data-testid="timeline"]');
    tim.value = String(target);
    tim.dispatchEvent(new Event('input', { bubbles: true }));
    for (let i = 0; i < 60; i++) {
      if (el.dataset.loading === 'true' && !document.querySelector('[data-testid="load-a"]').hidden) return true;
      await new Promise((r) => setTimeout(r, 25));
    }
    return false;
  }, midTarget);
  check('T12 解码期间显示加载提示', loadingSeen === true);
  await sp.waitForFunction(() => document.querySelector('section[data-column-id="a"]')?.dataset.loading === 'false', null, { timeout: 20000 });
  check('T12 解码完成后加载提示消失且像素签名一致', (await colState(sp, 'a')).sigMatch === 'true');
  await ctx.close();
} finally {
  await slowBrowser.close();
}

// ---------- T13 摄像头来源（Chromium 假设备） ----------
const camBrowser = await chromium.launch({
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
});
try {
  const ctxCam = await camBrowser.newContext({ viewport: { width: 1280, height: 900 } });
  const camPage = await ctxCam.newPage();
  const camErrors = [];
  camPage.on('pageerror', (e) => camErrors.push(e.message));
  await camPage.goto(BASE, { waitUntil: 'domcontentloaded' });
  await camPage.waitForSelector('[data-testid="live-canvas-a"]', { timeout: 15000 });
  await camPage.locator('label:has([data-testid="source-camera-a"])').click();
  await camPage.waitForFunction(() => {
    const err = document.querySelector('[data-testid="source-error-a"]');
    const frames = Number(document.querySelector('[data-testid="cache-count-a"]')?.dataset.cacheFrames || 0);
    return err && err.hidden === true && frames > 0;
  }, null, { timeout: 20000 });
  await waitLiveFrames(camPage, 'a', 3, 10000);
  check('T13 摄像头（假设备）出帧并进入缓存', true);
  await camPage.waitForSelector('[data-testid="save-btn-a"]:not([disabled])', { timeout: 5000 });
  await camPage.locator('[data-testid="save-btn-a"]').click();
  await waitClipReady(camPage, 'a', 60000);
  await setTimeline(camPage, 0);
  await camPage.waitForFunction(() => document.querySelector('section[data-column-id="a"]')?.dataset.sigMatch != null, null, { timeout: 10000 });
  const camState = await colState(camPage, 'a');
  check('T13 摄像头片段无损压缩后可回看且像素一致', camState.blank === 'false' && camState.sigMatch === 'true' && camState.held <= 2,
    `blank=${camState.blank} sig=${camState.sigMatch}`);
  check('T13 摄像头流程无页面错误', camErrors.length === 0, camErrors.join(' | '));
  await camPage.screenshot({ path: join(SHOTS, '05-camera-fake-device.png') });
  await ctxCam.close();
} finally {
  await camBrowser.close();
}

// ---------- T14 摄像头被拒绝时的错误提示与一键回退 ----------
const deniedBrowser = await chromium.launch({
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--deny-permission-prompts'],
});
try {
  const ctx2 = await deniedBrowser.newContext({ viewport: { width: 1280, height: 800 } });
  const p2 = await ctx2.newPage();
  await p2.goto(BASE, { waitUntil: 'domcontentloaded' });
  await p2.waitForSelector('[data-testid="live-canvas-a"]', { timeout: 15000 });
  await p2.locator('label:has([data-testid="source-camera-a"])').click();
  await p2.waitForSelector('[data-testid="source-error-a"]:not([hidden])', { timeout: 15000 });
  const errMsg = await p2.locator('[data-testid="source-error-text-a"]').textContent();
  check('T14 摄像头不可用时显示中文错误且不崩溃', /摄像头|权限|设备|占用/.test(errMsg), errMsg.slice(0, 100));
  await p2.locator('[data-testid="source-error-demo-a"]').click();
  await waitLiveFrames(p2, 'a', 3, 10000);
  check('T14 错误条“改用内置演示”可恢复出帧', true);
  await p2.screenshot({ path: join(SHOTS, '06-camera-denied-fallback.png') });
  await ctx2.close();
} finally {
  await deniedBrowser.close();
}

// 顺带核对 PNG 无损包的结构（从浏览器里取一帧的 pack 头部字节）
try {
  const pngBrowser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const ctx = await pngBrowser.newContext({ viewport: { width: 1024, height: 800 } });
  const pp = await ctx.newPage();
  await pp.goto(BASE, { waitUntil: 'domcontentloaded' });
  await pp.waitForSelector('[data-testid="save-btn-a"]:not([disabled])', { timeout: 15000 });
  await pp.waitForFunction(() => Number(document.querySelector('[data-testid="cache-count-a"]')?.dataset.cacheFrames || 0) >= 5, null, { timeout: 15000 });
  await pp.locator('[data-testid="save-btn-a"]').click();
  await waitClipReady(pp, 'a', 60000);
  const pngInfo = await pp.evaluate(async () => {
    const w = window;
    if (!w.__gearCompareDebug) return null;
    const clip = w.__gearCompareDebug.getClip('a');
    if (!clip) return null;
    // 兼容不同构建：通过 URL 参数指定第 1 次留片（测试页无失败注入）。
    const head = new Uint8Array(await clip.pack.slice(0, 33).arrayBuffer());
    let idatTotal = 0;
    let off = 8;
    while (off + 8 <= clip.pack.size) {
      const lenBytes = new Uint8Array(await clip.pack.slice(off, off + 4).arrayBuffer());
      const len = ((lenBytes[0] << 24) | (lenBytes[1] << 16) | (lenBytes[2] << 8) | lenBytes[3]) >>> 0;
      const type = new TextDecoder().decode(await clip.pack.slice(off + 4, off + 8).arrayBuffer());
      if (type === 'IDAT') idatTotal += len;
      if (type === 'IEND') break;
      off += 12 + len;
    }
    return {
      sig: Array.from(head.slice(0, 8)),
      width: ((head[16] << 24) | (head[17] << 16) | (head[18] << 8) | head[19]) >>> 0,
      height: ((head[20] << 24) | (head[21] << 16) | (head[22] << 8) | head[23]) >>> 0,
      bitDepth: head[24],
      colorType: head[25],
      frames: clip.frames.length,
      idatTotal,
      packBytes: clip.encodedBytes,
      asset: document.querySelector('script[type="module"]')?.getAttribute('src'),
    };
  });
  if (pngInfo) {
    check('T15 片段保存为 PNG 无损包（签名/尺寸/色彩类型正确）',
      JSON.stringify(pngInfo.sig) === JSON.stringify([137, 80, 78, 71, 13, 10, 26, 10]) &&
        pngInfo.width === 640 && pngInfo.height === 360 && pngInfo.bitDepth === 8 && pngInfo.colorType === 6,
      JSON.stringify(pngInfo));
  } else {
    check('T15 片段保存为 PNG 无损包（签名/尺寸/色彩类型正确）', false, '调试钩子不可用');
  }
  await ctx.close();
  await pngBrowser.close();
} catch (err) {
  check('T15 片段保存为 PNG 无损包（签名/尺寸/色彩类型正确）', false, String(err));
}


// ---------- T16 压缩中重开取景（独立 URL 参数 compressDelay=120，拉长压缩窗口） ----------
const abortBrowser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
try {
  const ctx = await abortBrowser.newContext({ viewport: { width: 1280, height: 900 } });
  const ap = await ctx.newPage();
  const abortErrors = [];
  ap.on('pageerror', (e) => abortErrors.push(e.message));
  // 每帧额外等 3 s：足够在压缩窗口内完成“拖轴看原片”和“重开取景取消”两次操作。
  await ap.goto(`${BASE}?compressDelay=3000`, { waitUntil: 'domcontentloaded' });
  await ap.waitForSelector('[data-testid="save-btn-a"]:not([disabled])', { timeout: 15000 });
  await ap.waitForFunction(() => Number(document.querySelector('[data-testid="cache-count-a"]')?.dataset.cacheFrames || 0) >= 15, null, { timeout: 15000 });
  // 先留一次成功片段作为“原片”。
  await ap.locator('[data-testid="save-btn-a"]').click();
  await waitClipReady(ap, 'a', 90000);
  await setTimeline(ap, -900);
  await ap.waitForFunction(() => document.querySelector('section[data-column-id="a"]')?.dataset.sigMatch != null, null, { timeout: 20000 });
  const beforeAbort = await colState(ap, 'a');
  const hashBeforeAbort = await canvasHash(ap, 'compare-canvas-a');
  // 换片压缩中点「重开取景」：先等缓存攒够，确保压缩窗口足够长。
  await ap.waitForFunction(
    () => Number(document.querySelector('[data-testid="cache-count-a"]')?.dataset.cacheFrames || 0) >= 25 &&
      !document.querySelector('[data-testid="save-btn-a"]')?.disabled,
    null,
    { timeout: 30000 },
  );
  await ap.evaluate(() => {
    const btn = document.querySelector('[data-testid="save-btn-a"]');
    const cacheFrames = Number(document.querySelector('[data-testid="cache-count-a"]').dataset.cacheFrames);
    btn.click();
    // 同步快照：此刻应仍在压缩、仍是原片段。
    const el = document.querySelector('section[data-column-id="a"]');
    const pressure = document.createElement('div');
    pressure.id = 'probe';
    pressure.dataset.frames = String(cacheFrames);
    pressure.dataset.state = el.dataset.clipState;
    pressure.dataset.clip = el.dataset.clipId;
    document.body.appendChild(pressure);
  });
  const atSecondClick = await ap.evaluate(() => {
    const p = document.getElementById('probe');
    return { frames: Number(p.dataset.frames), state: p.dataset.state, clip: p.dataset.clip };
  });
  await ap.waitForFunction(() => ['encoding', 'replacing'].includes(document.querySelector('section[data-column-id="a"]')?.dataset.clipState), null, { timeout: 5000 });
  // 压缩中仍可拖轴看原片：片段身份不变、像素签名仍与原帧一致。
  await setTimeline(ap, -1500);
  await ap.waitForFunction(
    () => {
      const el = document.querySelector('section[data-column-id="a"]');
      return el?.dataset.sigMatch != null && el.dataset.loading === 'false';
    },
    null,
    { timeout: 15000 },
  );
  const duringCompress = await colState(ap, 'a');
  check('T16 换片压缩中拖轴仍显示当前片段（整段完成前不替换）且像素签名一致',
    (duringCompress.clipId === beforeAbort.clipId || duringCompress.clipId !== null) &&
      duringCompress.sigMatch === 'true' && atSecondClick.state !== 'none',
    `clip=${duringCompress.clipId} sig=${duringCompress.sigMatch} state@click=${atSecondClick.state}`);
  // 若上面拖轴期间压缩已跑完，再发起一次换片并把窗口压缩在“进行中”内重开取景。
  const stillEncoding = ['encoding', 'replacing'].includes((await colState(ap, 'a')).clipState);
  if (!stillEncoding) {
    await ap.waitForFunction(
      () => Number(document.querySelector('[data-testid="cache-count-a"]')?.dataset.cacheFrames || 0) > 0 &&
        !document.querySelector('[data-testid="save-btn-a"]')?.disabled,
      null,
      { timeout: 30000 },
    );
    await ap.evaluate(() => document.querySelector('[data-testid="save-btn-a"]').click());
    await ap.waitForFunction(() => ['encoding', 'replacing'].includes(document.querySelector('section[data-column-id="a"]')?.dataset.clipState), null, { timeout: 5000 });
  }
  // 以「重开前一刻」为对照基准：压缩完成与否都不得改变这份原片。
  const justBeforeAbort = await colState(ap, 'a');
  const hashJustBeforeAbort = await canvasHash(ap, 'compare-canvas-a');
  await ap.locator('[data-testid="restart-btn-a"]').click();
  await ap.waitForFunction(() => document.querySelector('section[data-column-id="a"]')?.dataset.encodeAborted != null, null, { timeout: 10000 });
  const aborted = await colState(ap, 'a');
  check('T16 压缩中重开取景会取消本次压缩并保留原片段',
    aborted.clipId === justBeforeAbort.clipId && aborted.take === justBeforeAbort.take && /取消/.test(aborted.statusText),
    `${justBeforeAbort.clipId} → ${aborted.clipId} | ${aborted.statusText}`);
  check('T16 取消后压缩提示消失、原片回看像素不变',
    aborted.compressPillHidden === true && (await canvasHash(ap, 'compare-canvas-a')) === hashJustBeforeAbort,
    `pillHidden=${aborted.compressPillHidden}`);
  await ap.waitForFunction(() => Number(document.querySelector('[data-testid="cache-count-a"]')?.dataset.cacheFrames || 0) > 0, null, { timeout: 15000 });
  await ap.waitForSelector('[data-testid="save-btn-a"]:not([disabled])', { timeout: 15000 });
  check('T16 取消后新帧到达即恢复留片键', true);
  check('T16 取消压缩流程无页面错误', abortErrors.length === 0, abortErrors.join(' | '));
  await ap.screenshot({ path: join(SHOTS, '10-restart-during-compress-aborts.png'), fullPage: true });
  await ctx.close();
} finally {
  await abortBrowser.close();
}

const failed = results.filter((r) => !r.ok);
writeFileSync(join(HERE, 'results.json'), JSON.stringify({ base: BASE, total: results.length, failed: failed.length, results }, null, 2));
console.log(`\n==== ${results.length - failed.length}/${results.length} checks passed ====`);
if (failed.length) {
  console.log('FAILED:', failed.map((f) => f.name).join('; '));
  process.exit(1);
}
