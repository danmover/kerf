// A SpaceMouse (3Dconnexion's six-axis cap) flies the 3D view the way its own driver does in other CAD programs: push
// the cap and the model slides the same way, pull it towards you and the model comes closer, twist or tip it and the
// model turns. It is read straight from the device over WebHID, so no driver is needed: Settings → Mouse and keys
// connects one once, and Kerf finds it again at each start and whenever it is plugged back in. Its two buttons open
// the radial menu (left) and fit the model in view (right), as they do elsewhere.

/** The device's six axes, each about -1 to 1 at full push (raw counts over FULL). */
export interface Axes {
  /** pushed right */
  tx: number;
  /** pulled towards you */
  ty: number;
  /** pushed down */
  tz: number;
  /** tipped towards you */
  rx: number;
  /** tipped left */
  ry: number;
  /** twisted clockwise, seen from above */
  rz: number;
}

export interface CapState {
  axes: Axes;
  buttons: number;
}

export const REST: Axes = { tx: 0, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0 };

/** Raw counts at a full push: older caps reach about ±350, newer ones a little more (clamped to 1). */
export const FULL = 350;

/** 3Dconnexion's own vendor id, and the Logitech one its older devices carry (those by their product ids). */
const VENDOR_3DX = 0x256f;
const VENDOR_LOGI = 0x046d;
const LOGI_PRODUCTS = new Set([0xc603, 0xc605, 0xc606, 0xc621, 0xc623, 0xc625, 0xc626, 0xc627, 0xc628, 0xc629, 0xc62b, 0xc640]);

/** The filters the device picker is given: any 3Dconnexion device, and the older Logitech-made ones as six-axis controllers. */
export const SPACE_FILTERS = [{ vendorId: VENDOR_3DX }, { vendorId: VENDOR_LOGI, usagePage: 0x01, usage: 0x08 }];

/** Whether a HID device is one of 3Dconnexion's caps. */
export function isSpaceMouse(d: { vendorId: number; productId: number }): boolean {
  return d.vendorId === VENDOR_3DX || (d.vendorId === VENDOR_LOGI && LOGI_PRODUCTS.has(d.productId));
}

const axis = (data: DataView, at: number) => Math.max(-1, Math.min(1, data.getInt16(at, true) / FULL));

/**
 * Read one input report. Report 1 carries the push and pull (and, on the newer wireless caps, all six axes in one),
 * report 2 the tip and twist, report 3 the buttons as bits. Anything else, or a report too short, changes nothing.
 */
export function readReport(id: number, data: DataView, prev: CapState): CapState {
  if (id === 1 && data.byteLength >= 6) {
    const axes = { ...prev.axes, tx: axis(data, 0), ty: axis(data, 2), tz: axis(data, 4) };
    if (data.byteLength >= 12) Object.assign(axes, { rx: axis(data, 6), ry: axis(data, 8), rz: axis(data, 10) });
    return { axes, buttons: prev.buttons };
  }
  if (id === 2 && data.byteLength >= 6) return { axes: { ...prev.axes, rx: axis(data, 0), ry: axis(data, 2), rz: axis(data, 4) }, buttons: prev.buttons };
  if (id === 3 && data.byteLength >= 1) {
    let b = 0;
    for (let i = 0; i < Math.min(4, data.byteLength); i++) b |= data.getUint8(i) << (8 * i);
    return { axes: prev.axes, buttons: b >>> 0 };
  }
  return prev;
}

/** An axis as motion, -1 to 1: nothing inside a small dead zone (a cap at rest is never quite still), then gentle near the centre and quick at the end. */
export function shape(v: number, dead = 0.06, curve = 1.7): number {
  const a = Math.abs(v);
  if (a <= dead) return 0;
  return Math.sign(v) * Math.pow(Math.min(1, (a - dead) / (1 - dead)), curve);
}

/** What the cap asks of the camera, per second: turns in radians, slides in view heights, zoom as a power of e (in is positive). */
export interface Drive {
  yaw: number;
  pitch: number;
  panX: number;
  panY: number;
  zoom: number;
}

export interface CapPrefs {
  /** 0.25 to 4: how fast a full push moves the view */
  speed: number;
  /** turn the other way (some people fly the camera, not the model) */
  flipTurn: boolean;
  /** slide and zoom the other way */
  flipMove: boolean;
  /** only turn: slides and zoom are left out */
  turnOnly: boolean;
}

export const CAP_DEFAULTS: CapPrefs = { speed: 1, flipTurn: false, flipMove: false, turnOnly: false };

/** At a full push and speed 1: half a turn a second, a view height a second, and e times closer each 0.7 s. */
const MAX = { turn: Math.PI, pan: 1, zoom: 1.4 };

/**
 * The camera's motion for the cap's axes, as the model is moved in other CAD programs: it slides with the cap, comes
 * closer as the cap is pulled, spins as the cap is twisted and tips as it is tipped. Tipping sideways (roll) is left
 * out: Kerf keeps the horizon level. Null when the cap is at rest.
 */
