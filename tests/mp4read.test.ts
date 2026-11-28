import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { buildMp4, type Mp4Sample } from "../src/film/mp4";
import { readMp4Video } from "../src/film/mp4read";

// Reading an MP4's video track for the build film's outro: the bundled Kerf outro, and files from Kerf's own writer.

const join = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

describe("reading an MP4's video", () => {
  it("reads the bundled Kerf outro: H.264, 1920 × 1080, 8 s of 30 fps, no reordered frames", () => {
    const file = readFileSync(new URL("../src/film/assets/kerf-outro.mp4", import.meta.url));
    const buf = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength);
    const v = readMp4Video(buf);
    expect(v.codec).toMatch(/^avc1\.64/);
    expect([v.width, v.height]).toEqual([1920, 1080]);
    expect(v.frames).toHaveLength(240);
    const total = v.frames.reduce((s, f) => s + f.duration, 0) / v.timescale;
    expect(total).toBeCloseTo(8, 2);
    // decode order is display order (no B-frames), so frames can be drawn as they come out of the decoder
    expect(v.frames.every((f) => f.cts === f.dts)).toBe(true);
    expect(v.frames[0].key).toBe(true);
    expect(v.frames.filter((f) => f.key).length).toBeGreaterThanOrEqual(4);
    // every frame's bytes are inside the file and none overlap
    const sorted = [...v.frames].sort((a, b) => a.offset - b.offset);
    for (let i = 0; i < sorted.length; i++) {
      expect(sorted[i].offset + sorted[i].size).toBeLessThanOrEqual(buf.byteLength);
      if (i) expect(sorted[i].offset).toBeGreaterThanOrEqual(sorted[i - 1].offset + sorted[i - 1].size);
    }
    // the first frame is length-prefixed NAL units (avcC framing), the first one fitting inside it
    const first = new DataView(buf, v.frames[0].offset, v.frames[0].size);
    expect(first.getUint32(0)).toBeLessThan(v.frames[0].size);
    // the decoder's set-up is the avcC record itself
    expect(v.description[0]).toBe(1);
  });

  it("reads back what Kerf's own writer wrote: sizes, places, times and key frames", () => {
    const samples: Mp4Sample[] = Array.from({ length: 75 }, (_, i) => ({
      data: new Uint8Array(40 + ((i * 37) % 90)).fill(i & 0xff),
      pts: i * 1500,
      duration: 1500,
      key: i % 30 === 0,
    }));
    const config = new Uint8Array([1, 0x64, 0x00, 0x28, 0xff, 0xe1, 0x00, 0x04, 0x67, 0x64, 0x00, 0x28, 0x01, 0x00, 0x02, 0x68, 0xee]);
    const file = join(buildMp4({ codec: "avc", width: 1280, height: 720, timescale: 90000, config, codecString: "avc1.640028", samples }, null));
    const v = readMp4Video(file.buffer as ArrayBuffer);
    expect(v.codec).toBe("avc1.640028");
    expect([v.width, v.height, v.timescale]).toEqual([1280, 720, 90000]);
    expect(Array.from(v.description)).toEqual(Array.from(config));
    expect(v.frames).toHaveLength(samples.length);
    v.frames.forEach((f, i) => {
      expect(f.size).toBe(samples[i].data.length);
      expect(f.dts).toBe(i * 1500);
      expect(f.key).toBe(samples[i].key);
      // the bytes at that place are the sample's
      expect(Array.from(file.subarray(f.offset, f.offset + f.size))).toEqual(Array.from(samples[i].data));
    });
  });

  it("says what is wrong with a file it cannot read", () => {
    expect(() => readMp4Video(new Uint8Array([0, 0, 0, 8, 0x66, 0x72, 0x65, 0x65]).buffer)).toThrow(/no movie box/);
    expect(() => readMp4Video(new Uint8Array([0, 0, 0, 64, 0x6d, 0x6f, 0x6f, 0x76]).buffer)).toThrow(/runs past its end/);
  });
});
