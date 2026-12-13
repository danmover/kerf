// The look of the 3D view: the lighting sets, the person's own lighting on top of a set (app/lighting.ts: the sun at a
// time of day, the key light, lights of their own, brightness and shadows, background and floor, glow and corners),
// quality, photoreal, and the grid and edges drawn over it. Claude reads and sets the same lighting with set_lighting.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { lightPreview } from "./viewport/render/lightPreview";
import { Menu, Segmented } from "./common";
import { Icon } from "./icons";
import { LIGHTING, MAX_CASTERS, lightingPreset, lookPreset, type LightingPreset } from "./viewport/render/studio";
import { useSettings, updateSettings, type Settings } from "../app/settings";
import { useTheme } from "../app/theme";
import { LIGHT_KINDS, LOOK_DEFAULTS, MAX_OWN_LIGHTS, NEW_LIGHT, cleanLook, clockWords, isPlainLook, kelvinColor, midMonth, monthOf, sunPosition, sunTimes, type GroundChoice, type LookPrefs, type OwnLight } from "../app/lighting";

const QUALITY: { value: Settings["quality"]; label: string; note: string }[] = [
  { value: "draft", label: "Draft", note: "One pass per frame. Fastest on older laptops." },
  { value: "balanced", label: "Balanced", note: "Refines to soft shadows and clean edges a moment after you stop moving." },
  { value: "high", label: "High", note: "Four times the refinement and sharper shadow maps. Best for screenshots." },
];

const PHOTO_NOTE: Record<Settings["quality"], string> = {
  draft: "Traces real light bounces, reflections and soft shadows once the view is still. Draft stops at 96 samples at half resolution.",
  balanced: "Traces real light bounces, reflections, glass and soft shadows once the view is still, refining up to 512 samples.",
  high: "Traces real light bounces, reflections, glass and soft shadows once the view is still, refining up to 2048 samples with 8 bounces.",
};

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
/** Moments of the day for one click, as local sun time: sunrise, golden hour and sunset as they fall in that month at that latitude. */
function moments(day: number, latitude: number): { label: string; time: number }[] {
  const t = sunTimes(day, latitude);
  return [
    { label: "Sunrise", time: t.sunrise },
    { label: "Morning", time: 9.5 },
    { label: "Noon", time: 12 },
    { label: "Afternoon", time: 15 },
    { label: "Golden hour", time: t.golden },
    { label: "Sunset", time: t.sunset },
  ];
}
/** Colours of light for one click, kelvin (0: the set's own). */
const KELVINS: { k: number; label: string }[] = [
  { k: 0, label: "Set's own" },
  { k: 2700, label: "Warm" },
  { k: 4000, label: "Neutral" },
  { k: 5600, label: "Daylight" },
  { k: 8000, label: "Cool" },
];
const GROUND_CHOICES: { value: GroundChoice; label: string }[] = [
  { value: "set", label: "Set's" },
  { value: "none", label: "None" },
  { value: "wood", label: "Wood" },
  { value: "concrete", label: "Concrete" },
  { value: "pavement", label: "Pavement" },
];
const KELVIN_TRACK = `linear-gradient(90deg, ${[1800, 2700, 4000, 5600, 7000, 9000, 12000].map((k, i) => `${kelvinColor(k)} ${((i / 6) * 100).toFixed(0)}%`).join(", ")})`;