export function driveFrom(a: Axes, p: CapPrefs = CAP_DEFAULTS): Drive | null {
  const k = Math.max(0.25, Math.min(4, p.speed || 1));
  const turn = MAX.turn * k * (p.flipTurn ? -1 : 1);
  const move = p.turnOnly ? 0 : k * (p.flipMove ? -1 : 1);
  // the view's turns are written as a drag would be: right turns the model's front to the right (anticlockwise from
  // above), down tips its top towards you. A clockwise twist is a drag to the left; tipping towards you, a drag down.
  const d: Drive = {
    yaw: -shape(a.rz) * turn,
    pitch: shape(a.rx) * turn,
    panX: shape(a.tx) * MAX.pan * move,
    panY: -shape(a.tz) * MAX.pan * move,
    zoom: shape(a.ty) * MAX.zoom * move,
  };
  return d.yaw || d.pitch || d.panX || d.panY || d.zoom ? d : null;
}

/** Buttons that went down since the last report (a bit for each). */
export const pressed = (before: number, now: number) => now & ~before;

// ---------- the device ----------

/** The little of WebHID used here (TypeScript's DOM types leave it out). */
interface HidDevice extends EventTarget {
  vendorId: number;
  productId: number;
  productName: string;
  opened: boolean;
  open(): Promise<void>;
  close(): Promise<void>;
}
interface HidReport extends Event {
  device: HidDevice;
  reportId: number;
  data: DataView;
}
interface Hid extends EventTarget {
  getDevices(): Promise<HidDevice[]>;
  requestDevice(o: { filters: { vendorId?: number; productId?: number; usagePage?: number; usage?: number }[] }): Promise<HidDevice[]>;
}

const hid = (): Hid | null => (typeof navigator !== "undefined" && (navigator as Navigator & { hid?: Hid }).hid) || null;

/** Whether this browser can talk to a SpaceMouse at all (the desktop app can). */
export const spaceMouseSupported = () => !!hid();

export interface CapHandlers {
  /** the camera's motion now, or null when the cap is let go */
  drive(d: Drive | null): void;
  /** a button went down: 0 is the left one, 1 the right */
  button(i: number): void;
  /** a cap was connected or went away: its name, or null */
  changed(name: string | null): void;
  prefs(): CapPrefs;
}

let current: { device: HidDevice; stop: () => void } | null = null;

async function attach(device: HidDevice, h: CapHandlers) {
  if (current?.device === device) return;
  current?.stop();
  if (!device.opened) await device.open();
  let state: CapState = { axes: { ...REST }, buttons: 0 };
  let driving = false;
  const onReport = (ev: Event) => {
    const r = ev as HidReport;
    const next = readReport(r.reportId, r.data, state);
    const down = pressed(state.buttons, next.buttons);
    state = next;
    for (let i = 0; i < 32; i++) if (down & (1 << i)) h.button(i);
    // only the focused window moves: reports keep coming while Kerf is behind another program
    const d = document.hasFocus() ? driveFrom(state.axes, h.prefs()) : null;
    if (d || driving) h.drive(d);
    driving = !!d;
  };
  const rest = () => {
    if (driving) h.drive(null);
    driving = false;
  };
  device.addEventListener("inputreport", onReport);
  window.addEventListener("blur", rest);
  current = {
    device,
    stop: () => {
      device.removeEventListener("inputreport", onReport);
      window.removeEventListener("blur", rest);
      rest();
      void device.close().catch(() => {});
    },
  };
  h.changed(device.productName || "SpaceMouse");
}

/** Find a cap connected before (no prompt) and keep watching for one being plugged in or out. Returns the way to stop. */
export function watchSpaceMouse(h: CapHandlers): () => void {
  const api = hid();
  if (!api) return () => {};
  const look = async () => {
    try {
      const d = (await api.getDevices()).find(isSpaceMouse);
      if (d) await attach(d, h);
    } catch {
      /* the device is busy or went away: the next plug-in tries again */
    }
  };
  const onConnect = () => void look();
  const onDisconnect = (ev: Event) => {
    const d = (ev as Event & { device: HidDevice }).device;
    if (current?.device === d) {
      current.stop();
      current = null;
      h.changed(null);
    }
  };
  api.addEventListener("connect", onConnect);
  api.addEventListener("disconnect", onDisconnect);
  void look();
  return () => {
    api.removeEventListener("connect", onConnect);
    api.removeEventListener("disconnect", onDisconnect);
    current?.stop();
    current = null;
  };
}

/** Ask for a cap (from a click: the browser shows its picker; the desktop app takes the cap it finds). Returns its name, or null. */
export async function connectSpaceMouse(h: CapHandlers): Promise<string | null> {
  const api = hid();
  if (!api) return null;
  const [d] = (await api.requestDevice({ filters: SPACE_FILTERS })).filter(isSpaceMouse);
  if (!d) return null;
  await attach(d, h);
  return d.productName || "SpaceMouse";
}

/** The cap in use now, by name. */
export const spaceMouseName = () => (current ? current.device.productName || "SpaceMouse" : null);
