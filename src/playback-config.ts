/**
 * 播放/压缩/解码的可调参数，仅用于实测与现场排查：
 *   ?compressDelay=800   每帧压缩前额外等待（放大“压缩中留片键暂停”观察窗）
 *   ?compressFail=2      本栏第 2 次留片时注入整段压缩失败
 *   ?decodeDelay=300     每次解码前额外等待（放大“加载中”提示）
 * 生产环境默认全部为 0，不改变行为。
 */
export interface PlaybackConfig {
  compressDelayMs: number;
  compressFailAt: number;
  decodeDelayMs: number;
}

let cached: PlaybackConfig | null = null;

function num(params: URLSearchParams, key: string): number {
  const raw = params.get(key);
  if (!raw) return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function getPlaybackConfig(): PlaybackConfig {
  if (cached) return cached;
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(window.location.search);
  } catch {
    params = new URLSearchParams();
  }
  cached = {
    compressDelayMs: num(params, 'compressDelay'),
    compressFailAt: Math.floor(num(params, 'compressFail')),
    decodeDelayMs: num(params, 'decodeDelay'),
  };
  return cached;
}