const chip = (l: LightingPreset) => `radial-gradient(60px 40px at 50% 30%, ${l.backdrop.glow}55, transparent 70%), linear-gradient(180deg, ${l.backdrop.top}, ${l.backdrop.bottom})`;
function LightTile({ preset, angle }: { preset: LightingPreset; angle: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  // Update only when the rig changes. Let the viewport have priority on a drag.
  const key = preset.id + "|" + preset.exposure;
  useEffect(() => {
    const id = window.setTimeout(() => {
      const c = ref.current;
      const ctx = c?.getContext("2d");
      if (!ctx || !c) return;
      const picture = ctx.createImageData(c.width, c.height);
      picture.data.set(lightPreview(preset, angle, c.width, c.height));
      ctx.putImageData(picture, 0, 0);
    }, 75);
    return () => window.clearTimeout(id);
  }, [key, angle]);
  return (
    <span className="light-chip" style={{ background: chip(preset) }}>
      <span className="light-floor" />
      <canvas ref={ref} width={144} height={80} aria-hidden="true" />
    </span>
  );
}

const sign = (v: number, digits = 1) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(digits)}`;
const times = (v: number) => `×${v.toFixed(v < 1 ? 2 : 1)}`;
const latitudeWords = (lat: number) => (lat === 0 ? "0°" : `${Math.abs(Math.round(lat))}° ${lat > 0 ? "N" : "S"}`);
const kelvinWords = (k: number) => (k ? `${Math.round(k / 100) * 100} K` : "Set's own");
/** Where an own light stands, in words. */
const lightWords = (o: OwnLight) => {
  const a = ((o.around % 360) + 360) % 360;
  const side = a < 23 || a >= 338 ? "front" : a < 68 ? "front right" : a < 113 ? "right" : a < 158 ? "back right" : a < 203 ? "back" : a < 248 ? "back left" : a < 293 ? "left" : "front left";
  return `${side}, ${Math.round(o.up)}° up`;
};

/** Change the person's look and keep it. */
const setLook = (look: LookPrefs, patch: Partial<LookPrefs>) => updateSettings({ look: cleanLook({ ...look, ...patch }) });

function Slider({ label, value, min, max, step, show, onChange, help, track }: { label: string; value: number; min: number; max: number; step: number; show: string; onChange: (v: number) => void; help?: string; track?: string }) {
  const p = ((value - min) / (max - min)) * 100;
  return (
    <label className="look-row" data-tip={help}>
      <span className="look-label">{label}</span>
      <input
        className={`slider ${track ? "tracked" : ""}`}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        aria-label={label}
        aria-valuetext={show}
        style={{ ["--p" as string]: `${Math.min(100, Math.max(0, p))}%`, ...(track ? { background: track } : {}) }}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      <span className="look-value mono">{show}</span>
    </label>
  );
}

function Section({ title, open, onToggle, badge, children }: { title: string; open: boolean; onToggle: () => void; badge?: string; children: ReactNode }) {
  return (
    <div className={`look-sec ${open ? "open" : ""}`}>
      <button className="look-sec-head" aria-expanded={open} onClick={onToggle}>
        <Icon.Chevron size={12} className="look-chev" />
        <span className="grow">{title}</span>
        {badge && <span className="look-badge">{badge}</span>}
      </button>
      {open && <div className="look-sec-body">{children}</div>}
    </div>
  );
}

function Chips<T extends string | number>({ value, options, onChange, label }: { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; label: string }) {
  return (
    <div className="look-chips" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button key={String(o.value)} role="radio" aria-checked={value === o.value} className={`look-chip ${value === o.value ? "on" : ""}`} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** One light of the person's own: where it is and how it looks, opened to change it. */
function OwnLightRow({ light, n, open, onOpen, onChange, onRemove, shadowed }: { light: OwnLight; n: number; open: boolean; onOpen: () => void; onChange: (o: OwnLight) => void; onRemove: () => void; shadowed: boolean }) {
  const set = (patch: Partial<OwnLight>) => onChange({ ...light, ...patch });
  return (
    <div className={`own-light ${open ? "open" : ""}`}>
      <div className="own-light-head">
        <button className="own-light-name" aria-expanded={open} onClick={onOpen}>
          <span className="own-swatch" style={{ background: kelvinColor(light.kelvin) }} />
          <span className="grow">
            Light {n} <span className="dim">{lightWords(light)}</span>
          </span>
        </button>
        <button className="icon-btn sm" aria-label={`Remove light ${n}`} data-tip="Remove" onClick={onRemove}>
          <Icon.X size={13} />
        </button>
      </div>
      {open && (
        <div className="own-light-body">
          <Slider label="Round" value={light.around} min={0} max={359} step={1} show={`${Math.round(light.around)}°`} onChange={(around) => set({ around })} help="Degrees round from the front, towards the right side: 90 is the right, 180 behind" />
          <Slider label="Up" value={light.up} min={-10} max={90} step={1} show={`${Math.round(light.up)}°`} onChange={(up) => set({ up })} help="Degrees up from the floor: 90 is straight overhead" />
          <Slider label="Strength" value={light.strength} min={0} max={4} step={0.05} show={times(light.strength)} onChange={(strength) => set({ strength })} help="As a share of the set's key light" />
          <Slider label="Size" value={light.size} min={1} max={90} step={1} show={`${Math.round(light.size)}°`} onChange={(size) => set({ size })} help="How big it looks from the model: bigger is softer light and softer shadows" />
          <Slider label="Colour" value={light.kelvin} min={1800} max={12000} step={100} show={kelvinWords(light.kelvin)} onChange={(kelvin) => set({ kelvin })} track={KELVIN_TRACK} help="Colour temperature: warm lamps low, daylight 5600, cool sky high" />
          <button role="switch" aria-checked={light.shadows} className={`photo-switch ${light.shadows ? "on" : ""}`} onClick={() => set({ shadows: !light.shadows })}>
            <span className="grow">Casts shadows</span>
            <span className={`toggle ${light.shadows ? "on" : ""}`} />
          </button>
          {light.shadows && !shadowed && <div className="light-note">This set's own lights already cast as many shadows as the view draws: this one lights without a shadow.</div>}
        </div>
      )}
    </div>
  );
}

/** The person's own lighting on top of the set: sun, key light, own lights, brightness and shadows, background and floor. */
export function LookControls({ look, preset }: { look: LookPrefs; preset: LightingPreset }) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [lightOpen, setLightOpen] = useState(-1);
  const toggle = (k: string) => setOpen((o) => ({ ...o, [k]: !o[k] }));
  const set = (patch: Partial<LookPrefs>) => setLook(look, patch);
  const sun = sunPosition(look.sun.time, look.sun.day, look.sun.latitude);
  const sunOn = !!preset.sun && look.sun.on;
  const dayTimes = moments(look.sun.day, look.sun.latitude);
  // shadow lights to spare once the set's own are counted: the first of the person's shadow lights take them
  const spare = MAX_CASTERS - (preset.casters?.length ?? 0);
  let shadowsLeft = spare;
  const shadowed = look.lights.map((o) => (o.shadows && o.up >= 5 && shadowsLeft > 0 ? (shadowsLeft--, true) : false));
  const addLight = (o: OwnLight) => {
    if (look.lights.length >= MAX_OWN_LIGHTS) return;
    set({ lights: [...look.lights, o] });
    setLightOpen(look.lights.length);
  };
  return (
    <div className="look-controls">
      {preset.sun && (
        <Section title="Sun" open={!!open.sun} onToggle={() => toggle("sun")} badge={sunOn ? clockWords(look.sun.time) : undefined}>
          <button
            role="switch"
            aria-checked={look.sun.on}
            className={`photo-switch ${look.sun.on ? "on" : ""}`}
            onClick={() => set({ sun: { ...look.sun, on: !look.sun.on, ...(!look.sun.on && preset.golden ? { time: sunTimes(look.sun.day, look.sun.latitude).golden } : {}) } })}
          >
            <Icon.Sun size={15} />
            <span className="grow">Sun where it is at a time of day</span>
            <span className={`toggle ${look.sun.on ? "on" : ""}`} />
          </button>
          {look.sun.on && (
            <>
              <Chips label="Time of day" value={dayTimes.find((t) => t.time === look.sun.time)?.time ?? -1} options={dayTimes.map((t) => ({ value: t.time, label: t.label }))} onChange={(time) => set({ sun: { ...look.sun, time } })} />
              <Slider label="Time" value={look.sun.time} min={4} max={21} step={0.25} show={clockWords(look.sun.time)} onChange={(time) => set({ sun: { ...look.sun, time } })} help="Local sun time: 12:00 is when the sun is highest" />
              <Slider label="Month" value={monthOf(look.sun.day)} min={1} max={12} step={1} show={MONTHS[monthOf(look.sun.day) - 1].slice(0, 3)} onChange={(m) => set({ sun: { ...look.sun, day: midMonth(m) } })} help="The time of year: the sun stands higher in summer" />
              <Slider label="Latitude" value={look.sun.latitude} min={-66} max={66} step={1} show={latitudeWords(look.sun.latitude)} onChange={(latitude) => set({ sun: { ...look.sun, latitude } })} help="How far north or south of the equator: Melbourne is 38° S, London 51° N" />
              <div className="light-note">
                {sun.height > 0 ? `The sun is ${Math.round(sun.height)}° up, ${compass(sun.bearing)}.` : "The sun has set: only the sky lights the model."} The model's front faces south; turn the light to face it another way.
              </div>
            </>
          )}
        </Section>
      )}
      <Section title={sunOn ? "Sunlight" : "Key light"} open={!!open.key} onToggle={() => toggle("key")} badge={look.keyHeight !== null || look.keyStrength !== 1 || look.keySoftness !== 1 || look.keyKelvin ? "changed" : undefined}>
        {!sunOn && (
          <Slider label="Height" value={look.keyHeight ?? preset.key.el} min={3} max={89} step={1} show={look.keyHeight === null ? `${Math.round(preset.key.el)}°` : `${look.keyHeight}°`} onChange={(keyHeight) => set({ keyHeight })} help="How high the main light stands: low throws long shadows, high short ones" />
        )}
        <Slider label="Strength" value={look.keyStrength} min={0} max={3} step={0.05} show={times(look.keyStrength)} onChange={(keyStrength) => set({ keyStrength })} />
        <Slider label="Softness" value={Math.log2(look.keySoftness)} min={-2.3} max={2.3} step={0.05} show={times(look.keySoftness)} onChange={(v) => set({ keySoftness: +(2 ** v).toFixed(2) })} help="How big the light is: bigger gives softer shadow edges and broader highlights" />
        <Chips label="Colour" value={KELVINS.some((k) => k.k === look.keyKelvin) ? look.keyKelvin : -1} options={KELVINS.map((k) => ({ value: k.k, label: k.label }))} onChange={(keyKelvin) => set({ keyKelvin })} />
        {look.keyKelvin > 0 && <Slider label="Colour" value={look.keyKelvin} min={1800} max={12000} step={100} show={kelvinWords(look.keyKelvin)} onChange={(keyKelvin) => set({ keyKelvin })} track={KELVIN_TRACK} />}
      </Section>
      <Section title="Your lights" open={!!open.lights} onToggle={() => toggle("lights")} badge={look.lights.length ? `${look.lights.length} of ${MAX_OWN_LIGHTS}` : undefined}>
        {look.lights.map((o, i) => (
          <OwnLightRow
            key={i}
            n={i + 1}
            light={o}
            open={lightOpen === i}
            shadowed={shadowed[i]}
            onOpen={() => setLightOpen(lightOpen === i ? -1 : i)}
            onChange={(next) => set({ lights: look.lights.map((x, j) => (j === i ? next : x)) })}
            onRemove={() => {
              set({ lights: look.lights.filter((_, j) => j !== i) });
              setLightOpen(-1);
            }}
          />
        ))}
        {look.lights.length < MAX_OWN_LIGHTS ? (
          <div className="look-chips" aria-label="Add a light">
            {LIGHT_KINDS.map((k) => (
              <button key={k.id} className="look-chip add" onClick={() => addLight(k.light)} data-tip={`Add a ${k.label.toLowerCase()} light`}>
                <Icon.Plus size={11} /> {k.label}
              </button>
            ))}
            <button className="look-chip add" onClick={() => addLight(NEW_LIGHT)} data-tip="Add a light and place it yourself">
              <Icon.Plus size={11} /> Other
            </button>
          </div>
        ) : (
          <div className="light-note">{MAX_OWN_LIGHTS} lights is as many as the view lights with.</div>
        )}
        {!look.lights.length && <div className="light-note">Softboxes of your own round the model: a fill to open up shadows, a rim to draw its edge, a light from above, a spot.</div>}
      </Section>
      <Section title="Fill and shadows" open={!!open.bright} onToggle={() => toggle("bright")} badge={look.fill !== 1 || look.shadows !== 1 ? "changed" : undefined}>
        <Slider label="All round" value={look.fill} min={0} max={3} step={0.05} show={times(look.fill)} onChange={(fill) => set({ fill })} help="Light from all round: the sky and the set's other softboxes. Less of it gives deeper shadows and darker reflections" />
        <Slider label="Shadows" value={look.shadows} min={0} max={1.6} step={0.05} show={look.shadows === 0 ? "none" : times(look.shadows)} onChange={(shadows) => set({ shadows })} help="How dark the shadows fall: none, lighter, or deeper on the floor" />
      </Section>
      <Section title="Background and floor" open={!!open.bg} onToggle={() => toggle("bg")} badge={look.background.kind !== "set" || look.ground !== "set" ? "changed" : undefined}>
        <Chips
          label="Background"
          value={look.background.kind}
          options={[
            { value: "set", label: "Set's" },
            { value: "plain", label: "Plain" },
            { value: "gradient", label: "Gradient" },
          ]}
          onChange={(kind) => set({ background: { ...look.background, kind } })}
        />
        {look.background.kind !== "set" && (
          <div className="look-colours">
            <label className="look-colour">
              <input type="color" value={look.background.top} aria-label={look.background.kind === "plain" ? "Background colour" : "Top colour"} onChange={(e) => set({ background: { ...look.background, top: e.target.value } })} />
              <span>{look.background.kind === "plain" ? "Colour" : "Top"}</span>
            </label>
            {look.background.kind === "gradient" && (
              <label className="look-colour">
                <input type="color" value={look.background.bottom} aria-label="Bottom colour" onChange={(e) => set({ background: { ...look.background, bottom: e.target.value } })} />
                <span>Bottom</span>
              </label>
            )}
            <div className="look-chips">
              {[
                ["#ffffff", "#e9ecf1", "White"],
                ["#1d222c", "#090b0f", "Dark"],
                ["#f3efe8", "#d9d0c2", "Paper"],
                ["#0d1b2e", "#04070c", "Navy"],
              ].map(([top, bottom, label]) => (
                <button key={label} className="look-chip" onClick={() => set({ background: { ...look.background, top, bottom } })}>
                  <span className="own-swatch" style={{ background: `linear-gradient(${top}, ${bottom})` }} />
                  {label}
                </button>
              ))}
            </div>
          </div>
        )}
        <div className="look-sub">Floor</div>
        <Chips label="Floor" value={look.ground} options={GROUND_CHOICES} onChange={(ground) => set({ ground })} />
      </Section>
      <Section title="Glow and corners" open={!!open.glow} onToggle={() => toggle("glow")} badge={look.bloom !== 1 || look.vignette !== 1 ? "changed" : undefined}>
        <Slider label="Glow" value={look.bloom} min={0} max={3} step={0.05} show={times(look.bloom)} onChange={(bloom) => set({ bloom })} help="The soft glow round bright highlights" />
        <Slider label="Corners" value={look.vignette} min={0} max={3} step={0.05} show={times(look.vignette)} onChange={(vignette) => set({ vignette })} help="How much the corners of the view darken" />
      </Section>
    </div>
  );
}

/** A bearing from north in words: "in the south-east". */
function compass(bearing: number): string {
  const names = ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"];
  return `in the ${names[Math.round(bearing / 45) % 8]}`;
}

/** The look of the 3D view: lighting, quality, photoreal, and the grid and edges drawn over it. */
/** `trigger` puts the menu on another button (the bar's own). */
export function LightingMenu({ photoLook = false, trigger }: { photoLook?: boolean; trigger?: (open: boolean, toggle: () => void) => ReactNode }) {
  const s = useSettings();
  // the tiles show each set as it looks in this theme
  const theme = useTheme();
  const sets = LIGHTING.map((l) => lightingPreset(l.id, theme));
  const cur = sets.find((l) => l.id === s.lighting) ?? sets[0];
  const plain = isPlainLook(s.look);
  const [page, setPage] = useState<"lighting" | "adjust" | "display">("lighting");
  const current = lookPreset(cur, s.look);
  return (
    <Menu
      width={372}
      trigger={
        trigger ??
        ((open, toggle) => (
          <button className={`icon-btn ${open ? "active" : ""}`} onClick={toggle} data-tip="Look: lighting, sun, your own lights, quality, grid and edges (L)" aria-label="Lighting, quality, grid and edges">
            <Icon.Sun />
          </button>
        ))
      }
    >
      {() => (
        <div className="lighting-menu">
          <div className="look-summary">
            <div>
              <strong>{cur.label}</strong>
              <span>{QUALITY.find(q => q.value === s.quality)?.label} · {sign(s.look.exposure)} EV</span>
            </div>
            <button className="look-photo" role="switch" aria-checked={s.photoreal}
              onClick={() => updateSettings({ photoreal: !s.photoreal })} data-tip={PHOTO_NOTE[s.quality]}>
              <Icon.Aperture size={15} /> Path trace <kbd>P</kbd>
            </button>
          </div>
          <div className="look-tabs">
            <Segmented id="vp-light-controls" value={page} options={[
              { value: "lighting", label: "Lighting" },
              { value: "adjust", label: "Adjust" },
              { value: "display", label: "Display" },
            ]} onChange={setPage} />
          </div>
          {page === "lighting" && <>
          <div className="light-grid" role="radiogroup" aria-label="Lighting">
            {sets.map((l) => {
              // each tile shows the set with the person's own lighting on it
              const shown = lookPreset(l, s.look);
              return (
                <button key={l.id} role="radio" aria-checked={s.lighting === l.id} className={`light-tile ${s.lighting === l.id ? "active" : ""}`} onClick={() => updateSettings({ lighting: l.id })} data-tip={l.note}>
                  <LightTile preset={shown} angle={s.lightAngle} />
                  <span className="light-name">{l.label}</span>
                </button>
              );
            })}
          </div>
          <div className="light-note">{cur.note}</div>
          </>}
          {page !== "display" && <div className="look-quick">
            <Slider label="Rotation" value={s.lightAngle} min={0} max={359} step={1} show={s.lightAngle + "°"}
              onChange={(lightAngle) => updateSettings({ lightAngle })} help="Hold Alt and drag in the viewport to rotate all lights" />
            <Slider label="Exposure" value={s.look.exposure} min={-2} max={2} step={0.05} show={sign(s.look.exposure, 2) + " EV"}
              onChange={(exposure) => setLook(s.look, { exposure })} />
            {!current.ground && <Slider label="Reflection" value={s.floorGloss ? current.gloss ?? 0 : 0} min={0} max={1} step={0.01}
              show={Math.round(100 * (s.floorGloss ? current.gloss ?? 0 : 0)) + "%"}
              onChange={(reflection) => updateSettings({ floorGloss: true, look: cleanLook({ ...s.look, reflection }) })}
              help="How much of the model you see mirrored in the studio floor" />}
          </div>}
          {page === "adjust" && <LookControls look={s.look} preset={cur} />}
          {page !== "display" && (!plain || s.lightAngle !== 0 || !s.floorGloss) && (
            <button className="look-reset look-revert" onClick={() => updateSettings({ lightAngle: 0, floorGloss: true, look: LOOK_DEFAULTS })}>
              <Icon.Undo size={11} /> Reset lighting adjustments
            </button>
          )}
          {page === "display" && <>
          <div className="menu-label">Quality</div>
          <div style={{ padding: "0 9px" }}>
            <Segmented id="vp-quality" value={s.quality} options={QUALITY.map((q) => ({ value: q.value, label: q.label }))} onChange={(quality) => updateSettings({ quality })} />
          </div>
          <div className="light-note">{QUALITY.find((q) => q.value === s.quality)?.note}</div>
          <div className="menu-label">Photoreal</div>
          <div className="light-note">{PHOTO_NOTE[s.quality]}</div>
          <div className="menu-label">Show</div>
          <button role="switch" aria-checked={s.grid} className={`photo-switch ${s.grid ? "on" : ""}`} onClick={() => updateSettings({ grid: !s.grid })}>
            <Icon.Grid size={15} />
            <span className="grow">Floor grid</span>
            <span className={`toggle ${s.grid ? "on" : ""}`} />
          </button>
          <button role="switch" aria-checked={s.edges} className={`photo-switch ${s.edges ? "on" : ""}`} onClick={() => updateSettings({ edges: !s.edges })}>
            <Icon.Box size={15} />
            <span className="grow">Edges</span>
            <span className={`toggle ${s.edges ? "on" : ""}`} />
          </button>
          {!current.ground && <button role="switch" aria-checked={s.floorGloss} className={`photo-switch ${s.floorGloss ? "on" : ""}`} onClick={() => updateSettings({ floorGloss: !s.floorGloss })} data-tip="The floor mirrors the model as much as this set's floor would">
            <Icon.Sun size={15} />
            <span className="grow">Glossy floor</span>
            <span className={`toggle ${s.floorGloss ? "on" : ""}`} />
          </button>}
          {current.ground && <div className="light-note">The {current.ground.kind} surface uses its material finish. Select None under Background and floor to adjust reflections.</div>}
          {photoLook && (s.grid || s.edges) && <div className="light-note">The photoreal view hides the grid and edges while it runs.</div>}
          </>}
        </div>
      )}
    </Menu>
  );
}
