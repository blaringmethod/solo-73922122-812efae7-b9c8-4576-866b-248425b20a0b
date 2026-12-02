/** 一帧的元数据（不含像素）。留片压缩后只保留这些字段与压缩包索引。 */
export interface FrameMeta {
  /** 该来源内从 0 开始的捕获序号 */
  seq: number;
  /** 演示画面上烧录的帧号（从 1 开始）；摄像头来源为捕获序号 + 1 */
  frameNo: number;
  /** 捕获时刻，performance.now() 单调时钟（ms），用于相对时间计算 */
  t: number;
  /** 捕获时刻，Date.now() 墙钟（ms），用于判断两段保留区间是否重叠 */
  wall: number;
  width: number;
  height: number;
  source: SourceKind;
}

/**
 * 一帧捕获画面。bitmap 归属于缓存或“正在压缩的批次”，
 * 淘汰 / 压缩完成 / 失败清理时由拥有者 close。
 */
export interface Frame extends FrameMeta {
  bitmap: ImageBitmap;
}

export type SourceKind = 'demo' | 'camera';

/** 压缩包里的一帧：元数据 + 该帧 PNG 字节在 pack Blob 中的位置。 */
export interface PackedFrame extends FrameMeta {
  /** 该帧 PNG 字节在 clip.pack 中的起始偏移 */
  offset: number;
  /** 该帧 PNG 字节长度 */
  byteLength: number;
  /** 压缩前与解码后共用的采样像素签名；用于核对“画面像素与原帧一致” */
  sig: string;
}

/**
 * 一次「留片」留住的片段：按键时刻为零点，frames 按 t 升序，全部不晚于 anchorT。
 * 帧像素以无损 PNG 字节保存在 pack Blob 里，回看选中某帧时才解码；
 * 片段不再长期占着整批 ImageBitmap。
 */
export interface Clip {
  id: string;
  /** 留片按键时刻（performance.now 时钟），即相对时间零点 */
  anchorT: number;
  /** 留片按键时刻（墙钟） */
  anchorWall: number;
  /** 留住的帧元数据（所有权已从缓存转移，按键后不再持有位图） */
  frames: PackedFrame[];
  /** 留片时使用的来源 */
  source: SourceKind;
  /** 留片序号（本栏第几次留片/换片，从 1 开始） */
  take: number;
  /** 无损压缩格式标记 */
  format: 'png-lossless';
  /** 全部帧 PNG 字节首尾相接组成的压缩包（按 offset/byteLength 切片解码） */
  pack: Blob;
  /** 压缩包总字节数 */
  encodedBytes: number;
  /** 整段压缩完成时刻（墙钟） */
  encodedWall: number;
}

export interface SourceStatus {
  kind: SourceKind;
  label: string;
  running: boolean;
  error: string | null;
  fps: number;
}

export type ColumnId = 'a' | 'b';
