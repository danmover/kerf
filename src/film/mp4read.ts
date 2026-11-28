// Reading an MP4's video track: where each frame's bytes are, its time, whether it starts a group of pictures, and
// the decoder's set-up (the avcC box) for WebCodecs. Enough for H.264 in the usual ISO layout (one or more chunks,
// 32- or 64-bit offsets, edit lists ignored); the build film uses it to play the Kerf outro into its clip.

export interface Mp4Frame {
  /** where its bytes are in the file, and how many */
  offset: number;
  size: number;
  /** decode and display times, in the track's timescale */
  dts: number;
  cts: number;
  duration: number;
  /** starts a group of pictures: decoding can begin here */
  key: boolean;
}

export interface Mp4Video {
  /** the WebCodecs codec string, e.g. avc1.64002a */
  codec: string;
  /** the avcC box's contents, the decoder's description */
  description: Uint8Array;
  width: number;
  height: number;
  /** ticks a second */
  timescale: number;
  frames: Mp4Frame[];
}

interface Box {
  type: string;
  /** where its contents start and end */
  start: number;
  end: number;
}

function boxes(v: DataView, from: number, to: number): Box[] {
  const out: Box[] = [];
  let at = from;
  while (at + 8 <= to) {
    let size = v.getUint32(at);
    const type = String.fromCharCode(v.getUint8(at + 4), v.getUint8(at + 5), v.getUint8(at + 6), v.getUint8(at + 7));
    let head = 8;
    if (size === 1) {
      if (at + 16 > to) break;
      size = Number(v.getBigUint64(at + 8));
      head = 16;
    } else if (size === 0) size = to - at;
    if (size < head || at + size > to) throw new Error(`The MP4's ${type} box runs past its end`);
    out.push({ type, start: at + head, end: at + size });
    at += size;
  }
  return out;
}

const child = (v: DataView, b: Box, type: string) => boxes(v, b.start, b.end).find((c) => c.type === type);

function need(b: Box | undefined, what: string): Box {
  if (!b) throw new Error(`The MP4 has no ${what}`);
  return b;
}

const hex = (n: number) => n.toString(16).padStart(2, "0");

/** The first video track of an MP4 file. */
export function readMp4Video(buf: ArrayBuffer): Mp4Video {
  const v = new DataView(buf);
  const moov = need(
    boxes(v, 0, buf.byteLength).find((b) => b.type === "moov"),
    "movie box",
  );
  for (const trak of boxes(v, moov.start, moov.end).filter((b) => b.type === "trak")) {
    const mdia = child(v, trak, "mdia");
    if (!mdia) continue;
    const hdlr = child(v, mdia, "hdlr");
    if (!hdlr || String.fromCharCode(...new Uint8Array(buf, hdlr.start + 8, 4)) !== "vide") continue;
    const mdhd = need(child(v, mdia, "mdhd"), "media header");
    const timescale = v.getUint8(mdhd.start) === 1 ? v.getUint32(mdhd.start + 20) : v.getUint32(mdhd.start + 12);
    const stbl = need(child(v, need(child(v, mdia, "minf"), "media information"), "stbl"), "sample table");
    const table = (t: string) => child(v, stbl, t);

    // the sample entry: its size and the decoder's set-up
    const stsd = need(table("stsd"), "sample description");
    const entry = boxes(v, stsd.start + 8, stsd.end)[0];
    if (!entry || (entry.type !== "avc1" && entry.type !== "avc3")) throw new Error(`The MP4's video is ${entry?.type ?? "missing"}, not H.264`);
    const width = v.getUint16(entry.start + 24);
    const height = v.getUint16(entry.start + 26);
    const avcC = need(
      boxes(v, entry.start + 78, entry.end).find((b) => b.type === "avcC"),
      "H.264 configuration",
    );
    const description = new Uint8Array(buf.slice(avcC.start, avcC.end));
    const codec = `${entry.type}.${hex(description[1])}${hex(description[2])}${hex(description[3])}`;

    // sizes
    const stsz = need(table("stsz"), "sample sizes");
    const fixed = v.getUint32(stsz.start + 4);
    const count = v.getUint32(stsz.start + 8);
    const sizes = Array.from({ length: count }, (_, i) => (fixed ? fixed : v.getUint32(stsz.start + 12 + 4 * i)));

    // where each chunk starts, and how many samples each holds
    const stco = table("stco");
    const co64 = table("co64");
    const chunkBox = need(stco ?? co64, "chunk offsets");
    const nChunks = v.getUint32(chunkBox.start + 4);
    const chunkAt = Array.from({ length: nChunks }, (_, i) => (stco ? v.getUint32(chunkBox.start + 8 + 4 * i) : Number(v.getBigUint64(chunkBox.start + 8 + 8 * i))));
    const stsc = need(table("stsc"), "sample-to-chunk table");
    const runs = Array.from({ length: v.getUint32(stsc.start + 4) }, (_, i) => ({ first: v.getUint32(stsc.start + 8 + 12 * i), per: v.getUint32(stsc.start + 12 + 12 * i) }));
    const offsets: number[] = [];
    for (let r = 0; r < runs.length; r++) {
      const last = r + 1 < runs.length ? runs[r + 1].first - 1 : nChunks;
      for (let c = runs[r].first; c <= last; c++) {
        let at = chunkAt[c - 1];
        for (let k = 0; k < runs[r].per && offsets.length < count; k++) {
          offsets.push(at);
          at += sizes[offsets.length - 1];
        }
      }
    }
    if (offsets.length < count) throw new Error("The MP4's chunk table is short of samples");

    // times: decode durations, and display offsets when frames are reordered
    const stts = need(table("stts"), "sample times");
    const durations: number[] = [];
    for (let i = 0, n = v.getUint32(stts.start + 4); i < n; i++) {
      const k = v.getUint32(stts.start + 8 + 8 * i);
      const d = v.getUint32(stts.start + 12 + 8 * i);
      for (let j = 0; j < k && durations.length < count; j++) durations.push(d);
    }
    while (durations.length < count) durations.push(durations[durations.length - 1] ?? Math.round(timescale / 30));
    const ctts = table("ctts");
    const shift: number[] = [];
    if (ctts) {
      const signed = v.getUint8(ctts.start) === 1;
      for (let i = 0, n = v.getUint32(ctts.start + 4); i < n; i++) {
        const k = v.getUint32(ctts.start + 8 + 8 * i);
        const o = signed ? v.getInt32(ctts.start + 12 + 8 * i) : v.getUint32(ctts.start + 12 + 8 * i);
        for (let j = 0; j < k && shift.length < count; j++) shift.push(o);
      }
    }
    // every frame is a key frame when there is no sync table
    const stss = table("stss");
    const keys = stss ? new Set(Array.from({ length: v.getUint32(stss.start + 4) }, (_, i) => v.getUint32(stss.start + 8 + 4 * i) - 1)) : null;

    const frames: Mp4Frame[] = [];
    let dts = 0;
    for (let i = 0; i < count; i++) {
      if (offsets[i] + sizes[i] > buf.byteLength) throw new Error("The MP4 is cut short");
      frames.push({ offset: offsets[i], size: sizes[i], dts, cts: dts + (shift[i] ?? 0), duration: durations[i], key: keys ? keys.has(i) : true });
      dts += durations[i];
    }
    return { codec, description, width, height, timescale, frames };
  }
  throw new Error("The MP4 has no video track");
}
