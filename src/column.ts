import { CameraSource } from './camera-source';
import { DemoSource } from './demo-source';
import { BUFFER_WINDOW_MS, FrameBuffer, disposeBitmaps } from './frame-buffer';
import {
  formatBytes,
  formatFrameNo,
  formatRelMs,
  formatWall,
  latestFrameAtOrBefore,
  nextClipId,
} from './format';
import { decodePackedFrame, encodeFrameLossless, signatureOfCanvas } from './frame-codec';
import { getPlaybackConfig } from './playback-config';
import type { Clip, Frame, PackedFrame, SourceKind } from './types';

export interface ColumnConfig {
  id: 'a' | 'b';
  variant: 'before' | 'after';
  title: string;
  tag: string;
  defaultSource: SourceKind;
}

const MAX_DECODED_BITMAPS = 2;

interface LoadedFrame {
  bitmap: ImageBitmap;
  frame: PackedFrame;
}

interface DesiredFrame {
  clipId: string;
  frame: PackedFrame;
}

function columnTemplate(cfg: ColumnConfig): string {
  const id = cfg.id;
  return `
    <div class="col-head">
      <div class="col-title">
        <span class="col-tag" aria-hidden="true">${cfg.tag}</span>
        <h2>${cfg.title}</h2>
        <span class="col-source-name" data-testid="source-name-${id}">内置演示 · 齿轮组（带帧号）</span>
      </div>
      <div class="source-switch" role="group" aria-label="${cfg.title}输入来源">
        <label>
          <input type="radio" name="source-${id}" value="demo" data-testid="source-demo-${id}" ${cfg.defaultSource === 'demo' ? 'checked' : ''} />
          内置演示
        </label>
        <label>
          <input type="radio" name="source-${id}" value="camera" data-testid="source-camera-${id}" ${cfg.defaultSource === 'camera' ? 'checked' : ''} />
          摄像头
        </label>
      </div>
    </div>

    <div class="live-wrap" data-testid="live-wrap-${id}">
      <canvas class="live-canvas" width="640" height="360" data-testid="live-canvas-${id}" aria-label="${cfg.title}实时取景画面"></canvas>
      <div class="live-overlay live-state-pill">
        <span class="live-dot" data-testid="live-dot-${id}"></span>
        <span data-testid="live-state-${id}">取景启动中…</span>
      </div>
      <div class="live-overlay live-compress-pill" data-testid="compress-pill-${id}" hidden>无损压缩中…</div>
      <div class="live-overlay live-frame-pill" data-testid="live-frame-${id}">帧 #000000</div>
      <div class="live-overlay live-cache-pill" data-testid="cache-count-${id}" data-cache-frames="0" data-cache-span-ms="0">缓存 0 帧 · 0.00 s</div>
      <div class="cache-bar-track" aria-hidden="true">
        <div class="cache-bar-fill" data-testid="cache-bar-${id}"></div>
      </div>
      <div class="source-error" data-testid="source-error-${id}" hidden>
        <span class="err-title">来源不可用</span>
        <span data-testid="source-error-text-${id}"></span>
        <button type="button" class="btn btn-ghost" data-testid="source-error-demo-${id}">改用内置演示</button>
      </div>
    </div>

    <div class="col-actions">
      <button type="button" class="btn btn-primary" data-testid="save-btn-${id}" disabled
        title="按住按键瞬间缓存里的最近 3 秒帧；整段无损压缩成功后才替换本栏，失败保留原片段。已有片段时再次点击即为换片（只替换本栏）">
        留片
      </button>
      <button type="button" class="btn" data-testid="restart-btn-${id}"
        title="重开取景：仅清空本栏 3 秒缓存并重新取流；已留片段保留，有新帧后才能再次留片/换片">
        重开取景
      </button>
      <span class="save-hint">留住最近 ${BUFFER_WINDOW_MS / 1000} 秒缓存帧</span>
      <span class="clip-status" data-testid="clip-status-${id}">尚未留片</span>
      <span class="save-error" data-testid="save-error-${id}" role="alert" hidden></span>
    </div>

    <div class="compare-wrap" data-testid="compare-wrap-${id}">
      <canvas class="compare-canvas" width="640" height="360" data-testid="compare-canvas-${id}"
        aria-label="${cfg.title}留片片段在共用时间轴所选时刻的帧"></canvas>
      <div class="blank-state" data-testid="blank-${id}">
        <div class="blank-icon" aria-hidden="true">⚙</div>
        <p data-testid="blank-text-${id}">本栏尚未留片：对准齿轮后点「留片」，留住当时缓存里的最近 3 秒</p>
        <span class="blank-reason" data-testid="blank-reason-${id}" hidden></span>
      </div>
      <div class="load-state" data-testid="load-${id}" hidden aria-live="polite">
        <span class="load-spinner" aria-hidden="true"></span>
        <span data-testid="load-text-${id}">正在解码所选帧…</span>
      </div>
      <div class="compare-badges">
        <span class="badge rel is-empty" data-testid="rel-time-${id}" data-rel-ms="">相对 —</span>
        <span class="badge frame" data-testid="frame-no-${id}" data-frame-no="">帧号 —</span>
        <span class="badge wall" data-testid="frame-wall-${id}">拍摄时刻 —</span>
        <span class="badge held" data-testid="decoded-hold-${id}" data-held="0">解码位图 0/${MAX_DECODED_BITMAPS}</span>
      </div>
    </div>

    <div class="clip-meta" data-testid="clip-meta-${id}">
      <span class="meta-empty">还没有保留片段；留片后这里显示零点、帧号范围与无损压缩包大小。</span>
    </div>
  `;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function abortError(): Error {
  const err = new Error('压缩已取消');
  err.name = 'AbortError';
  return err;
}

/**
 * 单栏控制器。
 *
 * 留片：按键瞬间同步 takeAll() 缓存全部帧（所有权转移到本批），随后整批按
 * PNG 无损压缩成一个 pack Blob；期间本栏留片键暂停、取景照常、可拖轴看原片。
 * 整段成功才替换本栏片段，失败释放本批并保留原片段。
 * 回看：选中帧才从 pack 切片解码，每栏最多持有 2 张解码位图；换片/换选中帧
 * 会丢弃不属于当前片段与当前选帧的旧解码结果。
 */
export class ColumnController {
  readonly el: HTMLElement;
  private readonly cfg: ColumnConfig;
  private readonly buffer = new FrameBuffer();
  private clip: Clip | null = null;
  private source: DemoSource | CameraSource | null = null;
  private sourceKind: SourceKind;
  private scrubRel = 0;
  /** 留片按键次数（含压缩失败的那次）；片段 take 记录按键序号。 */
  private attemptCount = 0;
  private fpsEma = 0;
  private lastFrameT: number | null = null;
  private sourceSeq = 0;
  private onClipChange: (() => void) | null = null;

  // 留片压缩状态
  private pendingFrames: Frame[] | null = null;
  private encoding = false;
  private encodeToken = 0;
  private restarting = false;

  // 回看解码状态（每栏最多 MAX_DECODED_BITMAPS 张）
  private readonly loaded = new Map<number, LoadedFrame>();
  private desired: DesiredFrame | null = null;
  private decoding = false;
  private decodeEpoch = 0;
  private viewClipId: string | null = null;
  private failedKey: string | null = null;

  // DOM 引用
  private readonly liveCanvas: HTMLCanvasElement;
  private readonly liveDot: HTMLElement;
  private readonly liveState: HTMLElement;
  private readonly liveFrame: HTMLElement;
  private readonly cacheCount: HTMLElement;
  private readonly cacheBar: HTMLElement;
  private readonly compressPill: HTMLElement;
  private readonly errorBox: HTMLElement;
  private readonly errorText: HTMLElement;
  private readonly saveBtn: HTMLButtonElement;
  private readonly restartBtn: HTMLButtonElement;
  private readonly clipStatus: HTMLElement;
  private readonly saveError: HTMLElement;
  private readonly compareWrap: HTMLElement;
  private readonly compareCanvas: HTMLCanvasElement;
  private readonly compareCtx: CanvasRenderingContext2D;
  private readonly blankBox: HTMLElement;
  private readonly blankText: HTMLElement;
  private readonly blankReason: HTMLElement;
  private readonly loadBox: HTMLElement;
  private readonly loadText: HTMLElement;
  private readonly relBadge: HTMLElement;
  private readonly frameBadge: HTMLElement;
  private readonly wallBadge: HTMLElement;
  private readonly heldBadge: HTMLElement;
  private readonly clipMeta: HTMLElement;
  private readonly sourceName: HTMLElement;

  constructor(cfg: ColumnConfig, el: HTMLElement) {
    this.cfg = cfg;
    this.el = el;
    this.sourceKind = cfg.defaultSource;
    el.innerHTML = columnTemplate(cfg);
    el.dataset.columnId = cfg.id;
    el.dataset.clipState = 'none';
    el.dataset.decodedHeld = '0';

    const q = <T extends HTMLElement>(testid: string): T => {
      const node = el.querySelector<T>(`[data-testid="${testid}"]`);
      if (!node) throw new Error(`缺少元素 [data-testid="${testid}"]`);
      return node;
    };

    this.liveCanvas = q<HTMLCanvasElement>(`live-canvas-${cfg.id}`);
    this.liveDot = q(`live-dot-${cfg.id}`);
    this.liveState = q(`live-state-${cfg.id}`);
    this.liveFrame = q(`live-frame-${cfg.id}`);
    this.cacheCount = q(`cache-count-${cfg.id}`);
    this.cacheBar = q(`cache-bar-${cfg.id}`);
    this.compressPill = q(`compress-pill-${cfg.id}`);
    this.errorBox = q(`source-error-${cfg.id}`);
    this.errorText = q(`source-error-text-${cfg.id}`);
    this.saveBtn = q<HTMLButtonElement>(`save-btn-${cfg.id}`);
    this.restartBtn = q<HTMLButtonElement>(`restart-btn-${cfg.id}`);
    this.clipStatus = q(`clip-status-${cfg.id}`);
    this.saveError = q(`save-error-${cfg.id}`);
    this.compareWrap = q(`compare-wrap-${cfg.id}`);
    this.compareCanvas = q<HTMLCanvasElement>(`compare-canvas-${cfg.id}`);
    const cctx = this.compareCanvas.getContext('2d');
    if (!cctx) throw new Error('对照画布不支持 Canvas 2D');
    this.compareCtx = cctx;
    this.blankBox = q(`blank-${cfg.id}`);
    this.blankText = q(`blank-text-${cfg.id}`);
    this.blankReason = q(`blank-reason-${cfg.id}`);
    this.loadBox = q(`load-${cfg.id}`);
    this.loadText = q(`load-text-${cfg.id}`);
    this.relBadge = q(`rel-time-${cfg.id}`);
    this.frameBadge = q(`frame-no-${cfg.id}`);
    this.wallBadge = q(`frame-wall-${cfg.id}`);
    this.heldBadge = q(`decoded-hold-${cfg.id}`);
    this.clipMeta = q(`clip-meta-${cfg.id}`);
    this.sourceName = q(`source-name-${cfg.id}`);

    this.saveBtn.addEventListener('click', () => {
      void this.saveClip();
    });
    this.restartBtn.addEventListener('click', () => {
      void this.restartCapture();
    });
    const errorDemoBtn = q<HTMLButtonElement>(`source-error-demo-${cfg.id}`);
    errorDemoBtn.addEventListener('click', () => {
      const radio = el.querySelector<HTMLInputElement>(`input[name="source-${cfg.id}"][value="demo"]`);
      if (radio) radio.checked = true;
      void this.switchSource('demo');
    });
    el.querySelectorAll<HTMLInputElement>(`input[name="source-${cfg.id}"]`).forEach((radio) => {
      radio.addEventListener('change', () => {
        if (radio.checked) void this.switchSource(radio.value as SourceKind);
      });
    });
    this.updateHeldBadge();
  }

  /** 由 main 注入：任一栏留片/换片后刷新全局重叠提示。 */
  setClipChangeListener(fn: () => void): void {
    this.onClipChange = fn;
  }

  getClip(): Clip | null {
    return this.clip;
  }

  getSourceKind(): SourceKind {
    return this.sourceKind;
  }

  /** 页面启动：按默认来源开始取景。 */
  async start(): Promise<void> {
    await this.launchSource(this.sourceKind);
  }

  // ---------------- 来源管理 ----------------

  private async switchSource(kind: SourceKind): Promise<void> {
    if (this.restarting) return;
    this.abortEncoding('切换来源');
    this.sourceKind = kind;
    this.sourceName.textContent = kind === 'demo' ? '内置演示 · 齿轮组（带帧号）' : '摄像头 · 实时取景';
    this.teardownSource();
    this.buffer.clear(); // 不同来源的帧不混在同一缓存
    this.fpsEma = 0;
    this.lastFrameT = null;
    this.updateCacheUi();
    this.updateSaveEnabled();
    await this.launchSource(kind);
  }

  /** 重开取景：只清空本栏缓存并重新取流；已留片段原样保留。压缩中重开会取消本次压缩。 */
  async restartCapture(): Promise<void> {
    if (this.restarting) return;
    this.restarting = true;
    this.abortEncoding('重开取景');
    this.restartBtn.disabled = true;
    this.liveState.textContent = '正在重开取景…';
    this.teardownSource();
    this.buffer.clear(); // 关键契约：重开只清空缓存
    this.fpsEma = 0;
    this.lastFrameT = null;
    this.updateCacheUi();
    this.updateSaveEnabled(); // 缓存为空 → 留片/换片键禁用，直到新帧到达
    this.el.dataset.restartedAt = String(Date.now());
    await this.launchSource(this.sourceKind);
    this.restartBtn.disabled = false;
    this.restarting = false;
  }

  private teardownSource(): void {
    this.source?.stop();
    this.source = null;
  }

  private async launchSource(kind: SourceKind): Promise<void> {
    const seq = ++this.sourceSeq;
    this.hideError();
    if (kind === 'demo') {
      const src = new DemoSource(this.cfg.variant);
      this.source = src;
      src.start(this.liveCanvas, (f) => this.handleFrame(f));
      this.setLiveRunning(true, '取景中 · 内置演示');
      return;
    }
    const src = new CameraSource();
    this.source = src;
    this.setLiveRunning(false, '正在打开摄像头…');
    const err = await src.start(this.liveCanvas, (f) => this.handleFrame(f));
    if (seq !== this.sourceSeq) return; // 启动期间已切换来源或重开
    if (err) {
      this.showError(err);
      this.setLiveRunning(false, '摄像头不可用');
      return;
    }
    this.setLiveRunning(true, '取景中 · 摄像头');
  }

  private setLiveRunning(running: boolean, stateText: string): void {
    this.liveDot.classList.toggle('is-idle', !running);
    this.liveState.textContent = stateText;
  }

  private showError(message: string): void {
    this.errorText.textContent = message;
    this.errorBox.hidden = false;
  }

  private hideError(): void {
    this.errorBox.hidden = true;
    this.errorText.textContent = '';
  }

  // ---------------- 帧进入缓存 ----------------

  private handleFrame(frame: Frame): void {
    // 压缩只使用按键瞬间已经移交的那批位图；取景照常，新帧继续进入滚动缓存。
    if (this.lastFrameT !== null) {
      const dt = frame.t - this.lastFrameT;
      if (dt > 0 && dt < 1000) {
        const inst = 1000 / dt;
        this.fpsEma = this.fpsEma === 0 ? inst : this.fpsEma * 0.85 + inst * 0.15;
      }
    }
    this.lastFrameT = frame.t;

    this.buffer.push(frame);
    this.liveFrame.textContent = `帧 ${formatFrameNo(frame.frameNo)} · ${Math.round(this.fpsEma) || 0} fps`;
    this.updateCacheUi();
    this.updateSaveEnabled();
  }

  private updateCacheUi(): void {
    const size = this.buffer.size;
    const span = this.buffer.spanMs;
    this.cacheCount.textContent = `缓存 ${size} 帧 · ${(span / 1000).toFixed(2)} s`;
    this.cacheCount.dataset.cacheFrames = String(size);
    this.cacheCount.dataset.cacheSpanMs = String(Math.round(span));
    this.cacheBar.style.width = `${Math.min(100, (span / BUFFER_WINDOW_MS) * 100).toFixed(1)}%`;
  }

  private updateSaveEnabled(): void {
    // 压缩期间暂停本栏留片键；缓存为空也不可留片（重开后需等新帧）。
    this.saveBtn.disabled = this.buffer.size === 0 || this.encoding;
  }

  // ---------------- 留片 / 换片：整段无损压缩 ----------------

  async saveClip(): Promise<void> {
    if (this.encoding || this.buffer.size === 0) return; // 按钮禁用时的双保险
    const anchorT = performance.now(); // 按键时刻 = 本栏零点
    const anchorWall = Date.now();
    // 关键契约：按键瞬间同步取走当时缓存里的全部帧。
    const frames = this.buffer.takeAll();
    if (frames.length === 0) return;
    this.updateCacheUi(); // 缓存即刻显示为空，之后新帧继续累积

    const token = ++this.encodeToken;
    const attempt = ++this.attemptCount;
    this.pendingFrames = frames;
    this.encoding = true;
    const cfg = getPlaybackConfig();
    this.saveError.hidden = true;
    this.saveError.textContent = '';
    this.el.dataset.clipState = this.clip ? 'replacing' : 'encoding';
    this.el.dataset.encodingFrames = String(frames.length);
    this.el.dataset.encodeMs = '';
    this.el.dataset.encodeAttempt = String(attempt);
    delete this.el.dataset.encodeError;
    delete this.el.dataset.encodeAborted;
    this.compressPill.hidden = false;
    this.compressPill.textContent = `无损压缩 0/${frames.length}`;
    this.clipStatus.textContent = `整段无损压缩中 · 0/${frames.length} 帧（本栏留片键暂停）`;
    this.clipStatus.classList.remove('is-saved');
    this.clipStatus.classList.add('is-busy');
    this.updateSaveEnabled();
    this.updateHeldBadge();

    const startedAt = performance.now();
    try {
      if (cfg.compressDelayMs > 0) await sleep(cfg.compressDelayMs);
      this.assertActive(token);
      if (cfg.compressFailAt > 0 && attempt === cfg.compressFailAt) {
        throw new Error(`整段第 ${attempt} 次压缩失败（测试注入）`);
      }

      const parts: BlobPart[] = [];
      const packed: PackedFrame[] = [];
      let offset = 0;
      for (let i = 0; i < frames.length; i++) {
        this.assertActive(token);
        const f = frames[i];
        const { bytes, sig } = await encodeFrameLossless(f);
        this.assertActive(token);
        parts.push(bytes);
        packed.push({
          seq: f.seq,
          frameNo: f.frameNo,
          t: f.t,
          wall: f.wall,
          width: f.width,
          height: f.height,
          source: f.source,
          offset,
          byteLength: bytes.byteLength,
          sig,
        });
        offset += bytes.byteLength;
        this.compressPill.textContent = `无损压缩 ${i + 1}/${frames.length}`;
        this.clipStatus.textContent = `整段无损压缩中 · ${i + 1}/${frames.length} 帧（本栏留片键暂停）`;
      }

      const pack = new Blob(parts, { type: 'application/octet-stream' });
      const encodeMs = Math.round(performance.now() - startedAt);
      const newClip: Clip = {
        id: nextClipId(this.cfg.id),
        anchorT,
        anchorWall,
        frames: packed,
        source: this.sourceKind,
        take: attempt,
        format: 'png-lossless',
        pack,
        encodedBytes: pack.size,
        encodedWall: Date.now(),
      };
      this.assertActive(token);

      // 整段成功：此刻才替换本栏片段，并释放本批原始位图。
      disposeBitmaps(frames);
      this.pendingFrames = null;
      this.setClip(newClip);
      this.el.dataset.clipState = 'ready';
      this.el.dataset.encodeMs = String(encodeMs);
      this.el.dataset.clipBytes = String(pack.size);
      this.clipStatus.textContent = `已留片 · 第 ${attempt} 次 · ${packed.length} 帧 PNG 无损（${formatBytes(pack.size)}）`;
      this.el.dataset.encodeAttempt = String(attempt);
      this.clipStatus.classList.add('is-saved');
      this.clipStatus.classList.remove('is-busy');
      this.saveError.hidden = true;
      this.onClipChange?.();
    } catch (err) {
      if (token !== this.encodeToken) return; // 已被重开/切换来源取消
      const message = err instanceof Error ? err.message : String(err);
      disposeBitmaps(frames);
      this.pendingFrames = null;
      this.el.dataset.clipState = 'error';
      this.el.dataset.encodeError = message;
      this.clipStatus.textContent = this.clip
        ? `压缩失败 · 已保留第 ${this.clip.take} 次原片段`
        : '压缩失败 · 本栏尚未留片';
      this.clipStatus.classList.remove('is-saved');
      this.clipStatus.classList.remove('is-busy');
      this.saveError.hidden = false;
      this.saveError.textContent = `压缩失败：${message}${this.clip ? '；原片段与回看不受影响。' : '；可稍后重试。'}`;
      this.renderScrub(); // 原片段（若有）恢复显示
      this.onClipChange?.();
    } finally {
      if (token === this.encodeToken) {
        this.encoding = false;
        this.compressPill.hidden = true;
        this.updateSaveEnabled();
      }
    }
  }

  /** 取消进行中的压缩（重开 / 切换来源）：释放已移交的原始位图，保留原片段。 */
  private abortEncoding(reason: string): void {
    if (!this.encoding) return;
    this.encodeToken += 1;
    if (this.pendingFrames) disposeBitmaps(this.pendingFrames);
    this.pendingFrames = null;
    this.encoding = false;
    this.compressPill.hidden = true;
    this.el.dataset.clipState = this.clip ? 'ready' : 'none';
    this.el.dataset.encodeAborted = reason;
    this.clipStatus.textContent = this.clip
      ? `本次压缩已取消（${reason}）· 保留第 ${this.clip.take} 次原片段`
      : `本次压缩已取消（${reason}）`;
    this.clipStatus.classList.remove('is-busy');
    this.updateSaveEnabled();
  }

  private assertActive(token: number): void {
    if (token !== this.encodeToken) throw abortError();
  }

  private setClip(clip: Clip): void {
    this.disposeLoaded();
    this.clip = clip;
    this.viewClipId = clip.id;
    this.desired = null;
    this.failedKey = null;
    this.el.dataset.clipId = clip.id;
    this.el.dataset.clipTake = String(clip.take);
    this.el.dataset.clipAnchorWall = String(clip.anchorWall);
    this.el.dataset.clipFrames = String(clip.frames.length);
    this.el.dataset.clipBytes = String(clip.encodedBytes);
    this.renderClipMeta();
    this.updateSaveEnabled();
    this.renderScrub();
  }

  private renderClipMeta(): void {
    const clip = this.clip;
    if (!clip) return;
    const first = clip.frames[0];
    const last = clip.frames[clip.frames.length - 1];
    this.clipMeta.textContent = '';
    const items: Array<[string, string]> = [
      ['片段', `第 ${clip.take} 次 · ${clip.id}`],
      ['零点(按键)', formatWall(clip.anchorWall)],
      ['帧号范围', `${formatFrameNo(first.frameNo)}–${formatFrameNo(last.frameNo)}`],
      ['帧数', String(clip.frames.length)],
      ['跨度', `${((last.t - first.t) / 1000).toFixed(2)} s`],
      ['来源', clip.source === 'demo' ? '内置演示' : '摄像头'],
      ['保存', `PNG 无损 · ${formatBytes(clip.encodedBytes)}`],
      ['解码上限', `${MAX_DECODED_BITMAPS} 张/栏`],
    ];
    for (const [k, v] of items) {
      const span = document.createElement('span');
      span.className = 'meta-item';
      const key = document.createElement('span');
      key.textContent = `${k} `;
      const val = document.createElement('code');
      val.textContent = v;
      span.append(key, val);
      this.clipMeta.appendChild(span);
    }
    this.clipMeta.dataset.clipId = clip.id;
  }

  // ---------------- 共用时间轴驱动的选帧渲染 ----------------

  setScrubRel(relMs: number): void {
    this.scrubRel = relMs;
    this.renderScrub();
  }

  renderScrub(): void {
    const clip = this.clip;
    if (!clip) {
      this.goBlank('本栏尚未留片：对准齿轮后点「留片」，留住当时缓存里的最近 3 秒', null);
      return;
    }
    if (this.viewClipId !== clip.id) {
      // 防御：任何情况下都不显示属于旧片段的解码结果。
      this.disposeLoaded();
      this.viewClipId = clip.id;
    }

    const targetT = clip.anchorT + this.scrubRel;
    const frame = latestFrameAtOrBefore(clip.frames, targetT);

    if (!frame) {
      const firstRel = clip.frames[0].t - clip.anchorT;
      this.goBlank('时间轴所选时刻早于本片段首帧，按约定留空', {
        reason: `所选 ${formatRelMs(this.scrubRel)} ＜ 首帧相对 ${formatRelMs(firstRel)}`,
      });
      return;
    }

    this.hideBlank();
    this.compareWrap.classList.remove('is-blank');
    this.applySelection(clip, frame);
  }

  /** 选中帧：元数据徽章立即更新；像素只允许来自当前片段、当前选帧的解码结果。 */
  private applySelection(clip: Clip, frame: PackedFrame): void {
    const rel = frame.t - clip.anchorT;
    this.relBadge.textContent = `相对 ${formatRelMs(rel)}`;
    this.relBadge.classList.remove('is-empty');
    this.relBadge.dataset.relMs = String(Math.round(rel));
    this.frameBadge.textContent = `帧号 ${formatFrameNo(frame.frameNo)}`;
    this.frameBadge.dataset.frameNo = String(frame.frameNo);
    this.wallBadge.textContent = `拍摄 ${formatWall(frame.wall)}`;
    this.el.dataset.scrubBlank = 'false';
    this.el.dataset.shownFrameNo = String(frame.frameNo);
    this.el.dataset.shownRelMs = String(Math.round(rel));
    this.el.dataset.shownWall = String(frame.wall);

    const key = `${clip.id}:${frame.frameNo}`;
    if (this.failedKey === key) {
      this.desired = null;
      this.showDecodeFailure(frame);
      return;
    }

    this.desired = { clipId: clip.id, frame };
    const cached = this.loaded.get(frame.frameNo);
    if (cached) {
      this.drawDecoded(cached);
      this.hideLoading();
      this.el.dataset.loading = 'false';
      return;
    }

    // 选中帧没有解码结果：立即清掉旧画面（旧结果不属于当前选帧），按需显示加载提示并排队解码。
    this.compareCtx.clearRect(0, 0, this.compareCanvas.width, this.compareCanvas.height);
    delete this.el.dataset.shownSig;
    delete this.el.dataset.sigMatch;
    this.showLoading();
    void this.pumpDecode();
  }

  private pumpDecode(): void {
    if (this.decoding) return;
    const clip = this.clip;
    const desired = this.desired;
    if (!clip || !desired || desired.clipId !== clip.id) return;
    if (this.viewClipId !== clip.id) return;
    const cached = this.loaded.get(desired.frame.frameNo);
    if (cached) {
      this.drawDecoded(cached);
      this.hideLoading();
      return;
    }
    const key = `${clip.id}:${desired.frame.frameNo}`;
    if (this.failedKey === key) return;

    this.decoding = true;
    const epoch = this.decodeEpoch;
    const frame = desired.frame;
    const clipId = clip.id;
    const cfg = getPlaybackConfig();
    void (async () => {
      try {
        if (cfg.decodeDelayMs > 0) await sleep(cfg.decodeDelayMs);
        // 解码完成后再腾位：保证任一时刻实际持有的解码位图 ≤ 2 张。
        while (this.loaded.size >= MAX_DECODED_BITMAPS) {
          const oldestKey = this.loaded.keys().next().value as number | undefined;
          if (oldestKey === undefined) break;
          const old = this.loaded.get(oldestKey)!;
          this.loaded.delete(oldestKey);
          old.bitmap.close();
        }
        const bitmap = await decodePackedFrame(clip.pack, frame.offset, frame.byteLength);
        const stillWanted =
          epoch === this.decodeEpoch &&
          this.clip?.id === clipId &&
          this.desired?.clipId === clipId &&
          this.desired?.frame.frameNo === frame.frameNo;
        if (!stillWanted) {
          bitmap.close(); // 拖轴/换片已切走：丢弃过期解码结果
        } else {
          this.loaded.set(frame.frameNo, { bitmap, frame });
          while (this.loaded.size > MAX_DECODED_BITMAPS) {
            const oldestKey = this.loaded.keys().next().value as number | undefined;
            if (oldestKey === undefined) break;
            const old = this.loaded.get(oldestKey)!;
            this.loaded.delete(oldestKey);
            old.bitmap.close();
          }
          this.drawDecoded({ bitmap, frame });
          this.hideLoading();
        }
      } catch (err) {
        if (epoch === this.decodeEpoch) {
          this.failedKey = `${clipId}:${frame.frameNo}`;
          this.hideLoading();
          this.showDecodeFailure(frame, err instanceof Error ? err.message : String(err));
        }
      } finally {
        this.decoding = false;
        this.updateHeldBadge();
        // 解码期间拖到了别的帧：继续追最新选中帧（即使本次结果已过期）。
        const latest = this.desired;
        if (
          latest &&
          this.clip?.id === latest.clipId &&
          !this.loaded.has(latest.frame.frameNo) &&
          this.failedKey !== `${latest.clipId}:${latest.frame.frameNo}`
        ) {
          this.pumpDecode();
        }
      }
    })();
  }

  private drawDecoded(loaded: LoadedFrame): void {
    const { bitmap, frame } = loaded;
    const w = this.compareCanvas.width;
    const h = this.compareCanvas.height;
    this.compareCtx.imageSmoothingEnabled = true;
    this.compareCtx.clearRect(0, 0, w, h);
    this.compareCtx.drawImage(bitmap, 0, 0, w, h);
    // 像素自检：与压缩前从原帧采样的签名核对。
    const sig = signatureOfCanvas(this.compareCanvas);
    this.el.dataset.shownSig = sig;
    this.el.dataset.packedSig = frame.sig;
    const match = sig === frame.sig;
    this.el.dataset.sigMatch = String(match);
    if (!match) {
      console.warn(`[gear-compare] 解码像素与压缩前不一致（帧 ${frame.frameNo}）`);
    }
    this.updateHeldBadge();
  }

  private showDecodeFailure(frame: PackedFrame, detail?: string): void {
    const reason = detail ? `帧 ${formatFrameNo(frame.frameNo)} 解码失败：${detail}` : `帧 ${formatFrameNo(frame.frameNo)} 解码失败`;
    this.showBlank('所选帧无法解码；可拖到其他帧重试', { reason });
    this.el.dataset.decodeError = reason;
    this.desired = null;
  }

  private updateHeldBadge(): void {
    const held = this.loaded.size;
    this.heldBadge.textContent = `解码位图 ${held}/${MAX_DECODED_BITMAPS}`;
    this.heldBadge.dataset.held = String(held);
    this.el.dataset.decodedHeld = String(held);
    this.heldBadge.classList.toggle('is-empty', held === 0);
  }

  private disposeLoaded(): void {
    this.decodeEpoch += 1;
    for (const { bitmap } of this.loaded.values()) {
      try {
        bitmap.close();
      } catch {
        /* ignore */
      }
    }
    this.loaded.clear();
    this.desired = null;
    this.updateHeldBadge();
  }

  private showLoading(): void {
    this.loadBox.hidden = false;
    this.loadText.textContent = this.desired
      ? `正在解码 ${formatFrameNo(this.desired.frame.frameNo)}…`
      : '正在解码所选帧…';
    this.el.dataset.loading = 'true';
  }

  private hideLoading(): void {
    this.loadBox.hidden = true;
    this.el.dataset.loading = 'false';
  }

  private goBlank(text: string, detail: { reason: string } | null): void {
    this.desired = null;
    this.decodeEpoch += 1;
    this.compareCtx.clearRect(0, 0, this.compareCanvas.width, this.compareCanvas.height);
    this.hideLoading();
    this.showBlank(text, detail);
    this.setBadgesEmpty();
    this.el.dataset.scrubBlank = 'true';
    delete this.el.dataset.shownFrameNo;
    delete this.el.dataset.shownRelMs;
    delete this.el.dataset.shownSig;
    delete this.el.dataset.packedSig;
    delete this.el.dataset.sigMatch;
  }

  private showBlank(text: string, detail: { reason: string } | null): void {
    this.blankBox.hidden = false;
    this.compareWrap.classList.add('is-blank');
    this.blankText.textContent = text;
    if (detail) {
      this.blankReason.textContent = detail.reason;
      this.blankReason.hidden = false;
    } else {
      this.blankReason.textContent = '';
      this.blankReason.hidden = true;
    }
  }

  private hideBlank(): void {
    this.blankBox.hidden = true;
    this.blankReason.hidden = true;
    this.compareWrap.classList.remove('is-blank');
  }

  private setBadgesEmpty(): void {
    this.relBadge.textContent = '相对 —';
    this.relBadge.classList.add('is-empty');
    this.relBadge.dataset.relMs = '';
    this.frameBadge.textContent = '帧号 —';
    this.frameBadge.dataset.frameNo = '';
    this.wallBadge.textContent = '拍摄时刻 —';
    delete this.el.dataset.shownFrameNo;
    delete this.el.dataset.shownRelMs;
  }
}
