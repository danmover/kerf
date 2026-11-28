// Fixes tried before they are offered (src/core/fixTrials.ts): each change a finding suggests is made to a copy of the
// design and the copy is checked as the app checks it; only a change that clears the finding and makes nothing else
// fail or warn is offered.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fullCheck } from "./helpers/fullcheck";
import { judgeTrial, tryFixes } from "../src/core/fixTrials";
import type { CheckItem } from "../src/core/checks";

const corpus = (p: string) => readFileSync(`tests/corpus/${p}`, "utf8");

async function tryOn(file: string, pick: RegExp) {
  const src = corpus(file);
  const r = await fullCheck(src);
  const item = r.report.items.find((i) => (i.status === "fail" || i.status === "warn") && pick.test(`${i.id} ${i.title}`));
  expect(item, `a finding matching ${pick}`).toBeTruthy();
  const tried = item!.tryFix?.length ? await tryFixes(item!, { src, model: r.model, items: r.report.items }, (s) => fullCheck(s), () => true) : [];
  return { src, item: item!, tried: tried ?? [] };
}

describe("fixes tried before they are offered", () => {
  it("a screw that bottoms out is offered the longest stocked length that fits, checked", async () => {
    const { src, tried } = await tryOn("fasteners/bad-screw-bottoms-out.kerf", /bottoms out/);
    const ok = tried.find((t) => t.ok);
    expect(ok, JSON.stringify(tried.map((t) => [t.title, t.left?.title, t.added.map((a) => a.title)]))).toBeTruthy();
    expect(ok!.title).toMatch(/^Use M4×\d+ instead of M4×20 for screw$/);
    expect(ok!.src).not.toBe(src);
    // the change itself: the length in the screw's call and nothing else
    const len = /Use M4×(\d+)/.exec(ok!.title)![1];
    expect(ok!.src).toBe(src.replace("lib.screw(M4, 20)", `lib.screw(M4, ${len})`));
    const again = await fullCheck(ok!.src);
    expect(again.report.items.filter((i) => i.status === "fail")).toEqual([]);
  }, 180_000);

  it("a nut turned in its hex pocket is offered the pocket turned to its flats", async () => {
    const { src, tried } = await tryOn("overlap/bad-nut-corner-on-in-pocket.kerf", /turned/);
    const ok = tried.find((t) => t.ok);
    expect(ok, JSON.stringify(tried.map((t) => [t.title, t.left?.title, t.added.map((a) => a.title)]))).toBeTruthy();
    expect(ok!.title).toBe("Turn the hex pocket in base 30°");
    expect(ok!.src).toBe(src.replace("ngon(6, af: 5.8)", "ngon(6, af: 5.8, rot: 30)"));
  }, 180_000);

  it("a bracket drawn into the plate it stands on is offered a move up onto it", async () => {
    const { tried } = await tryOn("overlap/bad-bracket-sunk-into-base.kerf", /bracket|base/);
    const ok = tried.find((t) => t.ok);
    expect(ok, JSON.stringify(tried.map((t) => [t.title, t.left?.title, t.added.map((a) => a.title)]))).toBeTruthy();
    expect(ok!.title).toMatch(/^Move bracket 1(\.0\d)? mm up$/);
    // not held up while drawn into the base, it only rests on it once moved onto it: the same trouble, still told
    expect(ok!.shows.map((i) => i.title)).toEqual(["bracket only rests on base"]);
    expect(ok!.cleared.map((i) => i.id)).toEqual([]);
  }, 180_000);

  it("a board drawn into its standoffs is moved up onto them, further than the overlap is thick", async () => {
    const { tried } = await tryOn("overlap/bad-board-on-short-standoffs.kerf", /standoff|posts|board/);
    const ok = tried.find((t) => t.ok);
    expect(ok, JSON.stringify(tried.map((t) => [t.title, t.left?.title, t.added.map((a) => a.title)]))).toBeTruthy();
    expect(ok!.title).toMatch(/^Move PCB 70×50 2(\.0\d)? mm up$/);
  }, 180_000);

  it("a shaft through a plate with no hole is not offered a move: it wants a hole", async () => {
    const { item } = await tryOn("overlap/bad-shaft-without-hole.kerf", /shaft|plate/);
    expect(item.tryFix ?? []).toEqual([]);
  }, 120_000);

  it("a change that clears the finding but brings another is not a fix", () => {
    const f = (id: string, status: CheckItem["status"], also?: string[]): CheckItem => ({ id, category: "interference", status, title: id, detail: "", basis: "geometry", ...(also ? { also } : {}) });
    const target = { ...f("int:a|b", "fail"), parts: ["a", "b"] };
    const before = [target, f("int:c|d", "warn"), f("held:float:e", "pass")];
    // cleared, nothing new: a fix
    expect(judgeTrial(target, before, [f("int:c|d", "warn")]).ok).toBe(true);
    // cleared, but e now floats: not a fix
    const r = judgeTrial(target, before, [f("int:c|d", "warn"), { ...f("held:float:e", "fail"), category: "assembly" }]);
    expect(r.ok).toBe(false);
    expect(r.added.map((i) => i.id)).toEqual(["held:float:e"]);
    // a warning that turns into a failure is worse
    expect(judgeTrial(target, before, [f("int:c|d", "fail")]).added.map((i) => i.id)).toEqual(["int:c|d"]);
    // the same finding grouped under another copy's id is not new
    expect(judgeTrial(target, [target, f("int:c|d", "warn", ["int:x|y"])], [f("int:x|y", "warn", ["int:c|d"])]).ok).toBe(true);
    // still there
    expect(judgeTrial(target, before, [f("int:a|b", "warn")]).left?.id).toBe("int:a|b");
    // what else it clears
    expect(judgeTrial(target, before, []).cleared.map((i) => i.id)).toEqual(["int:c|d"]);
    // a warning about only its own two parts it hid is told, not held against it; one about another part is
    const rests = { ...f("held:rests:a", "warn"), category: "assembly" as const, parts: ["a", "b"] };
    const r2 = judgeTrial(target, before, [rests]);
    expect([r2.ok, r2.shows.map((i) => i.id)]).toEqual([true, ["held:rests:a"]]);
    expect(judgeTrial(target, before, [{ ...rests, parts: ["a", "e"] }]).ok).toBe(false);
    // the same trouble with the same parts in other words is not new: e falls before, only rests after
    const falls = { ...f("held:falls:e", "fail"), category: "assembly" as const, parts: ["e", "g"] };
    const r3 = judgeTrial(target, [target, falls], [{ ...f("held:rests:e", "fail"), category: "assembly", parts: ["g", "e"] }]);
    expect([r3.ok, r3.shows.map((i) => i.id), r3.cleared]).toEqual([true, ["held:rests:e"], []]);
    // but not when it gets worse
    expect(judgeTrial(target, [target, { ...falls, status: "warn" }], [{ ...f("held:rests:e", "fail"), category: "assembly", parts: ["e", "g"] }]).ok).toBe(false);
    // findings the trial does not work out (wiring, simulations) are neither new nor cleared
    expect(judgeTrial(target, [target, { ...f("wiring:x", "warn"), category: "electrical" }], []).cleared).toEqual([]);
  });
});
