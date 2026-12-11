// Controllers, motor drivers, power and sensors.
// Specs are from the maker's page or datasheet where one exists (see
// `source`). Parts marked generic are commodity modules sold by many
// sellers; their numbers are typical listing values and vary.

import type { CatalogPart, ConnDef, FootprintSpec, PinDef, SpotDef } from "../types";
import { avrPins, gnd, input, motorOut, port, pwrIn, pwrOut, rail } from "./pins";

// ---------------- sockets and leads ----------------

/**
 * A STEMMA QT (Qwiic) socket: a 4-way JST SH with the contacts GND, V+, SDA, SCL. `v` is the pin its V+ contact is on
 * this board. The cable made for it has the same four colours everywhere.
 */
export function qtSocket(id: string, name: string, v: string): { spots: SpotDef[]; conn: ConnDef } {
  const spot = (s: string, pin: string, label: string): SpotDef => ({ id: `${id}_${s}`, pin, label: `${name}: ${label}` });
  const spots = [spot("GND", "GND", "GND"), spot("V", v, "V+"), spot("SDA", "SDA", "SDA"), spot("SCL", "SCL", "SCL")];
  return {
    spots,
    conn: { id, name, pins: spots.map((x) => x.id), cable: { colors: ["black", "red", "blue", "yellow"], gauge: 28 }, keyed: true, how: "The plug only goes in one way round: push it in flat until it clicks. Pull it out by the plug, not the wires." },
  };
}

// ---------------- controllers ----------------

const unoPins: PinDef[] = [
  ...avrPins({ digital: 14, pwm: [3, 5, 6, 9, 10, 11], analog: 6, bus: { A4: "i2c_sda", A5: "i2c_scl", D0: "uart_rx", D1: "uart_tx", D11: "spi_mosi", D12: "spi_miso", D13: "spi_sck" }, serial: { 0: "USB serial RX: avoid while using the serial monitor", 1: "USB serial TX: avoid while using the serial monitor" } }),
  pwrIn("VIN", 7, 12, { vabs: 20, draw: 0.05, required: false, note: "Barrel jack / VIN through the onboard 5 V regulator" }),
  rail("V5", 5, 0.3, 0.05, { label: "5V", note: "From the onboard regulator when powered from VIN (keep loads small: it heats up), or feed a regulated 5 V in here" }),
  pwrOut("V3V3", 3.3, 0.05, { label: "3.3V" }),
  gnd(),
];

const megaPins: PinDef[] = [
  ...avrPins({
    digital: 54,
    pwm: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 44, 45, 46],
    irq: [2, 3, 18, 19, 20, 21],
    analog: 16,
    bus: { D20: "i2c_sda", D21: "i2c_scl", D0: "uart_rx", D1: "uart_tx", D19: "uart_rx", D18: "uart_tx", D17: "uart_rx", D16: "uart_tx", D15: "uart_rx", D14: "uart_tx", D51: "spi_mosi", D50: "spi_miso", D52: "spi_sck" },
    serial: { 0: "USB serial RX: avoid while using the serial monitor", 1: "USB serial TX: avoid while using the serial monitor" },
  }),
  pwrIn("VIN", 7, 12, { vabs: 20, draw: 0.08, required: false, note: "Barrel jack / VIN through the onboard 5 V regulator" }),
  rail("V5", 5, 0.3, 0.08, { label: "5V", note: "From the onboard regulator when powered from VIN, or feed a regulated 5 V in here" }),
  pwrOut("V3V3", 3.3, 0.05, { label: "3.3V" }),
  gnd(),
];

const nanoPins: PinDef[] = [
  ...avrPins({ digital: 14, pwm: [3, 5, 6, 9, 10, 11], analog: 8, analogOnly: [6, 7], bus: { A4: "i2c_sda", A5: "i2c_scl", D0: "uart_rx", D1: "uart_tx", D11: "spi_mosi", D12: "spi_miso", D13: "spi_sck" }, serial: { 0: "USB serial RX", 1: "USB serial TX" } }),
  pwrIn("VIN", 7, 12, { vabs: 20, draw: 0.03, required: false }),
  rail("V5", 5, 0.25, 0.03, { label: "5V" }),
  pwrOut("V3V3", 3.3, 0.05, { label: "3.3V" }),
  gnd(),
];

// Nano header positions seen from the top with the USB end at −x: the digital
// row (D12 … D1/TX) along +y, the analog row (D13, 3V3, AREF, A0 … VIN) along −y.
// Pin 1 is D1/TX and pin 30 VIN, both at the end away from the USB socket.
const NANO_TOP = ["D12", "D11", "D10", "D9", "D8", "D7", "D6", "D5", "D4", "D3", "D2", "GND", "RST", "D0", "D1"];
const NANO_BOTTOM = ["D13", "V3V3", "AREF", "A0", "A1", "A2", "A3", "A4", "A5", "A6", "A7", "V5", "RST", "GND", "VIN"];
const nanoFootprint: FootprintSpec = {
  k: "pads",
  pads: [
    ...NANO_TOP.map((pin, i) => ({ pin, num: String(15 - i), x: -17.78 + i * 2.54, y: 7.62 })),
    ...NANO_BOTTOM.map((pin, i) => ({ pin, num: String(16 + i), x: -17.78 + i * 2.54, y: -7.62 })),
  ],
  drill: 1.0,
  pad: 1.7,
  square: "1",
  // plugged into 8.5 mm female headers so it can be lifted out to reprogram or replace
  lift: 8.5,
};
const nanoExtras = [{ label: "Female header 1 × 15, 2.54 mm (Nano socket)", qty: 2, price_usd: 0.2, search: "female header 1x15 2.54mm" }];

function esp32Pins(): PinDef[] {
  const out: PinDef[] = [];
  const io = [0, 2, 4, 5, 12, 13, 14, 15, 16, 17, 18, 19, 21, 22, 23, 25, 26, 27, 32, 33];
  const adc1 = [32, 33, 34, 35, 36, 39];
  const adc2 = [0, 2, 4, 12, 13, 14, 15, 25, 26, 27];
  const strap: Record<number, string> = { 0: "Boot strapping pin: must be high at reset", 2: "Strapping pin: keep low or floating at reset", 5: "Strapping pin", 12: "Strapping pin: must be low at reset (flash voltage)", 15: "Strapping pin" };
  for (const n of io) {
    out.push({ id: `IO${n}`, type: "io", v: 3.3, imax: 0.02, pwm: true, irq: true, adc: adc1.includes(n) || adc2.includes(n), mcu: String(n), bus: n === 21 ? "i2c_sda" : n === 22 ? "i2c_scl" : n === 17 ? "uart_tx" : n === 16 ? "uart_rx" : n === 23 ? "spi_mosi" : n === 19 ? "spi_miso" : n === 18 ? "spi_sck" : undefined, note: [strap[n], adc2.includes(n) ? "ADC2: analog reads do not work while Wi-Fi is on" : ""].filter(Boolean).join(". ") || undefined });
  }
  for (const n of [34, 35, 36, 39]) out.push({ id: `IO${n}`, type: "io", v: 3.3, adc: true, irq: true, input_only: true, mcu: String(n), note: "Input only, no pull-ups" });
  out.push(pwrIn("V5", 4.75, 5.25, { label: "5V", vabs: 6, draw: 0.25, required: false, note: "5 V input (or USB). Draws up to 0.25 A with Wi-Fi on" }));
  out.push(pwrOut("V3V3", 3.3, 0.4, { label: "3.3V" }));
  out.push(gnd());
  return out;
}

// Adafruit ESP32 Feather V2: the Feather header rows by silkscreen label, with the GPIO behind each one
// (Adafruit's pinout for product 5400). USB end at -x; the 16-pin row along -y, the 12-pin row along +y.
export const FEATHER_V2_LONG = ["RST", "V3", "NC", "GND", "A0", "A1", "A2", "A3", "A4", "A5", "SCK", "MOSI", "MISO", "RX", "TX", "D37"];
export const FEATHER_V2_SHORT = ["BAT", "EN", "V5", "D13", "D12", "D27", "D33", "D15", "D32", "D14", "SCL", "SDA"];
function featherV2Pins(): PinDef[] {
  const gpio: [string, number, string?][] = [
    ["A0", 26, "A0 (GPIO26): ADC2, so no analog reads with Wi-Fi on; fine as a digital or servo pin"],
    ["A1", 25, "A1 (GPIO25): ADC2"],
    ["A2", 34, "A2 (GPIO34): input only, no pull-up"],
    ["A3", 39, "A3 (GPIO39): input only, no pull-up"],
    ["A4", 36, "A4 (GPIO36): input only, no pull-up"],
    ["A5", 4, "A5 (GPIO4)"],
    ["SCK", 5, "SPI clock (GPIO5), strapping pin"],
    ["MOSI", 19, "SPI MOSI (GPIO19)"],
    ["MISO", 21, "SPI MISO (GPIO21)"],
    ["RX", 7, "UART RX (GPIO7)"],
    ["TX", 8, "UART TX (GPIO8)"],
    ["D37", 37, "GPIO37: input only"],
    ["D13", 13, "GPIO13: also the red LED"],
    ["D12", 12, "GPIO12: strapping pin, must be low at reset (keep pull-ups off it)"],
    ["D27", 27],
    ["D33", 33],
    ["D15", 15, "GPIO15: strapping pin"],
    ["D32", 32],
    ["D14", 14],
    ["SCL", 20, "I2C SCL (GPIO20), also on the STEMMA QT socket"],
    ["SDA", 22, "I2C SDA (GPIO22), also on the STEMMA QT socket"],
  ];
  const inputOnly = new Set([34, 36, 37, 39]);
  const out: PinDef[] = gpio.map(([id, n, note]) => ({
    id,
    label: id.replace(/^D(?=\d)/, ""),
    type: "io" as const,
    v: 3.3,
    imax: inputOnly.has(n) ? 0 : 0.02,
    pwm: !inputOnly.has(n),
    irq: true,
    adc: [26, 25, 34, 39, 36, 4, 12, 13, 14, 15, 27, 32, 33, 37].includes(n),
    input_only: inputOnly.has(n) || undefined,
    mcu: String(n),
    bus: id === "SDA" ? "i2c_sda" : id === "SCL" ? "i2c_scl" : id === "TX" ? "uart_tx" : id === "RX" ? "uart_rx" : id === "SCK" ? "spi_sck" : id === "MOSI" ? "spi_mosi" : id === "MISO" ? "spi_miso" : undefined,
    note,
  }));
  out.push(
    rail("V5", 5, 0.5, 0.12, { label: "USB", note: "USB 5 V. Feed a regulated 5 V in here (through a Schottky diode if USB may be plugged in at the same time); the board's 3.3 V regulator runs from it" }),
    pwrIn("BAT", 3.5, 4.3, { label: "BAT", required: false, draw: 0, vabs: 6, note: "The LiPo socket's positive: a single 3.7 V cell only (it is charged from USB)" }),
    pwrOut("V3", 3.3, 0.25, { label: "3V", note: "3.3 V regulator output, about 250 mA spare with Wi-Fi on" }),
    pwrOut("QT_3V", 3.3, 0.2, { label: "STEMMA QT 3V", note: "3.3 V on the STEMMA QT socket, switched by GPIO2 (NEOPIXEL_I2C_POWER): the firmware must drive GPIO2 HIGH or the sensors on the socket stay off" }),
    input("EN", 3.3, 2.0, { label: "EN", note: "Pull to GND to turn the 3.3 V regulator off" }),
    gnd(),
  );
  return out;
}

const FEATHER_QT = qtSocket("QT", "STEMMA QT socket", "QT_3V");
// breakouts with a STEMMA QT socket at each end of the board: QT1 at the -X end, QT2 at +X
const IMU_QT1 = qtSocket("QT1", "left STEMMA QT socket", "VIN");
const IMU_QT2 = qtSocket("QT2", "right STEMMA QT socket", "VIN");

function picoPins(): PinDef[] {
  const out: PinDef[] = [];
  for (let n = 0; n <= 28; n++) {
    if (n >= 23 && n <= 25) continue;
    const bus = n === 4 ? "i2c_sda" : n === 5 ? "i2c_scl" : n === 0 ? "uart_tx" : n === 1 ? "uart_rx" : undefined;
    out.push({ id: `GP${n}`, type: "io", v: 3.3, imax: 0.012, pwm: true, irq: true, adc: n >= 26, mcu: String(n), bus: bus as PinDef["bus"] });
  }
  out.push(pwrIn("VSYS", 1.8, 5.5, { draw: 0.05, required: false, note: "Main supply input (1.8 to 5.5 V)" }));
  out.push(pwrOut("V3V3", 3.3, 0.3, { label: "3V3(OUT)", note: "Keep the load under 300 mA" }));
  out.push(gnd());
  return out;
}

// BIGTREETECH SKR Mini E3 V3.0 ports. The mcu strings carry the Klipper pin
// names from Klipper's reference config for this board.
function skrMiniE3V3Pins(): PinDef[] {
  const stepper = (id: string, label: string, mcu: string): PinDef => port(id, "stepper4", "source", { label, imax: 1.4, ipeak: 2.0, mcu, note: "Onboard TMC2209 (UART)" });
  return [
    pwrIn("POWER", 12, 24, { label: "DCIN +", vabs: 28, draw: 0.1, note: "12 V or 24 V main input" }),
    gnd("POWER_GND", "DCIN −"),
    stepper("XM", "X motor", "step=PB13,dir=!PB12,enable=!PB14,uart=PC11,tx=PC10,addr=0"),
    stepper("YM", "Y motor", "step=PB10,dir=!PB2,enable=!PB11,uart=PC11,tx=PC10,addr=2"),
    stepper("ZAM", "Z motor A", "step=PB0,dir=PC5,enable=!PB1,uart=PC11,tx=PC10,addr=1"),
    stepper("ZBM", "Z motor B (parallel with A)", "step=PB0,dir=PC5,enable=!PB1,uart=PC11,tx=PC10,addr=1"),
    stepper("E0M", "Extruder motor", "step=PB3,dir=!PB4,enable=!PD1,uart=PC11,tx=PC10,addr=3"),
    port("HE0", "heater2", "source", { label: "Hotend heater", imax: 5, mcu: "PC8" }),
    port("HB", "heater2", "source", { label: "Bed heater", imax: 10, mcu: "PC9", note: "BTT publishes no rating: 10 A is the usual Ender-3 bed load on this terminal" }),
    port("TH0", "therm2", "source", { label: "Hotend thermistor", mcu: "PA0" }),
    port("THB", "therm2", "source", { label: "Bed thermistor", mcu: "PC4" }),
    port("FAN0", "fan2", "source", { label: "Part fan", imax: 1, mcu: "PC6" }),
    port("FAN1", "fan2", "source", { label: "Hotend fan", imax: 1, mcu: "PC7" }),
    port("FAN2", "fan2", "source", { label: "Controller fan", imax: 1, mcu: "PB15" }),
    port("XSTOP", "endstop3", "source", { label: "X-STOP", mcu: "^PC0" }),
    port("YSTOP", "endstop3", "source", { label: "Y-STOP", mcu: "^PC1" }),
    port("ZSTOP", "endstop3", "source", { label: "Z-STOP", mcu: "^PC2" }),
    port("PROBE", "probe5", "source", { label: "BLTouch / PROBE", mcu: "sensor=^PC14,control=PA1" }),
    port("USB", "usb", "source", { label: "Micro-USB to the host" }),
  ];
}

// Duet 3 Mini 5+ ports, named as on the board (DRIVER_0, OUT_0, TEMP_0, IO_5).
// The mcu strings carry RepRapFirmware's names for them: driver numbers for
// M584, ports for M950 / M308 / M574 / M558. The limits are from Duet3D's
// hardware overview: drivers 2.0 A peak (1.4 A RMS), OUT_0 15 A (fused),
// OUT_1/OUT_2 5 A (the overview also says 6 A: the lower one is used), fan
// outputs 2 A each from VIN.
function duet3Mini5PlusPins(): PinDef[] {
  const out: PinDef[] = [pwrIn("POWER", 11, 25, { label: "VIN", vabs: 25, draw: 0.15, note: "12 V or 24 V main input (11 to 25 V)" }), gnd("POWER_GND", "VIN GND")];
  for (let d = 0; d < 5; d++) out.push(port(`DRIVER_${d}`, "stepper4", "source", { label: `Driver ${d}`, imax: 1.4, ipeak: 2.0, mcu: `driver=${d}`, note: "Onboard TMC2209: up to 2.0 A peak (1.4 A RMS)" }));
  out.push(port("OUT_0", "heater2", "source", { label: "OUT_0 (bed heater)", imax: 15, mcu: "out0", note: "High-current output, own 15 A fuse" }));
  out.push(port("OUT_1", "heater2", "source", { label: "OUT_1 (hotend heater)", imax: 5, mcu: "out1" }));
  out.push(port("OUT_2", "heater2", "source", { label: "OUT_2 (heater)", imax: 5, mcu: "out2" }));
  for (let t = 0; t < 3; t++) out.push(port(`TEMP_${t}`, "therm2", "source", { label: `TEMP_${t} (thermistor)`, mcu: `temp${t}` }));
  for (let n = 3; n <= 6; n++) out.push(port(`OUT_${n}`, "fan2", "source", { label: `OUT_${n} (fan)`, imax: 2, mcu: `out${n}`, note: "PWM fan output: the jumper picks VIN (2 A) or the onboard 12 V (800 mA for all four)" }));
  for (const n of [0, 1, 2, 4, 5, 6]) out.push(port(`IO_${n}`, "endstop3", "source", { label: `IO_${n} (endstop)`, mcu: `io${n}.in`, note: n >= 5 ? "Input only, for a switch" : undefined }));
  out.push(port("IO_3", "probe5", "source", { label: "IO_3 (BLTouch / Z probe)", mcu: "sensor=io3.in,control=io3.out", note: "io3.out is PWM-capable: Duet3D's BLTouch guide uses it for the servo signal" }));
  out.push(port("USB", "usb", "source", { label: "USB to a computer (terminal, firmware updates)" }));
  return out;
}

// ---------------- motor drivers ----------------

const l298nPins: PinDef[] = [
  pwrIn("V12", 5, 35, { label: "+12V", vabs: 46, draw: 0.04, note: "Motor supply. Keep the 5 V jumper only below 12 V" }),
  gnd(),
  rail("V5", 5, 0.4, 0.04, { label: "+5V", note: "Output from the onboard regulator while the jumper is fitted, otherwise feed 5 V logic power here" }),
  input("ENA", 7, 2.3, { needs: "pwm", required: true }),
  input("IN1", 7, 2.3, { required: true }),
  input("IN2", 7, 2.3, { required: true }),
  input("IN3", 7, 2.3),
  input("IN4", 7, 2.3),
  input("ENB", 7, 2.3, { needs: "pwm" }),
  motorOut("OUT1", "A", 2, 3),
  motorOut("OUT2", "A", 2, 3),
  motorOut("OUT3", "B", 2, 3),
  motorOut("OUT4", "B", 2, 3),
];

const tb6612Pins: PinDef[] = [
  pwrIn("VM", 4.5, 13.5, { vabs: 15, draw: 0.002, note: "Motor supply" }),
  pwrIn("VCC", 2.7, 5.5, { vabs: 6, draw: 0.002, note: "Logic supply" }),
  gnd(),
  input("AIN1", 5.5, 0.7 * 3.3, { required: true }),
  input("AIN2", 5.5, 0.7 * 3.3, { required: true }),
  input("PWMA", 5.5, 0.7 * 3.3, { needs: "pwm", required: true }),
  input("BIN1", 5.5, 0.7 * 3.3),
  input("BIN2", 5.5, 0.7 * 3.3),
  input("PWMB", 5.5, 0.7 * 3.3, { needs: "pwm" }),
  input("STBY", 5.5, 0.7 * 3.3, { required: true, note: "Pull high to enable" }),
  motorOut("AO1", "A", 1, 3),
  motorOut("AO2", "A", 1, 3),
  motorOut("BO1", "B", 1, 3),
  motorOut("BO2", "B", 1, 3),
];

const bts7960Pins: PinDef[] = [
  pwrIn("B_PLUS", 6, 27, { label: "B+", vabs: 40, draw: 0.002, note: "Motor supply" }),
  gnd("B_MINUS", "B−"),
  pwrIn("VCC", 3.3, 5.5, { vabs: 6, draw: 0.01, note: "Logic supply for the 74HC244 buffer: use the controller's logic voltage" }),
  gnd(),
  input("RPWM", 5.5, 3.15, { needs: "pwm", required: true, note: "PWM for one direction" }),
  input("LPWM", 5.5, 3.15, { needs: "pwm", required: true, note: "PWM for the other direction" }),
  input("R_EN", 5.5, 3.15, { required: true, note: "Tie high or drive from a pin" }),
  input("L_EN", 5.5, 3.15, { required: true, note: "Tie high or drive from a pin" }),
  { id: "R_IS", type: "analog_out", v: 8.3, note: "Current sense: about 1.2 V per amp through the board's 10 kΩ resistor, not clamped: add a divider before an ADC pin" },
  { id: "L_IS", type: "analog_out", v: 8.3, note: "Current sense: about 1.2 V per amp through the board's 10 kΩ resistor, not clamped: add a divider before an ADC pin" },
  motorOut("M_PLUS", "A", 15, 43, "M+"),
  motorOut("M_MINUS", "A", 15, 43, "M−"),
];

const mdd10aPins: PinDef[] = [
  pwrIn("POWER", 5, 30, { label: "POWER +", vabs: 30, draw: 0.02 }),
  gnd("POWER_GND", "POWER −"),
  gnd(),
  input("PWM1", 5.5, 1.6, { needs: "pwm", required: true }),
  input("DIR1", 5.5, 1.6, { required: true }),
  input("PWM2", 5.5, 1.6, { needs: "pwm" }),
  input("DIR2", 5.5, 1.6),
  motorOut("M1A", "A", 10, 30),
  motorOut("M1B", "A", 10, 30),
  motorOut("M2A", "B", 10, 30),
  motorOut("M2B", "B", 10, 30),
];

const md10cPins: PinDef[] = [
  pwrIn("POWER", 5, 30, { label: "POWER +", vabs: 30, draw: 0.02 }),
  gnd("POWER_GND", "POWER −"),
  gnd(),
  input("PWM", 5.5, 3.0, { needs: "pwm", required: true }),
  input("DIR", 5.5, 3.0, { required: true }),
  motorOut("MA", "A", 13, 30),
  motorOut("MB", "A", 13, 30),
];

const drv8833Pins: PinDef[] = [
  pwrIn("VIN", 2.7, 10.8, { vabs: 11.8, draw: 0.002, note: "Motor supply (also powers the logic)" }),
  gnd(),
  input("AIN1", 7, 2.0, { needs: "pwm", required: true }),
  input("AIN2", 7, 2.0, { needs: "pwm", required: true }),
  input("BIN1", 7, 2.0, { needs: "pwm" }),
  input("BIN2", 7, 2.0, { needs: "pwm" }),
  motorOut("AOUT1", "A", 1.2, 2),
  motorOut("AOUT2", "A", 1.2, 2),
  motorOut("BOUT1", "B", 1.2, 2),
  motorOut("BOUT2", "B", 1.2, 2),
];

function stepstickPins(vmin: number, vmax: number, imax: number, ipeak: number, opts: { vdd?: boolean; vih?: number; vmaxIn?: number; uart?: boolean } = {}): PinDef[] {
  const vih = opts.vih ?? 0.7 * 3.3;
  const vin = opts.vmaxIn ?? 5.5;
  return [
    pwrIn("VMOT", vmin, vmax, { draw: 0.005, note: "Motor supply: add a 100 µF capacitor across VMOT and GND" }),
    gnd(),
    ...(opts.vdd === false ? [{ id: "FAULT", type: "out", v: 5, note: "Fault output (open drain)" } as PinDef] : [pwrIn("VDD", 3, 5.5, { vabs: 6, draw: 0.008, note: "Logic supply" })]),
    input("STEP", vin, vih, { required: true }),
    input("DIR", vin, vih, { required: true }),
    input("EN", vin, vih, { note: "Active low: pull low or drive from a pin" }),
    ...(opts.uart ? [input("PDN_UART", vin, vih, { bus: "uart_tx", note: "Single-wire UART for current and mode settings" }), { id: "DIAG", type: "out", v: 3.3, note: "StallGuard / fault output" } as PinDef] : []),
    port("MOTOR", "stepper4", "source", { label: "1A 1B 2A 2B", imax, ipeak }),
  ];
}

// ---------------- power ----------------

function batteryPins(v: number, vmin: number, vmax: number, imax: number): PinDef[] {
  return [pwrOut("POS", v, imax, { label: "+", vmin, vmax, note: `Nominal ${v} V, ${vmin} to ${vmax} V over the charge` } as Partial<PinDef>), gnd("NEG", "−")];
}

// ---------------- the list ----------------

export const ELECTRONICS: CatalogPart[] = [
  {
    id: "arduino_uno",
    kind: "controller",
    name: "Arduino Uno R3",
    maker: "Arduino",
    mpn: "A000066",
    summary: "ATmega328P, 5 V logic, 14 digital pins (6 PWM), 6 analog, 7 to 12 V input. Easiest to start with.",
    specs: { mcu: "ATmega328P", logic_v: 5, clock_mhz: 16, flash_kb: 32, digital: 14, pwm: 6, analog: 6, vin_min: 7, vin_max: 12, platform: "arduino", fqbn: "arduino:avr:uno", pio_board: "uno" },
    pins: unoPins,
    geom: {
      g: "board",
      dims: { w: 68.6, d: 53.4, t: 1.6 },
      holes: [
        [-20.32, -24.13],
        [-19.05, 24.13],
        [31.75, -19.05],
        [31.75, 8.89],
      ],
      hole_d: 3.2,
      features: [
        { kind: "usb", x: -32.6, y: 11.4, w: 16, d: 12, h: 11 },
        { kind: "jack", x: -29.1, y: -19.1, w: 14, d: 9, h: 11 },
        { kind: "header", x: 7.5, y: 24.2, w: 46, d: 2.5, h: 8.5 },
        { kind: "header", x: 12.5, y: -24.2, w: 36, d: 2.5, h: 8.5 },
        { kind: "chip", x: 13.7, y: -9.7, w: 35, d: 7.6, h: 4 },
      ],
    },
    price_usd: 27.6,
    buy: [{ vendor: "Arduino Store", url: "https://store.arduino.cc/products/arduino-uno-rev3" }, { vendor: "Marketplace", search: "Arduino Uno R3" }],
    source: "https://docs.arduino.cc/hardware/uno-rev3/",
  },
  {
    id: "arduino_nano",
    kind: "controller",
    name: "Arduino Nano",
    maker: "Arduino",
    mpn: "A000005",
    summary: "ATmega328P in a 45 × 18 mm board, 5 V logic, 14 digital (6 PWM), 8 analog. Small robots.",
    specs: { mcu: "ATmega328P", logic_v: 5, clock_mhz: 16, flash_kb: 32, digital: 14, pwm: 6, analog: 8, vin_min: 7, vin_max: 12, platform: "arduino", fqbn: "arduino:avr:nano", pio_board: "nanoatmega328" },
    pins: nanoPins,
    geom: {
      g: "board",
      dims: { w: 43.18, d: 17.78, t: 1.6 },
      holes: [
        [-20.32, -7.62],
        [-20.32, 7.62],
        [20.32, -7.62],
        [20.32, 7.62],
      ],
      hole_d: 1.78,
      features: [
        { kind: "usb", x: -20.5, y: 0, w: 9, d: 7.5, h: 4 },
        { kind: "chip", x: 4, y: 0, w: 7, d: 7, h: 1.2 },
        { kind: "header", x: 0, y: 7.6, w: 38, d: 2.5, h: 2.5 },
        { kind: "header", x: 0, y: -7.6, w: 38, d: 2.5, h: 2.5 },
      ],
    },
    footprint: nanoFootprint,
    extras: nanoExtras,
    price_usd: 24.9,
    buy: [{ vendor: "Arduino Store", url: "https://store.arduino.cc/products/arduino-nano" }, { vendor: "Marketplace", search: "Arduino Nano V3 ATmega328P" }],
    source: "https://docs.arduino.cc/hardware/nano/",
  },
  {
    id: "arduino_nano_clone",
    kind: "controller",
    name: "Nano V3 compatible (ATmega328P, CH340 USB)",
    generic: true,
    summary: "Low-cost Arduino Nano compatible: same pins, size and code, CH340 USB chip. For boards where a $25 Nano is overkill.",
    specs: { mcu: "ATmega328P", logic_v: 5, clock_mhz: 16, flash_kb: 32, digital: 14, pwm: 6, analog: 8, vin_min: 7, vin_max: 12, platform: "arduino", fqbn: "arduino:avr:nano:cpu=atmega328old", pio_board: "nanoatmega328" },
    pins: nanoPins,
    geom: {
      g: "board",
      dims: { w: 43.18, d: 17.78, t: 1.6 },
      holes: [
        [-20.32, -7.62],
        [-20.32, 7.62],
        [20.32, -7.62],
        [20.32, 7.62],
      ],
      hole_d: 1.78,
      color: "#1b4f9c",
      features: [
        { kind: "usb", x: -20.5, y: 0, w: 9, d: 7.5, h: 4 },
        { kind: "chip", x: 4, y: 0, w: 7, d: 7, h: 1.2 },
        { kind: "chip", x: -10, y: 0, w: 5, d: 4, h: 1.2 },
      ],
    },
    footprint: nanoFootprint,
    extras: nanoExtras,
    price_usd: 4.5,
    buy: [{ vendor: "Marketplace", search: "Nano V3.0 ATmega328P CH340 soldered headers" }],
    notes: ["Most clones need the CH340 USB driver on Windows and the \"ATmega328P (Old Bootloader)\" processor setting in the Arduino IDE; if an upload fails, try the other bootloader setting.", "Buy one with the headers already soldered."],
  },
  {
    id: "arduino_mega",
    kind: "controller",
    name: "Arduino Mega 2560 Rev3",
    maker: "Arduino",
    mpn: "A000067",
    summary: "ATmega2560, 5 V logic, 54 digital (15 PWM), 16 analog, 4 serial ports. For machines with many motors and sensors.",
    specs: { mcu: "ATmega2560", logic_v: 5, clock_mhz: 16, flash_kb: 256, digital: 54, pwm: 15, analog: 16, vin_min: 7, vin_max: 12, platform: "arduino", fqbn: "arduino:avr:mega", pio_board: "megaatmega2560" },
    pins: megaPins,
    geom: {
      g: "board",
      dims: { w: 101.52, d: 53.3, t: 1.6 },
      holes: [
        [-36.83, -24.11],
        [-35.56, 24.15],
        [15.24, -19.03],
        [15.24, 8.91],
        [39.37, 24.15],
        [45.72, -24.11],
      ],
      hole_d: 3.2,
      features: [
        { kind: "usb", x: -48.4, y: 11.4, w: 16, d: 12, h: 11 },
        { kind: "jack", x: -45, y: -19.1, w: 14, d: 9, h: 11 },
        { kind: "header", x: 2, y: 24.2, w: 70, d: 2.5, h: 8.5 },
        { kind: "header", x: 2, y: -24.2, w: 70, d: 2.5, h: 8.5 },
        { kind: "header", x: 46.5, y: 0, w: 5, d: 46, h: 8.5 },
        { kind: "chip", x: 6, y: -2, w: 14, d: 14, h: 1.4 },
      ],
    },
    price_usd: 48.4,
    buy: [{ vendor: "Arduino Store", url: "https://store.arduino.cc/products/arduino-mega-2560-rev3" }, { vendor: "Marketplace", search: "Arduino Mega 2560 R3" }],
    source: "https://docs.arduino.cc/hardware/mega-2560/",
  },
  {
    id: "esp32_devkitc",
    kind: "controller",
    name: "ESP32-DevKitC V4 (WROOM-32E)",
    maker: "Espressif",
    mpn: "ESP32-DEVKITC-32E",
    summary: "Dual-core 240 MHz with Wi-Fi and Bluetooth, 3.3 V logic (not 5 V tolerant), PWM on any output pin. For remote control or telemetry.",
    specs: { mcu: "ESP32", logic_v: 3.3, clock_mhz: 240, flash_kb: 4096, wifi: true, bluetooth: true, platform: "arduino-esp32", fqbn: "esp32:esp32:esp32", pio_board: "esp32dev" },
    pins: esp32Pins(),
    geom: {
      g: "board",
      dims: { w: 54.4, d: 27.9, t: 1.6 },
      features: [
        { kind: "module", x: 13, y: 0, w: 25.5, d: 18, h: 3.2 },
        { kind: "usb", x: -25.5, y: 0, w: 6, d: 8, h: 3 },
        { kind: "header", x: -2, y: 12.7, w: 48, d: 2.5, h: 2.5 },
        { kind: "header", x: -2, y: -12.7, w: 48, d: 2.5, h: 2.5 },
      ],
    },
    price_usd: 10,
    buy: [{ vendor: "Espressif (DigiKey)", url: "https://www.digikey.com/en/products/result?keywords=ESP32-DEVKITC-32E" }, { vendor: "Marketplace", search: "ESP32-DevKitC V4 WROOM-32E" }],
    source: "https://docs.espressif.com/projects/esp-dev-kits/en/latest/esp32/esp32-devkitc/user_guide.html",
  },
  {
    id: "feather_esp32_v2",
    kind: "controller",
    name: "Adafruit ESP32 Feather V2 with headers (8 MB flash, 2 MB PSRAM, STEMMA QT)",
    maker: "Adafruit",
    mpn: "5900",
    summary: "ESP32-PICO-MINI-02, dual-core 240 MHz with Wi-Fi and Bluetooth, 3.3 V logic (not 5 V tolerant), 2 MB PSRAM, USB-C, LiPo charger and a STEMMA QT (Qwiic) I2C socket. 52 x 23 mm Feather with four 2.5 mm mounting holes.",
    specs: { mcu: "ESP32", logic_v: 3.3, clock_mhz: 240, flash_kb: 8192, psram_kb: 2048, wifi: true, bluetooth: true, platform: "arduino-esp32", fqbn: "esp32:esp32:adafruit_feather_esp32_v2", pio_board: "adafruit_feather_esp32_v2", qt_power_pin: 2, mass_g: 6 },
    pins: featherV2Pins(),
    // the STEMMA QT socket carries GND, the switched 3.3 V, SDA and SCL; 5 V on the USB-C socket's power pins is the USB pin's rail
    spots: [...FEATHER_QT.spots, { id: "USB_5V", pin: "V5", label: "USB-C socket: 5 V" }, { id: "USB_GND", pin: "GND", label: "USB-C socket: GND" }],
    conns: [FEATHER_QT.conn, { id: "USB", name: "USB-C socket", pins: ["USB_5V", "USB_GND"], cable: { colors: ["red", "black"], gauge: 24 }, keyed: true, how: "The plug goes in either way up." }],
    geom: {
      g: "board",
      dims: { w: 50.8, d: 22.86, t: 1.6 },
      // Feather mounting holes: 2.5 mm, 0.1 in in from each corner (Adafruit Feather specification)
      holes: [
        [-22.86, -8.89],
        [22.86, -8.89],
        [-22.86, 8.89],
        [22.86, 8.89],
      ],
      hole_d: 2.5,
      features: [
        { kind: "module", x: 11.5, y: 0.5, w: 13.2, d: 16.6, h: 2.4 },
        { kind: "usb", x: -24.2, y: 0, w: 7.5, d: 9, h: 3.2 },
        { kind: "socket", x: -17.5, y: 4.2, w: 7, d: 5.5, h: 4.5 },
        { kind: "socket", x: -8.5, y: -4.5, w: 4.5, d: 6, h: 3 },
        { kind: "header", x: 0, y: -10.16, w: 40.6, d: 2.54, h: 2.5 },
        { kind: "header", x: 5.08, y: 10.16, w: 30.5, d: 2.54, h: 2.5 },
      ],
      color: "#16181b",
    },
    price_usd: 24,
    buy: [
      { vendor: "Core Electronics (AU)", url: "https://core-electronics.com.au/adafruit-esp32-feather-v2-with-headers-8mb-flash-2-mb-psram-stemma-qt.html" },
      { vendor: "Adafruit", url: "https://www.adafruit.com/product/5900" },
    ],
    source: "https://learn.adafruit.com/adafruit-esp32-feather-v2/pinouts",
    notes: [
      "GPIO2 powers the STEMMA QT socket: set it HIGH in setup() before talking to anything plugged in there.",
      "A2, A3, A4 and 37 are inputs only. A0, A1, A5 and 12 to 15, 27 are ADC2: no analog reads while Wi-Fi is on. A2, A3, A4, 32, 33 and 37 are ADC1 and always read.",
      "BATT_MONITOR (GPIO35, not on a header) reads the LiPo through a 1:2 divider: analogReadMilliVolts(BATT_MONITOR) * 2 is the cell's millivolts.",
      "Mounting holes assumed 0.1 in from the corners (the Feather standard): check against the board before printing a mount.",
    ],
  },
  {
    id: "rpi_pico",
    kind: "controller",
    name: "Raspberry Pi Pico",
    maker: "Raspberry Pi",
    mpn: "SC0915",
    summary: "RP2040, 3.3 V logic, 26 GPIO all with PWM, 3 analog. Cheap and fast.",
    specs: { mcu: "RP2040", logic_v: 3.3, clock_mhz: 133, flash_kb: 2048, platform: "arduino-pico", fqbn: "rp2040:rp2040:rpipico", pio_board: "pico" },
    pins: picoPins(),
    geom: {
      g: "board",
      dims: { w: 51, d: 21, t: 1 },
      holes: [
        [-23.5, -5.7],
        [-23.5, 5.7],
        [23.5, -5.7],
        [23.5, 5.7],
      ],
      hole_d: 2.1,
      features: [
        { kind: "usb", x: -23.5, y: 0, w: 5.5, d: 8, h: 3 },
        { kind: "chip", x: 0, y: 0, w: 7, d: 7, h: 1 },
      ],
    },
    price_usd: 4,
    buy: [{ vendor: "Raspberry Pi", url: "https://www.raspberrypi.com/products/raspberry-pi-pico/" }, { vendor: "Marketplace", search: "Raspberry Pi Pico RP2040" }],
    source: "https://datasheets.raspberrypi.com/pico/pico-datasheet.pdf",
  },
  {
    id: "skr_mini_e3_v3",
    kind: "controller",
    name: "BIGTREETECH SKR Mini E3 V3.0",
    maker: "BIGTREETECH",
    summary: "32-bit 3D printer board (STM32G0B1) with four TMC2209 drivers, hotend and bed heater outputs, 3 fans, endstops and a BLTouch port. 12 or 24 V.",
    specs: { mcu: "STM32G0B1RET6", logic_v: 3.3, drivers: 4, driver: "TMC2209", driver_rsense: 0.11, platform: "klipper", firmware: "klipper, marlin", klipper_mcu: "stm32g0b1", marlin_board: "BOARD_BTT_SKR_MINI_E3_V3_0", marlin_env: "STM32G0B1RE_btt", vin_min: 12, vin_max: 24 },
    pins: skrMiniE3V3Pins(),
    geom: {
      g: "board",
      dims: { w: 103.75, d: 70.25, t: 1.6 },
      // Ender-3 pattern, from BTT's dimension drawing (edge offsets ±0.2 mm)
      holes: [
        [-28.45, 31.94],
        [33.7, 31.94],
        [-46.27, -3.04],
        [-14.47, -5.69],
        [49.38, -32.52],
      ],
      hole_d: 3.2,
      features: [
        { kind: "terminal", x: -31.5, y: -29.7, w: 34, d: 10, h: 12 },
        // the header row stops short of the mounting hole by the top-left corner
        { kind: "header", x: 2, y: 30, w: 53, d: 6, h: 7 },
        { kind: "chip", x: 5, y: 0, w: 10, d: 10, h: 1.5 },
        { kind: "heatsink", x: -7, y: 17, w: 83, d: 10, h: 4 },
        { kind: "usb", x: 49, y: 10, w: 9, d: 9, h: 3.5 },
      ],
    },
    price_usd: 49.85,
    buy: [{ vendor: "BIGTREETECH", url: "https://biqu.equipment/products/bigtreetech-skr-mini-e3-v2-0-32-bit-control-board-for-ender-3" }, { vendor: "Marketplace", search: "BIGTREETECH SKR Mini E3 V3.0" }],
    source: "https://github.com/bigtreetech/BIGTREETECH-SKR-mini-E3",
    notes: [
      "Runs Klipper (needs a Linux host such as a Raspberry Pi) or Marlin (on its own): set flavor in the firmware block. Not RepRapFirmware.",
      "Some boards ship with the STM32G0B0 chip instead of G0B1: pick the chip printed on yours in Klipper's menuconfig.",
      "BTT publishes no driver current limit. Its 0.11 Ω sense resistors cap the TMC2209s at about 1.77 A RMS; keep run_current at or below 1.0 A without a fan on the drivers.",
      "One 20 A input fuse covers everything: bed, hotend, motors and fans together.",
    ],
  },
  {
    id: "duet3_mini5plus",
    kind: "controller",
    name: "Duet 3 Mini 5+ (WiFi)",
    maker: "Duet3D",
    summary: "32-bit 3D printer board (ATSAME54) running RepRapFirmware: five TMC2209 drivers, bed and two hotend heater outputs, 4 fan outputs, 3 thermistor inputs, 7 IO ports, Wi-Fi web interface. 12 or 24 V.",
    specs: { mcu: "ATSAME54P20A", logic_v: 3.3, clock_mhz: 120, drivers: 5, driver: "TMC2209", platform: "reprapfirmware", firmware: "reprapfirmware", vin_min: 11, vin_max: 25 },
    pins: duet3Mini5PlusPins(),
    geom: {
      g: "board",
      // Duet 2 WiFi footprint (Duet3D: same outline and mounting holes): 123 × 100 mm, holes 4 mm in from the edges
      dims: { w: 123, d: 100, t: 1.6 },
      holes: [
        [-57.5, -46],
        [57.5, -46],
        [-57.5, 46],
        [57.5, 46],
      ],
      hole_d: 4,
      features: [
        { kind: "terminal", x: -40, y: -42, w: 40, d: 10, h: 12 },
        { kind: "header", x: 20, y: 42, w: 70, d: 7, h: 9 },
        { kind: "chip", x: 0, y: 0, w: 14, d: 14, h: 1.5 },
        { kind: "usb", x: 58, y: 10, w: 9, d: 8, h: 3.5 },
      ],
    },
    price_usd: 149.8,
    buy: [{ vendor: "Duet3D", url: "https://www.duet3d.com/Duet3Mini5plus" }, { vendor: "Marketplace", search: "Duet 3 Mini 5+ WiFi" }],
    source: "https://docs.duet3d.com/Duet3D_hardware/Duet_3_family/Duet_3_Mini_5+_Hardware_Overview",
    notes: [
      "Runs RepRapFirmware 3 on its own (no host computer): set it up from the Duet Web Control page over Wi-Fi.",
      "Ports are named as on the board: DRIVER_0 to DRIVER_4 for motors, OUT_0 (bed), OUT_1 and OUT_2 (heaters), OUT_3 to OUT_6 (fans), TEMP_0 to TEMP_2, IO_0 to IO_6 (IO_3 here takes the BLTouch).",
      "Fan outputs come in pairs with a voltage jumper: VIN for fans of the supply voltage, 12 V for 12 V fans (800 mA for all of them).",
      "Some resellers list the Mini 5+ as end of life: check stock before building around it.",
    ],
  },
  {
    id: "rpi_zero_2w",
    kind: "host",
    name: "Raspberry Pi Zero 2 W",
    maker: "Raspberry Pi",
    mpn: "SC0510",
    summary: "Small Linux computer with Wi-Fi. Runs Klipper and its web interface for a 3D printer.",
    specs: { os: "Raspberry Pi OS Lite", ram_mb: 512 },
    pins: [pwrIn("V5", 4.75, 5.25, { label: "5V (micro USB or GPIO 2/4)", vabs: 5.5, draw: 0.6 }), gnd(), port("USB", "usb", "sink", { label: "USB to the printer board" })],
    geom: {
      g: "board",
      dims: { w: 65, d: 30, t: 1.4 },
      holes: [
        [-29, -11.5],
        [-29, 11.5],
        [29, -11.5],
        [29, 11.5],
      ],
      hole_d: 2.75,
      features: [
        { kind: "chip", x: 0, y: 0, w: 14, d: 14, h: 1.4 },
        { kind: "socket", x: -27, y: 0, w: 12, d: 12, h: 1.5 },
      ],
    },
    price_usd: 15,
    buy: [{ vendor: "Raspberry Pi", url: "https://www.raspberrypi.com/products/raspberry-pi-zero-2-w/" }, { vendor: "Marketplace", search: "Raspberry Pi Zero 2 W" }],
    source: "https://www.raspberrypi.com/products/raspberry-pi-zero-2-w/",
    notes: ["Also needs a 16 GB+ microSD card."],
  },

  // ---- DC motor drivers ----
  {
    id: "l298n",
    kind: "motor_driver",
    name: "L298N dual H-bridge module",
    generic: true,
    summary: "Two DC motors up to 2 A each, 5 to 35 V. Cheap but drops about 3 V and runs hot.",
    specs: { channels: 2, i_cont: 2, i_peak: 3, v_min: 5, v_max: 35, v_drop: 3, control: "in1_in2_en", pwm_khz_max: 25 },
    pins: l298nPins,
    geom: { g: "board", dims: { w: 43, d: 43, t: 1.6 }, holes: [[-18.5, -18.5], [-18.5, 18.5], [18.5, -18.5], [18.5, 18.5]], hole_d: 3, color: "#b3261e", features: [{ kind: "heatsink", x: 0, y: 8, w: 23, d: 16, h: 25 }, { kind: "terminal", x: 0, y: -18, w: 22, d: 7, h: 10 }] },
    price_usd: 4,
    buy: [{ vendor: "Marketplace", search: "L298N motor driver module" }],
    notes: ["The bipolar bridge wastes 2 to 5 V: a 12 V supply gives the motor about 9 V at 1 A and about 7 V at 2 A."],
  },
  {
    id: "tb6612fng",
    kind: "motor_driver",
    name: "TB6612FNG dual motor driver carrier",
    maker: "Pololu",
    mpn: "713",
    summary: "Two small DC motors, 1 A each (3 A peak), 4.5 to 13.5 V, 2.7 to 5.5 V logic. Efficient MOSFET bridge.",
    specs: { channels: 2, i_cont: 1, i_peak: 3, v_min: 4.5, v_max: 13.5, control: "in1_in2_pwm", pwm_khz_max: 100 },
    pins: tb6612Pins,
    geom: { g: "board", dims: { w: 15.2, d: 20.3, t: 1.6 }, features: [{ kind: "chip", x: 0, y: 0, w: 6, d: 6, h: 1.2 }, { kind: "header", x: 6.35, y: 0, w: 2.5, d: 18, h: 2.5 }, { kind: "header", x: -6.35, y: 0, w: 2.5, d: 18, h: 2.5 }] },
    price_usd: 4.95,
    buy: [{ vendor: "Pololu", url: "https://www.pololu.com/product/713" }, { vendor: "Marketplace", search: "TB6612FNG motor driver" }],
    source: "https://www.pololu.com/product/713",
  },
  {
    id: "bts7960",
    kind: "motor_driver",
    name: "BTS7960 43 A H-bridge module (IBT-2)",
    generic: true,
    summary: "One big DC motor, about 15 A continuous with its heatsink (43 A chip limit), 6 to 27 V, built-in current sense. 3.3 or 5 V logic.",
    specs: { channels: 1, i_cont: 15, i_peak: 43, v_min: 6, v_max: 27, control: "rpwm_lpwm", current_sense_v_per_a: 1.18, pwm_khz_max: 25 },
    pins: bts7960Pins,
    geom: { g: "board", dims: { w: 50, d: 50, t: 1.6 }, holes: [[-21.5, -21.5], [-21.5, 21.5], [21.5, -21.5], [21.5, 21.5]], hole_d: 3, color: "#1f3a7a", features: [{ kind: "heatsink", x: 0, y: 2, w: 40, d: 40, h: 26 }, { kind: "terminal", x: -20, y: -20, w: 9, d: 9, h: 11 }, { kind: "header", x: 18, y: 0, w: 2.5, d: 20, h: 8.5 }] },
    price_usd: 9,
    buy: [{ vendor: "Marketplace", search: "BTS7960 IBT-2 43A motor driver" }],
    notes: ["The 43 A figure is the chip's peak. Treat 15 A as the continuous limit of the common IBT-2 board and its heatsink."],
    tests: ["Run the motor at full load for 10 minutes and check the heatsink stays below about 70 °C."],
  },
  {
    id: "cytron_mdd10a",
    kind: "motor_driver",
    name: "Cytron MDD10A dual 10 A motor driver",
    maker: "Cytron",
    mpn: "MDD10A",
    summary: "Two DC motors, 10 A each (30 A peak for 10 s), 5 to 30 V, PWM + DIR inputs, 3.3 V and 5 V logic.",
    specs: { channels: 2, i_cont: 10, i_peak: 30, v_min: 5, v_max: 30, control: "pwm_dir", pwm_khz_max: 20 },
    pins: mdd10aPins,
    geom: { g: "board", dims: { w: 84.5, d: 62, t: 1.6 }, holes: [[-38, -27], [-38, 27], [38, -27], [38, 27]], hole_d: 3.2, color: "#1b1b1b", features: [{ kind: "terminal", x: 0, y: -25, w: 50, d: 8, h: 11 }, { kind: "chip", x: -15, y: 5, w: 20, d: 15, h: 3 }, { kind: "chip", x: 15, y: 5, w: 20, d: 15, h: 3 }] },
    price_usd: 28,
    buy: [{ vendor: "Cytron", url: "https://www.cytron.io/p-10amp-5v-30v-dc-motor-driver-2-channels" }, { vendor: "Marketplace", search: "Cytron MDD10A" }],
    source: "https://www.cytron.io/p-10amp-5v-30v-dc-motor-driver-2-channels",
  },
  {
    id: "cytron_md10c",
    kind: "motor_driver",
    name: "Cytron MD10C 13 A motor driver",
    maker: "Cytron",
    mpn: "MD10C",
    summary: "One DC motor, 13 A continuous (30 A peak), 5 to 30 V, PWM + DIR, 3.3 or 5 V logic.",
    specs: { channels: 1, i_cont: 13, i_peak: 30, v_min: 5, v_max: 30, control: "pwm_dir", pwm_khz_max: 20 },
    pins: md10cPins,
    geom: { g: "board", dims: { w: 75, d: 43, t: 1.6 }, holes: [[-33.5, -17.5], [-33.5, 17.5], [33.5, -17.5], [33.5, 17.5]], hole_d: 3.2, color: "#1b1b1b", features: [{ kind: "terminal", x: 25, y: 0, w: 8, d: 30, h: 11 }, { kind: "chip", x: -5, y: 0, w: 22, d: 16, h: 3 }] },
    price_usd: 15,
    buy: [{ vendor: "Cytron", url: "https://www.cytron.com.my/p-md10c" }, { vendor: "Marketplace", search: "Cytron MD10C" }],
    source: "https://www.cytron.com.my/p-md10c",
  },
  {
    id: "pololu_g2_18v17",
    kind: "motor_driver",
    name: "Pololu G2 high-power motor driver 18v17",
    maker: "Pololu",
    mpn: "2991",
    summary: "One DC motor, 17 A continuous (40 A current limit), 6.5 to 30 V (24 V or less recommended), PWM + DIR, 1.8 to 5 V logic, current sense 20 mV/A. Only 33 × 20 mm, 3.3 g.",
    specs: { channels: 1, i_cont: 17, i_peak: 40, v_min: 6.5, v_max: 30, v_safe: 24, control: "pwm_dir", pwm_khz_max: 100, current_sense_v_per_a: 0.02, current_sense_offset_v: 0.05, current_sense_drive_only: true, mass_g: 3.3 },
    pins: [
      pwrIn("VIN", 6.5, 30, { vabs: 30, draw: 0.01, note: "Motor supply (reverse-voltage protected)" }),
      gnd("GND_PWR", "GND (power)"),
      gnd(),
      input("PWM", 5.5, 1.3, { needs: "pwm", required: true }),
      input("DIR", 5.5, 1.3, { required: true }),
      input("SLP", 5.5, 1.3, { note: "Pulled high on the board, so the driver is on by default; drive low to sleep" }),
      { id: "FLT", type: "out", v: 5, note: "Fault flag, open drain: pulled low on a fault" },
      { id: "CS", type: "analog_out", v: 3.3, note: "Current sense, about 20 mV per amp plus 50 mV (needs an ADC pin). Reads low while braking or current-limiting." },
      motorOut("OUTA", "A", 17, 40, "OUTA"),
      motorOut("OUTB", "A", 17, 40, "OUTB"),
    ],
    geom: { g: "board", dims: { w: 33, d: 20.3, t: 1.6 }, holes: [[-7.6, -7.85], [8.2, 7.85]], hole_d: 2.2, color: "#1f4fa3", features: [{ kind: "chip", x: 2, y: 0, w: 14, d: 12, h: 2 }, { kind: "terminal", x: -12, y: 0, w: 6, d: 18, h: 6 }] },
    price_usd: 44.95,
    buy: [{ vendor: "Pololu", url: "https://www.pololu.com/product/2991" }, { vendor: "Marketplace", search: "Pololu G2 18v17 motor driver" }],
    source: "https://www.pololu.com/product/2991",
    notes: ["Tiny enough to fit inside a 44 mm tube.", "Pololu recommends batteries of 18 V nominal or less (30 V is the absolute maximum).", "The VIN/GND/OUTA/OUTB holes are 5 mm apart: solder thick wires straight in, or use the supplied terminal block.", "Mounting holes are Ø2.18 mm on opposite corners, 15.75 mm apart both ways: check the diagonal on your board before drilling."],
  },
  {
    id: "drv8833",
    kind: "motor_driver",
    name: "DRV8833 dual motor driver carrier",
    maker: "Pololu",
    mpn: "2130",
    summary: "Two small DC motors, 1.2 A each (2 A peak), 2.7 to 10.8 V. For small battery robots.",
    specs: { channels: 2, i_cont: 1.2, i_peak: 2, v_min: 2.7, v_max: 10.8, control: "in1_in2_pwm_both", pwm_khz_max: 50 },
    pins: drv8833Pins,
    geom: { g: "board", dims: { w: 20.3, d: 12.7, t: 1.6 }, features: [{ kind: "chip", x: 0, y: 0, w: 5, d: 4.5, h: 1 }] },
    price_usd: 10.95,
    buy: [{ vendor: "Pololu", url: "https://www.pololu.com/product/2130" }, { vendor: "Marketplace", search: "DRV8833 motor driver" }],
    source: "https://www.pololu.com/product/2130",
  },

  // ---- servo drivers ----
  {
    id: "pca9685_servo_16",
    kind: "motor_driver",
    name: "PCA9685 16-channel 12-bit PWM servo driver board (assembled)",
    generic: true,
    summary: "Sixteen servo outputs from two I2C wires (0x40): servo and ESC leads plug straight onto its 3-pin channels, with no soldering. Each channel is GND, V+ and the pulse. The logic runs from VCC (the controller's 3.3 V); servo power comes in on V+, from the screw terminal or from a BEC lead plugged onto any channel. With VCC off its outputs stop, and it comes back asleep with every output off. 62.5 x 25.4 mm, four 3 mm holes.",
    specs: { driver: "PCA9685", iface: "i2c", i2c_addr: "0x40", channels: 16, resolution_bits: 12, osc_mhz: 25, v_min: 2.3, v_max: 5.5, servo_v_max: 6, mass_g: 9 },
    pins: [
      pwrIn("VCC", 2.3, 5.5, { label: "VCC", vabs: 6, draw: 0.006, note: "Logic supply: the controller's logic voltage (3.3 V for an ESP32), never the servo supply. The board's I2C pull-ups go to it" }),
      gnd(),
      { id: "SCL", type: "in", vmax: 5.5, vih: 2.0, bus: "i2c_scl", required: true },
      { id: "SDA", type: "in", vmax: 5.5, vih: 2.0, bus: "i2c_sda", required: true },
      input("OE", 5.5, 2.0, { label: "OE", note: "Output enable, pulled low on the board (outputs on): leave it open. High turns every output off" }),
      pwrIn("VP", 4.5, 6, { label: "V+", vabs: 10, draw: 0, note: "Servo power: 5 to 6 V on the screw terminal, or from a BEC lead plugged onto a channel. Every channel's middle pin is on it" }),
      ...Array.from({ length: 16 }, (_, k): PinDef => ({ id: `P${k}`, type: "out", v: 3.3, vref: "VCC", label: `PWM ${k}`, note: k === 0 ? "Pulse out, at VCC's level, through 220 Ω" : undefined })),
    ],
    // every channel is a column of three pins: GND by the board's edge, V+ in the middle, the pulse inside
    spots: [
      ...Array.from({ length: 16 }, (_, k): SpotDef[] => [{ id: `G${k}`, pin: "GND", label: `channel ${k}: GND` }, { id: `V${k}`, pin: "VP", label: `channel ${k}: V+` }]).flat(),
      { id: "T_VP", pin: "VP", label: "power terminal: V+" },
      { id: "T_GND", pin: "GND", label: "power terminal: GND" },
    ],
    conns: [
      ...Array.from({ length: 16 }, (_, k): ConnDef => ({ id: `CH${k}`, name: `channel ${k}`, pins: [`G${k}`, `V${k}`, `P${k}`], how: "The plug's dark wire (brown or black) goes on the row by the board's edge, the light one (orange, yellow or white) on the inside row." })),
      { id: "POWER", name: "power terminal", pins: ["T_VP", "T_GND"], how: "Loosen the screw, push the bare end in under the clamp and tighten. Follow the + and − printed by the terminals." },
    ],
    // sizes from Adafruit's board (product 815), which the assembled ones copy: 2.45 x 1.0 in, holes 2.2 x 0.75 in apart.
    // The channels are four blocks of four with one pin's gap between blocks; the 6-pin control header is a
    // right-angle one at the -X end (GND, OE, SCL, SDA, VCC, V+ from +Y). The rest as on the common blue assembled
    // board (silkscreen "PCA9685 V1246"): the green 2-way power terminal just right of the middle of +Y, the chip
    // standing across the board under it, the 1000 µF capacitor by the control header's corner
    geom: {
      g: "board",
      dims: { w: 62.5, d: 25.4, t: 1.6 },
      holes: [
        [-27.94, -9.525],
        [27.94, -9.525],
        [-27.94, 9.525],
        [27.94, 9.525],
      ],
      hole_d: 3,
      features: [
        { kind: "chip", x: 0.7, y: 0.75, w: 6.4, d: 9, h: 1.1 },
        { kind: "terminal", x: 2.2, y: 8.75, w: 10.16, d: 7, h: 10 },
        { kind: "header", x: -19.05, y: -7.62, w: 10.16, d: 7.62, h: 8.5 },
        { kind: "header", x: -6.35, y: -7.62, w: 10.16, d: 7.62, h: 8.5 },
        { kind: "header", x: 6.35, y: -7.62, w: 10.16, d: 7.62, h: 8.5 },
        { kind: "header", x: 19.05, y: -7.62, w: 10.16, d: 7.62, h: 8.5 },
        { kind: "header", x: -30, y: 0, w: 2.5, d: 15.24, h: 2.5 },
      ],
      color: "#1d4f9c",
    },
    price_usd: 8,
    buy: [{ vendor: "Phipps Electronics (AU)", url: "https://www.phippselectronics.com/product/pca9685-16-channel-12-bit-pwm-servo-driver-i2c-interface/" }, { vendor: "Marketplace", search: "PCA9685 16 channel servo driver board assembled headers" }],
    source: "https://learn.adafruit.com/16-channel-pwm-servo-driver/pinouts",
    notes: [
      "Buy one with its pin headers and terminal block already fitted (most are; Adafruit's own, product 815, comes with them loose).",
      "The assembled boards differ a little: follow the names printed by the pins and the + and − by the terminal, and check the hole spacing before printing a mount.",
      "Its I2C pull-ups are 10 kΩ to VCC, so VCC must be the controller's logic voltage.",
      "It starts asleep with every output off; the firmware sets 50 Hz and wakes it.",
    ],
  },

  // ---- stepper drivers ----
  {
    id: "a4988",
    kind: "stepper_driver",
    name: "A4988 stepper driver carrier",
    maker: "Pololu",
    mpn: "1182",
    summary: "One bipolar stepper, about 1 A per phase without a heatsink (2 A with good cooling), 8 to 35 V. STEP/DIR.",
    specs: { i_cont: 1, i_peak: 2, v_min: 8, v_max: 35, microsteps: 16, control: "step_dir" },
    pins: stepstickPins(8, 35, 1, 2),
    geom: { g: "board", dims: { w: 15.2, d: 20.3, t: 1.6 }, features: [{ kind: "chip", x: 0, y: 0, w: 5, d: 5, h: 1 }, { kind: "header", x: 6.35, y: 0, w: 2.5, d: 20, h: 2.5 }, { kind: "header", x: -6.35, y: 0, w: 2.5, d: 20, h: 2.5 }] },
    price_usd: 9,
    buy: [{ vendor: "Pololu", url: "https://www.pololu.com/product/1182" }, { vendor: "Marketplace", search: "A4988 stepper driver" }],
    source: "https://www.pololu.com/product/1182",
  },
  {
    id: "drv8825",
    kind: "stepper_driver",
    name: "DRV8825 stepper driver carrier",
    maker: "Pololu",
    mpn: "2133",
    summary: "One bipolar stepper, about 1.5 A per phase without a heatsink (2.2 A with cooling), 8.2 to 45 V, up to 1/32 step.",
    specs: { i_cont: 1.5, i_peak: 2.2, v_min: 8.2, v_max: 45, microsteps: 32, control: "step_dir" },
    pins: stepstickPins(8.2, 45, 1.5, 2.2, { vdd: false, vih: 2.2, vmaxIn: 5.25 }),
    geom: { g: "board", dims: { w: 15.2, d: 20.3, t: 1.6 }, features: [{ kind: "chip", x: 0, y: 0, w: 5, d: 5, h: 1 }, { kind: "header", x: 6.35, y: 0, w: 2.5, d: 20, h: 2.5 }, { kind: "header", x: -6.35, y: 0, w: 2.5, d: 20, h: 2.5 }] },
    price_usd: 15.95,
    buy: [{ vendor: "Pololu", url: "https://www.pololu.com/product/2133" }, { vendor: "Marketplace", search: "DRV8825 stepper driver" }],
    source: "https://www.pololu.com/product/2133",
  },
  {
    id: "tmc2209",
    kind: "stepper_driver",
    name: "TMC2209 stepper driver (StepStick)",
    maker: "BIGTREETECH",
    summary: "Quiet stepper driver, 2 A RMS (2.8 A peak), 4.75 to 29 V, STEP/DIR with UART configuration.",
    specs: { i_cont: 2, i_peak: 2.8, v_min: 4.75, v_max: 29, microsteps: 256, control: "step_dir", uart: true },
    pins: stepstickPins(4.75, 29, 2, 2.8, { uart: true }),
    geom: { g: "board", dims: { w: 15.2, d: 20.3, t: 1.6 }, features: [{ kind: "heatsink", x: 0, y: 0, w: 9, d: 9, h: 9 }] },
    price_usd: 8,
    buy: [{ vendor: "BIGTREETECH", url: "https://biqu.equipment/products/bigtreetech-tmc2209-stepper-motor-driver-for-3d-printer-board-vs-tmc2208" }, { vendor: "Marketplace", search: "BIGTREETECH TMC2209 V1.3" }],
    source: "https://www.analog.com/en/products/tmc2209.html",
  },

  // ---- power ----
  {
    id: "lipo_3s_5000",
    kind: "battery",
    name: "3S LiPo 11.1 V 5000 mAh 50C (XT60)",
    generic: true,
    summary: "11.1 V nominal (9.9 to 12.6 V), 5 Ah, about 55 Wh. The XT60 plug limits it to 30 A continuous (60 A bursts). Needs a balance charger.",
    specs: { cells: 3, chemistry: "LiPo", v_nom: 11.1, v_max: 12.6, v_min: 9.9, capacity_mah: 5000, c_rating: 50, i_cont: 30, energy_wh: 55.5, connector: "XT60", mass_g: 381 },
    pins: batteryPins(11.1, 9.9, 12.6, 30),
    geom: { g: "box", style: "lipo", dims: { w: 139, d: 43.5, h: 30.5, r: 3, band: 18 }, color: "#1d2128", color2: "#d4382c", material: "ABS" },
    price_usd: 40,
    buy: [{ vendor: "Marketplace", search: "3S LiPo 11.1V 5000mAh 50C XT60" }],
    notes: ["Charge with a LiPo balance charger and never below 3.3 V per cell.", "Add a fuse and a switch on the positive lead."],
  },
  {
    id: "lipo_3s_2200",
    kind: "battery",
    name: "3S LiPo 11.1 V 2200 mAh 30C (XT60)",
    generic: true,
    summary: "11.1 V nominal (9.9 to 12.6 V), 2.2 Ah, about 24 Wh, small enough for a 44 mm tube. 30 A continuous through its XT60. Needs a balance charger.",
    specs: { cells: 3, chemistry: "LiPo", v_nom: 11.1, v_max: 12.6, v_min: 9.9, capacity_mah: 2200, c_rating: 30, i_cont: 30, energy_wh: 24.4, connector: "XT60", mass_g: 168 },
    pins: batteryPins(11.1, 9.9, 12.6, 30),
    geom: { g: "box", style: "lipo", dims: { w: 106, d: 34, h: 21, r: 3, band: 16 }, color: "#1d2128", color2: "#d4382c", material: "ABS" },
    price_usd: 22,
    buy: [{ vendor: "Marketplace", search: "3S LiPo 11.1V 2200mAh 30C XT60" }],
    notes: ["Charge with a LiPo balance charger and never below 3.3 V per cell.", "Add a fuse and a switch on the positive lead."],
  },
  {
    id: "lipo_4s_5000",
    kind: "battery",
    name: "4S LiPo 14.8 V 5000 mAh 50C (XT60)",
    generic: true,
    summary: "14.8 V nominal (13.2 to 16.8 V), 5 Ah, about 74 Wh. 30 A continuous through the XT60 plug.",
    specs: { cells: 4, chemistry: "LiPo", v_nom: 14.8, v_max: 16.8, v_min: 13.2, capacity_mah: 5000, c_rating: 50, i_cont: 30, energy_wh: 74, connector: "XT60", mass_g: 436 },
    pins: batteryPins(14.8, 13.2, 16.8, 30),
    geom: { g: "box", style: "lipo", dims: { w: 137, d: 43, h: 34, r: 3, band: 20 }, color: "#1d2128", color2: "#d4382c", material: "ABS" },
    price_usd: 55,
    buy: [{ vendor: "Marketplace", search: "4S LiPo 14.8V 5000mAh 50C XT60" }],
    notes: ["Charge with a LiPo balance charger and never below 3.3 V per cell.", "Add a fuse and a switch on the positive lead."],
  },
  {
    id: "lipo_4s_5000_xt90",
    kind: "battery",
    name: "4S LiPo 14.8 V 5000 mAh 50C (XT90)",
    generic: true,
    summary: "14.8 V nominal (13.2 to 16.8 V), 5 Ah, about 74 Wh, with an XT90 plug and 10 AWG leads: 60 A continuous, for ESCs and fans above 40 A.",
    specs: { cells: 4, chemistry: "LiPo", v_nom: 14.8, v_max: 16.8, v_min: 13.2, capacity_mah: 5000, c_rating: 50, i_cont: 60, energy_wh: 74, connector: "XT90", mass_g: 540 },
    pins: batteryPins(14.8, 13.2, 16.8, 60),
    geom: { g: "box", style: "lipo", dims: { w: 158, d: 48, h: 37, r: 3, band: 22 }, color: "#1d2128", color2: "#d4382c", material: "ABS" },
    price_usd: 70,
    buy: [{ vendor: "Hobbytech Toys (AU)", url: "https://hobbytechtoys.com.au/search?q=4s%205000mah%20xt90" }],
    notes: ["Charge with a LiPo balance charger in a LiPo bag, and never run it below 3.3 V per cell.", "Fuse the positive lead next to the plug."],
  },
  {
    id: "lipo_4s_1800_xt60",
    kind: "battery",
    name: "CNHL Ministar 4S LiPo 14.8 V 1800 mAh 120C (XT60)",
    maker: "CNHL",
    mpn: "Ministar 1800mAh 4S 120C",
    summary: "14.8 V nominal (13.2 to 16.8 V), 1.8 Ah, about 27 Wh, 86 x 38.5 x 34 mm, 209 g. 120C pack (240C bursts): the XT60 plug, not the cells, limits it, to about 30 A continuous and 60 A in bursts.",
    specs: { cells: 4, chemistry: "LiPo", v_nom: 14.8, v_max: 16.8, v_min: 13.2, capacity_mah: 1800, c_rating: 120, i_cont: 30, i_burst: 60, energy_wh: 26.6, connector: "XT60", mass_g: 209 },
    pins: batteryPins(14.8, 13.2, 16.8, 30),
    geom: { g: "box", style: "lipo", dims: { w: 86, d: 38.5, h: 34, r: 3, band: 18 }, color: "#1d2128", color2: "#e3342f", material: "ABS" },
    price_usd: 25,
    buy: [{ vendor: "Phaser FPV (AU)", url: "https://phaserfpv.com.au/products/cnhl-ministar-1800mah-4s-lipo-battery-120c" }],
    notes: ["Charge with a 4S balance charger in a LiPo bag, store at 3.8 V per cell and never run it below 3.3 V per cell.", "Fuse the positive lead next to the plug."],
  },
  {
    id: "lipo_6s_1300_xt60",
    kind: "battery",
    name: "CNHL Ministar 6S LiPo 22.2 V 1300 mAh 120C (XT60)",
    maker: "CNHL",
    mpn: "Ministar 1300mAh 6S 120C",
    summary: "22.2 V nominal (19.8 to 25.2 V), 1.3 Ah, about 29 Wh, 78 x 34 x 50 mm, 246 g. 120C pack (240C bursts): the XT60 plug, not the cells, limits it, to about 30 A continuous and 60 A in bursts.",
    specs: { cells: 6, chemistry: "LiPo", v_nom: 22.2, v_max: 25.2, v_min: 19.8, capacity_mah: 1300, c_rating: 120, i_cont: 30, i_burst: 60, energy_wh: 28.9, connector: "XT60", mass_g: 246 },
    pins: batteryPins(22.2, 19.8, 25.2, 30),
    // its own 12 AWG lead with the XT60 on it (the lead's length is assumed), and the balance lead for the charger
    conns: [{ id: "LEAD", name: "lead", pins: ["POS", "NEG"], lead: { mm: 80, gauge: 12, colors: ["red", "black"], insulation: "silicone", end: "XT60 socket" } }],
    geom: { g: "box", style: "lipo", dims: { w: 78, d: 34, h: 50, r: 3, band: 18 }, color: "#1d2128", color2: "#e3342f", material: "ABS" },
    price_usd: 28,
    buy: [{ vendor: "Phaser FPV (AU)", url: "https://phaserfpv.com.au/products/chinahobbyline-1300mah-6s-120c-lipo-battery-xt60-dg" }],
    notes: ["Charge with a 6S balance charger in a LiPo bag, store at 3.8 V per cell and never run it below 3.3 V per cell.", "Fuse the positive lead next to the plug.", "Shipped as dangerous goods: road freight only."],
  },
  {
    id: "lipo_6s_5000",
    kind: "battery",
    name: "6S LiPo 22.2 V 5000 mAh 50C (XT60)",
    generic: true,
    summary: "22.2 V nominal (19.8 to 25.2 V), 5 Ah, about 111 Wh. For 24 V motors.",
    specs: { cells: 6, chemistry: "LiPo", v_nom: 22.2, v_max: 25.2, v_min: 19.8, capacity_mah: 5000, c_rating: 50, i_cont: 30, energy_wh: 111, connector: "XT60", mass_g: 735 },
    pins: batteryPins(22.2, 19.8, 25.2, 30),
    geom: { g: "box", style: "lipo", dims: { w: 163, d: 45, h: 44, r: 3, band: 24 }, color: "#1d2128", color2: "#d4382c", material: "ABS" },
    price_usd: 85,
    buy: [{ vendor: "Marketplace", search: "6S LiPo 22.2V 5000mAh XT60" }],
    notes: ["Charge with a LiPo balance charger.", "Add a fuse and a switch on the positive lead."],
  },
  {
    id: "lrs_350_24",
    kind: "psu",
    name: "Mean Well LRS-350-24 (24 V 14.6 A)",
    maker: "Mean Well",
    mpn: "LRS-350-24",
    summary: "Enclosed 350 W mains supply, 24 V at 14.6 A, 90 to 132 or 180 to 264 V AC (set by a switch). The usual 3D printer supply.",
    specs: { v_out: 24, i_out: 14.6, power_w: 350, v_in: "90-132 / 180-264 V AC (switch)" },
    pins: [pwrOut("V_PLUS", 24, 14.6, { label: "+V" }), gnd("V_MINUS", "−V"), { id: "AC_L", type: "passive", label: "L (mains)", note: "Mains live: use an IEC inlet with fuse and switch" }, { id: "AC_N", type: "passive", label: "N (mains)" }, { id: "FG", type: "passive", label: "Earth" }],
    geom: { g: "box", dims: { w: 215, d: 115, h: 30, r: 1 }, color: "#b7bcc4", material: "Steel", holes: [[-75, -25], [-75, 25], [75, -25], [75, 25]], hole_d: 3.3 },
    price_usd: 40,
    buy: [{ vendor: "Mean Well (DigiKey)", url: "https://www.digikey.com/en/products/result?keywords=LRS-350-24" }, { vendor: "Marketplace", search: "Mean Well LRS-350-24" }],
    source: "https://www.meanwell.com/Upload/PDF/LRS-350/LRS-350-SPEC.PDF",
    notes: ["Mains wiring can kill. Use an IEC inlet with a fused switch, an earth to the frame, and cover the terminals."],
  },
  {
    id: "lrs_150_12",
    kind: "psu",
    name: "Mean Well LRS-150-12 (12 V 12.5 A)",
    maker: "Mean Well",
    mpn: "LRS-150-12",
    summary: "Enclosed 150 W mains supply, 12 V at 12.5 A, 85 to 264 V AC. For 12 V motors that need more than a plug-in adapter gives, starting current included.",
    specs: { v_out: 12, i_out: 12.5, power_w: 150, v_in: "85-264 V AC" },
    pins: [pwrOut("V_PLUS", 12, 12.5, { label: "+V" }), gnd("V_MINUS", "−V"), { id: "AC_L", type: "passive", label: "L (mains)", note: "Mains live: use an IEC inlet with fuse and switch" }, { id: "AC_N", type: "passive", label: "N (mains)" }, { id: "FG", type: "passive", label: "Earth" }],
    geom: { g: "box", dims: { w: 159, d: 97, h: 30, r: 1 }, color: "#b7bcc4", material: "Steel" },
    price_usd: 25,
    buy: [{ vendor: "Mean Well (DigiKey)", url: "https://www.digikey.com/en/products/result?keywords=LRS-150-12" }, { vendor: "Marketplace", search: "Mean Well LRS-150-12" }],
    source: "https://www.meanwell.com/Upload/PDF/LRS-150/LRS-150-SPEC.PDF",
    notes: ["Mains wiring can kill. Use an IEC inlet with a fused switch, an earth to the frame, and cover the terminals.", "Overload protection at 105 to 135 % of its rating, hiccup mode: it cuts out and restarts by itself once the overload goes."],
  },
  {
    id: "psu_12v_2a",
    kind: "psu",
    name: "12 V 2 A plug-in power supply (5.5 × 2.1 mm, centre +)",
    generic: true,
    summary: "Sealed desktop or wall adapter, 100 to 240 V AC in, 12 V 2 A out. The usual supply for an Arduino project with small motors, through a DC jack.",
    specs: { v_out: 12, i_out: 2, power_w: 24, plug: "5.5 × 2.1 mm centre positive" },
    pins: [pwrOut("VPOS", 12, 2, { label: "+12 V (centre)" }), gnd("VNEG", "0 V (sleeve)")],
    geom: { g: "brick", dims: { w: 80, d: 40, h: 30 }, color: "#1b1d21" },
    sim: { k: "supply", pos: "VPOS", neg: "VNEG", v: 12, r: 0.15 },
    external: true,
    price_usd: 8,
    buy: [{ vendor: "Marketplace", search: "12V 2A power adapter 5.5x2.1mm center positive" }],
    notes: ["Buy one with a safety mark (UL, CE, UKCA) from a known seller: it is the only mains part.", "Motors that stall draw far more than they do running: past about 2.6 A the adapter cuts out and the controller resets."],
  },
  {
    id: "psu_12v_5a",
    kind: "psu",
    name: "12 V 5 A plug-in power supply (5.5 × 2.1 mm, centre +)",
    generic: true,
    summary: "Sealed desktop adapter, 100 to 240 V AC in, 12 V 5 A out (60 W). For motors and LED lights together, starting current included, with no mains wiring inside the design.",
    specs: { v_out: 12, i_out: 5, power_w: 60, plug: "5.5 × 2.1 mm centre positive" },
    pins: [pwrOut("VPOS", 12, 5, { label: "+12 V (centre)" }), gnd("VNEG", "0 V (sleeve)")],
    geom: { g: "brick", dims: { w: 120, d: 50, h: 32 }, color: "#1b1d21" },
    sim: { k: "supply", pos: "VPOS", neg: "VNEG", v: 12, r: 0.08 },
    external: true,
    price_usd: 14,
    buy: [{ vendor: "Marketplace", search: "12V 5A power adapter 5.5x2.1mm center positive" }],
    notes: ["Buy one with a safety mark (UL, CE, UKCA) from a known seller: it is the only mains part.", "Past about 6.5 A it cuts out and restarts by itself."],
  },
  {
    id: "usb_c_power_5v",
    kind: "psu",
    name: "USB-C power input, 5 V 3 A (breakout board and charger)",
    generic: true,
    summary: "A USB-C socket breakout with the 5.1 kΩ CC resistors, so any USB-C phone charger gives it 5 V; rated with a 3 A charger. Powers 5 V logic, servos and small motors without a battery.",
    specs: { v_out: 5, i_out: 3, power_w: 15, plug: "USB-C" },
    pins: [pwrOut("VBUS", 5, 3, { label: "VBUS (5 V)" }), gnd("GND")],
    geom: { g: "board", dims: { w: 20, d: 16, t: 1.6 }, holes: [[-6.5, 4.5], [6.5, 4.5]], hole_d: 2.2, color: "#1d2128", features: [{ kind: "usb", x: 0, y: -5, w: 9, d: 7.5, h: 3.3 }] },
    sim: { k: "supply", pos: "VBUS", neg: "GND", v: 5, r: 0.1 },
    price_usd: 12,
    buy: [{ vendor: "Marketplace", search: "USB-C female breakout board 5.1k CC power" }, { vendor: "Marketplace", search: "USB-C charger 5V 3A" }],
    notes: ["Only a breakout with the two 5.1 kΩ CC resistors gets power from a USB-C charger: check the listing.", "A computer's USB port gives only 0.5 to 0.9 A: use a 3 A charger for motors and servos."],
  },
  {
    id: "lm2596",
    kind: "regulator",
    name: "LM2596 adjustable buck converter module",
    generic: true,
    summary: "Steps 4.5 to 40 V down to 1.25 to 35 V (set with the trim pot), about 2 A continuous (3 A peak). For 5 V logic from a battery.",
    specs: { v_in_min: 4.5, v_in_max: 40, v_out: 5, i_out: 2, efficiency: 0.85, adjustable: true },
    pins: [pwrIn("IN_POS", 6.5, 35, { label: "IN+", vabs: 40, draw: 0.005 }), gnd("IN_NEG", "IN−"), pwrOut("OUT_POS", 5, 2, { label: "OUT+", note: "Set to 5.0 V with a meter before connecting anything" }), gnd("OUT_NEG", "OUT−")],
    geom: { g: "board", dims: { w: 43, d: 21, t: 1.6 }, holes: [[-15, -7.5], [15, 7.5]], hole_d: 3, color: "#1d4fa0", features: [{ kind: "cap", x: -12, y: 2, w: 8, d: 8, h: 11 }, { kind: "chip", x: 4, y: -2, w: 12, d: 10, h: 7 }, { kind: "module", x: 14, y: 2, w: 9, d: 9, h: 12 }] },
    price_usd: 3,
    buy: [{ vendor: "Marketplace", search: "LM2596 buck converter module" }],
    tests: ["Set the output to 5.0 V with a multimeter before connecting the controller."],
  },
  {
    id: "d24v50f5",
    kind: "regulator",
    name: "Pololu 5 V 5 A step-down regulator D24V50F5",
    maker: "Pololu",
    mpn: "2851",
    summary: "Fixed 5 V at up to 5 A from 6 to 38 V input. Clean logic and servo power.",
    specs: { v_in_min: 6, v_in_max: 38, v_out: 5, i_out: 5, efficiency: 0.9 },
    pins: [pwrIn("VIN", 6, 38, { vabs: 40, draw: 0.002 }), gnd(), pwrOut("VOUT", 5, 5), { id: "EN", type: "in", vmax: 40, vih: 1.2, note: "Leave unconnected to run" }],
    geom: { g: "board", dims: { w: 17.8, d: 20.3, t: 1.6 }, holes: [[-6.73, -8.0], [6.73, 8.0]], hole_d: 2.18, features: [{ kind: "module", x: 0, y: 0, w: 10, d: 10, h: 7 }] },
    price_usd: 32.95,
    buy: [{ vendor: "Pololu", url: "https://www.pololu.com/product/2851" }],
    source: "https://www.pololu.com/product/2851",
  },
  {
    id: "d36v50f6",
    kind: "regulator",
    name: "Pololu 6 V 5.5 A step-down regulator D36V50F6",
    maker: "Pololu",
    mpn: "4092",
    summary: "Fixed 6 V at up to 5.5 A from 6.5 to 50 V input, reverse-voltage protected. Servo power for standard-size servos that give their rated torque at 6 V.",
    specs: { v_in_min: 6.5, v_in_max: 50, v_out: 6, i_out: 5.5, efficiency: 0.92, mass_g: 7 },
    pins: [pwrIn("VIN", 6.5, 50, { vabs: 50, draw: 0.004 }), gnd(), pwrOut("VOUT", 6, 5.5), { id: "EN", type: "in", vmax: 50, vih: 1.2, note: "Leave unconnected to run; pull low to turn the output off" }, { id: "PG", type: "out", v: 6, label: "PG", note: "Power good: open drain, low while the output is out of regulation" }],
    // 1 x 1 in board; three 2.2 mm holes for M2 screws (positions from the drill guide, assumed: check yours)
    geom: { g: "board", dims: { w: 25.4, d: 25.4, t: 1.6 }, holes: [[-10.16, -10.16], [10.16, -10.16], [-10.16, 10.16]], hole_d: 2.2, features: [{ kind: "module", x: 2, y: 2, w: 12, d: 12, h: 7.9 }] },
    price_usd: 36,
    buy: [{ vendor: "Core Electronics (AU)", url: "https://core-electronics.com.au/pololu-6v-5-5a-step-down-voltage-regulator-d36v50f6.html" }, { vendor: "Pololu", url: "https://www.pololu.com/product/4092" }],
    source: "https://www.pololu.com/product/4092",
    notes: ["The output current it can give falls with input voltage and heat: about 5 A continuous from 12 V in free air.", "Add a 1000 µF capacitor across VOUT and GND near the servos: their current comes in sharp pulses."],
  },
  {
    id: "buck_24v_5v_3a",
    kind: "regulator",
    name: "24 V to 5 V 3 A buck module (USB output)",
    generic: true,
    summary: "Fixed 5 V at 3 A from 9 to 36 V. Powers a Raspberry Pi from a 24 V printer supply.",
    specs: { v_in_min: 9, v_in_max: 36, v_out: 5, i_out: 3, efficiency: 0.9 },
    pins: [pwrIn("IN_POS", 9, 36, { label: "IN+", draw: 0.005 }), gnd("IN_NEG", "IN−"), pwrOut("OUT_POS", 5, 3, { label: "5V OUT" }), gnd("OUT_NEG", "GND OUT")],
    geom: { g: "board", dims: { w: 36, d: 26, t: 1.6 }, features: [{ kind: "module", x: 0, y: 0, w: 14, d: 14, h: 7 }, { kind: "usb", x: 14, y: 0, w: 14, d: 6, h: 7 }] },
    price_usd: 6,
    buy: [{ vendor: "Marketplace", search: "24V to 5V 3A buck converter module" }],
  },
  {
    id: "fuse_holder_atc",
    kind: "fuse",
    name: "Inline blade fuse holder (ATC/ATO) with fuse",
    generic: true,
    summary: "Protects the wiring after it from a short. Comes with a 20 A fuse: set rating: to what you fit, no more than the thinnest wire after it can carry.",
    specs: { rating_a: 20, v_max: 32 },
    pins: [{ id: "IN", type: "passive", through: "OUT", required: true }, { id: "OUT", type: "passive", through: "IN", required: true }],
    geom: { g: "box", dims: { w: 40, d: 14, h: 22, r: 2 }, color: "#20242a" },
    price_usd: 5,
    buy: [{ vendor: "Marketplace", search: "inline ATC blade fuse holder 12 AWG waterproof" }],
  },
  {
    id: "rocker_switch_20a",
    kind: "switch",
    name: "Rocker switch 20 A 12 V DC",
    generic: true,
    summary: "Main power switch for a battery machine.",
    specs: { rating_a: 20, v_max: 32 },
    pins: [{ id: "IN", type: "passive", through: "OUT", required: true }, { id: "OUT", type: "passive", through: "IN", required: true }],
    geom: { g: "box", dims: { w: 31, d: 25, h: 28, r: 2 }, color: "#c62828" },
    price_usd: 4,
    buy: [{ vendor: "Marketplace", search: "rocker switch 20A 12V DC SPST" }],
  },
  {
    id: "xt60_pair",
    kind: "connector",
    name: "XT60 connector pair",
    generic: true,
    summary: "Battery connector, 30 A continuous (60 A bursts).",
    specs: { rating_a: 30, rating_burst_a: 60 },
    pins: [{ id: "POS_A", type: "passive", through: "POS_B" }, { id: "POS_B", type: "passive", through: "POS_A" }, { id: "NEG_A", type: "passive", through: "NEG_B" }, { id: "NEG_B", type: "passive", through: "NEG_A" }],
    geom: { g: "box", style: "xt", dims: { w: 16, d: 8, h: 16, r: 1 }, color: "#e8b423" },
    price_usd: 2,
    buy: [{ vendor: "Marketplace", search: "XT60 connector pair" }],
  },
  {
    id: "xt60_pigtail",
    kind: "connector",
    name: "XT60 plug on a 12 AWG pigtail, 100 mm",
    generic: true,
    summary: "The mate of a battery's XT60 with 100 mm of 12 AWG silicone wire already soldered on: the battery plugs into it, and its two bare ends go on to the fuse and the speed controller. 30 A continuous (60 A bursts).",
    specs: { rating_a: 30, rating_burst_a: 60, mass_g: 13 },
    pins: [{ id: "POS_A", type: "passive", through: "POS_B" }, { id: "POS_B", type: "passive", through: "POS_A" }, { id: "NEG_A", type: "passive", through: "NEG_B" }, { id: "NEG_B", type: "passive", through: "NEG_A" }],
    conns: [
      { id: "PLUG", name: "XT60 plug", pins: ["POS_A", "NEG_A"], keyed: true, how: "It only fits one way round. Push until the two halves meet." },
      { id: "TAILS", name: "pigtail", pins: ["POS_B", "NEG_B"], lead: { mm: 100, gauge: 12, colors: ["red", "black"], insulation: "silicone", end: "bare end" } },
    ],
    geom: { g: "box", style: "xt", dims: { w: 16, d: 8, h: 16, r: 1 }, color: "#e8b423" },
    price_usd: 2.5,
    buy: [{ vendor: "Phaser FPV (AU)", url: "https://phaserfpv.com.au/products/xt60-male-with-sheath-connector-pigtail-10cm-12awg-silicon-wire" }],
  },
  {
    id: "xt60_male_solder",
    kind: "connector",
    name: "XT60 male plug with solder cups (bare)",
    generic: true,
    summary: "The mate of a battery's XT60 with nothing on it: a 12 AWG wire is soldered into each of its two gold cups and the joints are covered with heat-shrink. 30 A continuous (60 A bursts). Sold in male and female pairs; the male goes on what the battery plugs into.",
    specs: { rating_a: 30, rating_burst_a: 60, mass_g: 5, wire_awg_max: 12 },
    pins: [{ id: "POS_A", type: "passive", through: "POS_B" }, { id: "POS_B", type: "passive", through: "POS_A" }, { id: "NEG_A", type: "passive", through: "NEG_B" }, { id: "NEG_B", type: "passive", through: "NEG_A" }],
    conns: [{ id: "PLUG", name: "XT60 plug", pins: ["POS_A", "NEG_A"], keyed: true, how: "It only fits one way round. Push until the two halves meet." }],
    // drawn mated with the battery's plug, as the xt style draws a pair, with the male's two solder cups out of its back
    geom: { g: "box", style: "xt", dims: { w: 16, d: 8, h: 21, r: 1, cups: 5 }, color: "#e8b423" },
    price_usd: 3.7,
    buy: [{ vendor: "Core Electronics (AU)", url: "https://core-electronics.com.au/xt60-connector-male-female-pair-yellow.html" }],
    notes: [
      "Tin each cup and each wire end first, then hold the wire in the cup and heat both until the solder flows round it. Slide a 25 mm piece of 6 mm heat-shrink onto each wire before soldering and shrink it over the cup.",
      "Plug the female half onto it while soldering: it holds the pins straight if the plastic softens.",
    ],
  },
  {
    id: "fuse_holder_atc_inline_wp",
    kind: "fuse",
    name: "Waterproof inline blade fuse holder (ATO/ATC), 12 AWG leads, 30 A",
    generic: true,
    summary: "A sealed black holder for one standard (ATO/ATC) blade fuse, with a red 12 AWG lead out of each side and a cap on a strap over the fuse. 30 A at 32 V DC at most. Sold without a fuse: set rating: to the blade you fit.",
    specs: { rating_a: 30, rating_max_a: 30, v_max: 32, wire_awg: 12, mass_g: 24 },
    pins: [{ id: "IN", type: "passive", through: "OUT", required: true }, { id: "OUT", type: "passive", through: "IN", required: true }],
    // its two leads (about 150 mm each, so about 350 mm end to end with the holder: measure yours)
    conns: [
      { id: "LEAD_IN", name: "input lead", pins: ["IN"], lead: { mm: 150, gauge: 12, colors: ["red"], insulation: "silicone", end: "bare end" } },
      { id: "LEAD_OUT", name: "output lead", pins: ["OUT"], lead: { mm: 150, gauge: 12, colors: ["red"], insulation: "silicone", end: "bare end" } },
    ],
    // standing on its cap: the body is 30 x 35 mm (Zaitronics), the cap 19 mm, 17 mm thick, the lead stems 5 mm out of each side
    geom: { g: "box", style: "fuse_inline", dims: { w: 46, d: 17, h: 54, r: 2.5, body_w: 30, cap_h: 19, stem_d: 8.4, stem_z: 41 }, color: "#141518" },
    price_usd: 3.2,
    buy: [{ vendor: "Zaitronics (AU)", url: "https://zaitronics.com.au/products/inline-standard-fuse-holder" }],
    source: "https://zaitronics.com.au/products/inline-standard-fuse-holder",
    notes: [
      "Its body is 30 x 35 mm; the cap, the thickness and the lead lengths are read off a photo: measure yours before printing what it sits in.",
      "Pull the cap off its socket to change the fuse; the strap keeps it with the holder.",
    ],
  },
  {
    id: "splice_heatshrink_12awg",
    kind: "connector",
    name: "Soldered splice under heat-shrink, up to 12 AWG",
    generic: true,
    summary: "Two wires joined end to end: slide a 35 mm piece of 6.4 mm heat-shrink onto one, strip 10 mm off each, lay the two bare ends side by side (or twist them), solder them, then shrink the tube over the joint. Carries what the wires carry.",
    specs: { rating_a: 40, wire_awg_max: 12, strip_mm: 10, mass_g: 1 },
    pins: [{ id: "A", type: "passive", through: "B", required: true }, { id: "B", type: "passive", through: "A", required: true }],
    geom: { g: "box", style: "splice", dims: { w: 32, d: 6.5, h: 6.5, r: 3 }, color: "#17181b" },
    price_usd: 0.3,
    buy: [{ vendor: "Jaycar (AU)", url: "https://www.jaycar.com.au/search?text=heatshrink%20tubing%206.4mm" }],
    notes: ["Shrink it only once the solder has cooled and the joint holds when pulled. Stagger two splices side by side so the joints do not sit against each other."],
  },
  {
    id: "wago_221_412",
    kind: "connector",
    name: "Wago 221-412 lever connector, 2 wires up to 4 mm²",
    maker: "Wago",
    mpn: "221-412",
    summary: "Joins two wires with no soldering or crimping: lift a lever, push in a wire stripped 11 mm, close the lever. 0.14 to 4 mm² (24 to 12 AWG), solid or stranded, 32 A. The clear case shows the wire is fully in. 18.6 x 13.1 x 8.3 mm.",
    specs: { rating_a: 32, v_max: 450, ways: 2, wire_mm2_min: 0.14, wire_mm2_max: 4, strip_mm: 11, mass_g: 2.5 },
    pins: [{ id: "A", type: "passive", through: "B", required: true }, { id: "B", type: "passive", through: "A", required: true }],
    geom: { g: "box", style: "wago", dims: { w: 13.1, d: 18.6, h: 8.3, r: 1.2 }, color: "#dfe4ea", color2: "#f08a1c", material: "PC" },
    price_usd: 0.8,
    buy: [{ vendor: "Core Electronics (AU)", url: "https://core-electronics.com.au/wago-221-series-lever-nut-2-conductor-compact-splicing-connector.html" }],
    source: "https://www.wago.com/global/installation-terminal-blocks-and-connectors/splicing-connector-with-levers/p/221-412",
    notes: ["A wire thinner than 0.14 mm² (26 AWG and finer): strip it 20 mm and fold the bare end back on itself before pushing it in.", "Both wires go in the same end. Pull each one after closing its lever."],
  },
  {
    id: "wago_221_612",
    kind: "connector",
    name: "Wago 221-612 lever connector, 2 wires up to 6 mm²",
    maker: "Wago",
    mpn: "221-612",
    summary: "The bigger lever connector, for battery leads: joins two wires of 0.5 to 6 mm² (20 to 10 AWG) with no soldering or crimping, 41 A. Lift a lever, push in a wire stripped 12 mm, close the lever. 21.1 x 16 x 10.1 mm.",
    specs: { rating_a: 41, v_max: 450, ways: 2, wire_mm2_min: 0.5, wire_mm2_max: 6, strip_mm: 12, mass_g: 4.5 },
    pins: [{ id: "A", type: "passive", through: "B", required: true }, { id: "B", type: "passive", through: "A", required: true }],
    geom: { g: "box", style: "wago", dims: { w: 16, d: 21.1, h: 10.1, r: 1.4 }, color: "#dfe4ea", color2: "#f08a1c", material: "PC" },
    price_usd: 1.2,
    buy: [{ vendor: "element14 (AU)", url: "https://au.element14.com/wago/221-612/terminal-block-pluggable-2pos/dp/2856918" }],
    source: "https://www.wago.com/global/installation-terminal-blocks-and-connectors/splicing-connector-with-levers/p/221-612",
    notes: ["Both wires go in the same end. Pull each one after closing its lever: a battery lead that slips out is a short circuit waiting to happen."],
  },

  {
    id: "skywalker_60a_v2",
    kind: "esc",
    name: "Hobbywing Skywalker 60A V2 ESC (3-6S, 5 V 7 A switching BEC)",
    maker: "Hobbywing",
    mpn: "Skywalker 60A V2",
    summary: "Brushless ESC: 60 A continuous, 80 A for 10 s, 3 to 6S LiPo, RC throttle pulse 1100 to 1940 µs as it leaves the factory, stops the motor 0.25 s after its signal is lost, 5 V 7 A switching BEC for the servos. 73 x 30 x 12 mm, 68 g, 12 AWG battery and 14 AWG motor leads.",
    specs: { i_cont: 60, i_burst: 80, cells_min: 3, cells_max: 6, v_min: 9.9, v_max: 25.2, bec_v: 5, bec_a: 7, v_out: 5, i_out: 7, v_in_min: 9.9, efficiency: 0.88, bec: "switching", pwm_min_us: 1100, pwm_max_us: 1940, arm_ms: 1500, signal_loss_ms: 250, mass_g: 68 },
    pins: [
      pwrIn("B_PLUS", 9.9, 25.2, { label: "Battery + (red, 12 AWG)", vabs: 26, draw: 0.05 }),
      gnd("B_MINUS", "Battery − (black, 12 AWG)"),
      motorOut("PHASE_A", "M", 60, 80, "Motor A (14 AWG, 4 mm bullet)"),
      motorOut("PHASE_B", "M", 60, 80, "Motor B (14 AWG, 4 mm bullet)"),
      motorOut("PHASE_C", "M", 60, 80, "Motor C (14 AWG, 4 mm bullet)"),
      input("SIG", 5.5, 2.0, { label: "Throttle signal (white)", required: true, note: "RC pulse: as it leaves the factory, 1100 µs and under is stop and 1940 µs is full (a throttle-range calibration changes that). It arms only after seeing a stop pulse at power-up, and stops the motor 0.25 s after the pulses stop" }),
      pwrOut("BEC_5V", 5, 7, { label: "BEC + (red)", note: "Switching BEC: 5 V for the servos and receiver, up to 7 A" }),
      gnd("BEC_GND", "BEC − (black)"),
    ],
    // its leads as sold: bare 12 AWG to the battery, 14 AWG with 4 mm bullet sockets to the motor, and the thin
    // signal and BEC lead with a 3-way servo plug (its length is assumed)
    conns: [
      { id: "BATTERY", name: "battery leads", pins: ["B_PLUS", "B_MINUS"], lead: { mm: 100, gauge: 12, colors: ["red", "black"], insulation: "silicone", end: "bare end" } },
      { id: "MOTOR", name: "motor leads", pins: ["PHASE_A", "PHASE_B", "PHASE_C"], lead: { mm: 100, gauge: 14, colors: ["black", "black", "black"], insulation: "silicone", end: "4 mm bullet socket", joint: "bullet" }, how: "Any lead onto any of the motor's three. If the fan turns the wrong way, swap two of them." },
      { id: "SIGNAL", name: "signal lead", pins: ["BEC_GND", "BEC_5V", "SIG"], lead: { mm: 250, gauge: 26, colors: ["black", "red", "white"], end: "3-way servo plug" } },
    ],
    geom: { g: "box", style: "esc", dims: { w: 73, d: 30, h: 12, r: 2, band: 10 }, color: "#1b1e23", color2: "#2f6ad8", material: "PVC" },
    price_usd: 46,
    buy: [{ vendor: "Hobbytech Toys (AU)", url: "https://hobbytechtoys.com.au/products/hobbywing-skywalker-60a-v2-esc-3-6s" }],
    source: "https://www.hobbywing.com/en/products/skywalker-60a-v2",
    notes: [
      "Leave its throttle range as it leaves the factory (1100 to 1940 µs, in its manual): generated firmware is set to it, so there is no full-throttle calibration to do. Its manual does not give the fastest pulse rate it takes; 50 Hz always works.",
      "It stops the motor by itself 0.25 s after its signal stops, which is what an e-stop in the signal relies on.",
      "Its two thin yellow leads (reverse brake signal and programming) stay unplugged: tape them back along the ESC.",
      "Swap any two motor wires to reverse the fan.",
    ],
    tests: ["A spin-up on the bench with the fan clamped: it should start turning just above the stop pulse and stop within a second of the signal lead being pulled"],
  },
  {
    id: "fuse_holder_maxi",
    kind: "fuse",
    name: "Inline MAXI blade fuse holder (8 AWG) with fuse",
    generic: true,
    summary: "For battery leads above the 40 A an ATC blade can take: MAXI fuses come in 20 to 80 A. Set rating: to the fuse you fit.",
    specs: { rating_a: 50, v_max: 32 },
    pins: [{ id: "IN", type: "passive", through: "OUT", required: true }, { id: "OUT", type: "passive", through: "IN", required: true }],
    // a heavy lead out of each end, to cut to length (their length and colour are typical)
    conns: [
      { id: "LEAD_IN", name: "lead", pins: ["IN"], lead: { mm: 120, gauge: 10, colors: ["red"], end: "bare end" } },
      { id: "LEAD_OUT", name: "other lead", pins: ["OUT"], lead: { mm: 120, gauge: 10, colors: ["red"], end: "bare end" } },
    ],
    geom: { g: "box", style: "fuse_maxi", dims: { w: 46, d: 20, h: 26, r: 3 }, color: "#20242a" },
    price_usd: 8,
    buy: [{ vendor: "Jaycar (AU)", url: "https://www.jaycar.com.au/search?text=maxi%20fuse%20holder" }],
  },
  {
    id: "fuse_holder_blade_screw",
    kind: "fuse",
    name: "Inline blade fuse holder with screw terminals (ATO, up to 30 A)",
    maker: "Jaycar",
    mpn: "SZ2044",
    summary: "A standard (ATO) blade fuse holder with a screw terminal in each end: push a stripped wire into each end and tighten its screw, so nothing is crimped or soldered. 10 to 20 AWG wire, 30 A at 32 V DC at most. Sold without a fuse: set rating: to the blade you fit.",
    specs: { rating_a: 30, rating_max_a: 30, v_max: 32, wire_awg_min: 20, wire_awg_max: 10, strip_mm: 8, mass_g: 18 },
    pins: [{ id: "IN", type: "passive", through: "OUT", required: true }, { id: "OUT", type: "passive", through: "IN", required: true }],
    // drawn from holders of this kind (Jaycar gives no sizes): the wires go in the two ends, the blade plugs into the top
    geom: { g: "box", style: "fuse_blade", dims: { w: 62, d: 21, h: 20, r: 2 }, color: "#1b1f25", color2: "#3fae5a" },
    price_usd: 9,
    buy: [{ vendor: "Jaycar (AU)", url: "https://www.jaycar.com.au/30a-32vdc-standard-blade-fuse-holder-with-screw-terminals/p/SZ2044" }],
    source: "https://www.jaycar.com.au/30a-32vdc-standard-blade-fuse-holder-with-screw-terminals/p/SZ2044",
    notes: [
      "Its size is not on Jaycar's page: it is drawn 62 x 21 x 20 mm, like other holders of this kind. Measure yours before printing what it sits on.",
      "Strip each wire 8 mm, push it right in and tighten the screw hard, then pull the wire to check it holds.",
    ],
  },
  {
    id: "terminal_strip_30a_way",
    kind: "connector",
    name: "Screw terminal strip 30 A, one way cut from a 12-way strip",
    maker: "Jaycar",
    mpn: "HM3198",
    summary: "One way of a 30 A nylon terminal strip, cut off with a knife: a brass tube with two screws that joins two wires end to end, with no crimping or soldering. Takes wire up to 5.6 mm across (10 AWG).",
    specs: { rating_a: 30, v_max: 450, ways: 1, wire_d_max: 5.6, strip_mm: 9, mass_g: 7 },
    pins: [{ id: "A", type: "passive", through: "B", required: true }, { id: "B", type: "passive", through: "A", required: true }],
    // 164.5 mm over 12 ways (Jaycar); its width and height are typical of 30 A strips
    geom: { g: "box", style: "terminal_way", dims: { w: 13.7, d: 22, h: 18, r: 1 }, color: "#ece9df", color2: "#b9975b", material: "PA66" },
    price_usd: 3,
    buy: [{ vendor: "Jaycar (AU)", url: "https://www.jaycar.com.au/30-amp-12-way-screw-terminal-strip/p/HM3198" }],
    source: "https://www.jaycar.com.au/30-amp-12-way-screw-terminal-strip/p/HM3198",
    notes: ["A wire goes in each end and meets the other in the middle: strip 9 mm, push it in to the middle and tighten the screw on its side. Pull each wire after tightening."],
  },
  {
    id: "xt90s_pair",
    kind: "connector",
    name: "XT90-S anti-spark connector pair",
    generic: true,
    summary: "Battery connector for packs over 40 A, 90 A continuous. The male's resistor pre-charges the ESC's capacitors so it does not spark as it goes in.",
    specs: { rating_a: 90, rating_burst_a: 120 },
    pins: [{ id: "POS_A", type: "passive", through: "POS_B" }, { id: "POS_B", type: "passive", through: "POS_A" }, { id: "NEG_A", type: "passive", through: "NEG_B" }, { id: "NEG_B", type: "passive", through: "NEG_A" }],
    geom: { g: "box", style: "xt", dims: { w: 21, d: 11, h: 24, r: 1 }, color: "#e8b423" },
    price_usd: 4,
    buy: [{ vendor: "Hobbytech Toys (AU)", url: "https://hobbytechtoys.com.au/search?q=xt90s" }],
  },

  // ---- sensors ----
  {
    id: "lsm6dsox_breakout",
    kind: "sensor",
    name: "Adafruit LSM6DSOX 6-DoF IMU breakout (STEMMA QT)",
    maker: "Adafruit",
    mpn: "4438",
    summary: "ST LSM6DSOX gyro (±125 to ±2000 dps) and accelerometer (±2 to ±16 g) up to 6.66 kHz over I2C (0x6A, 0x6B with the jumper). 3 to 5 V in (on-board 3.3 V regulator and level shifting), two STEMMA QT sockets. 25.6 x 17.8 mm.",
    specs: { iface: "i2c", i2c_addr: "0x6A", chip: "LSM6DSOX", who_am_i: "0x6C", measures: "rotation rate, acceleration, tilt", v_min: 3, v_max: 5, odr_max_hz: 6660, mass_g: 1.7 },
    pins: [
      pwrIn("VIN", 3, 5.5, { label: "VIN", vabs: 6, draw: 0.003 }),
      pwrOut("V3O", 3.3, 0.1, { label: "3Vo" }),
      gnd(),
      { id: "SCL", type: "in", vmax: 5.5, vih: 2.0, bus: "i2c_scl", required: true },
      { id: "SDA", type: "in", vmax: 5.5, vih: 2.0, bus: "i2c_sda", required: true },
      { id: "INT1", type: "out", v: 3.3, label: "I1" },
      { id: "INT2", type: "out", v: 3.3, label: "I2" },
    ],
    // the two STEMMA QT sockets are the same bus: a cable in, and one on to the next board
    spots: [...IMU_QT1.spots, ...IMU_QT2.spots],
    conns: [IMU_QT1.conn, IMU_QT2.conn],
    geom: {
      g: "board",
      dims: { w: 25.6, d: 17.8, t: 1.6 },
      holes: [
        [-10.26, 6.36],
        [10.26, 6.36],
      ],
      hole_d: 2.5,
      features: [
        { kind: "chip", x: 0, y: 1.5, w: 2.5, d: 3, h: 0.86 },
        { kind: "socket", x: -10.7, y: -1.5, w: 4.2, d: 6, h: 3 },
        { kind: "socket", x: 10.7, y: -1.5, w: 4.2, d: 6, h: 3 },
      ],
      color: "#16181b",
    },
    price_usd: 12,
    buy: [{ vendor: "Core Electronics (AU)", url: "https://core-electronics.com.au/catalog/product/view/sku/ADA4438" }, { vendor: "Adafruit", url: "https://www.adafruit.com/product/4438" }],
    source: "https://learn.adafruit.com/lsm6dsox-and-ism330dhc-6-dof-imu",
    notes: ["The chip's axes are printed on the board: X along the long side, Y across, Z up out of the top.", "The pin header comes loose: plug it in with a STEMMA QT (Qwiic) cable and leave the header off to mount it flat.", "Mounting holes assumed 0.1 in in from the corners of the far edge: check before printing a mount."],
  },
  {
    id: "hx711_breakout",
    kind: "sensor",
    name: "SparkFun Load Cell Amplifier HX711",
    maker: "SparkFun",
    mpn: "SEN-13879",
    summary: "24-bit bridge ADC for load cells: excitation, gain 128 and a two-wire serial output (DOUT, SCK), 10 or 80 samples a second. 2.7 to 5 V, separate logic supply VDD for 3.3 V boards.",
    specs: { iface: "hx711", rate_sps: 10, gain: 128, v_min: 2.7, v_max: 5, mass_g: 2 },
    pins: [
      pwrIn("VCC", 2.7, 5.5, { label: "VCC", vabs: 5.5, draw: 0.0015, note: "Analog supply: 5 V gives the most excitation, 3.3 V works" }),
      pwrIn("VDD", 2.7, 5.5, { label: "VDD", vabs: 5.5, draw: 0.0001, note: "Logic supply: tie to the controller's 3.3 V so DOUT is at its logic level" }),
      gnd(),
      { id: "DOUT", type: "out", v: 3.3, vref: "VDD", label: "DAT", required: true, note: "Goes low when a sample is ready" },
      input("SCK", 5.5, 2.0, { label: "CLK", required: true, note: "25 pulses read one sample at gain 128; held high over 60 µs it powers the chip down" }),
      pwrOut("E_PLUS", 4.3, 0.04, { label: "RED (E+)", note: "Bridge excitation" }),
      gnd("E_MINUS", "BLK (E−)"),
      { id: "A_PLUS", type: "term", label: "GRN (A+)", note: "Bridge signal +" },
      { id: "A_MINUS", type: "term", label: "WHT (A−)", note: "Bridge signal −" },
    ],
    geom: {
      g: "board",
      dims: { w: 27.9, d: 20.3, t: 1.6 },
      holes: [
        [-11.4, 7.6],
        [11.4, 7.6],
      ],
      hole_d: 3.3,
      features: [
        { kind: "chip", x: 0, y: 1, w: 5, d: 6.2, h: 1.6 },
        { kind: "header", x: -12.7, y: -2, w: 2.54, d: 12.7, h: 2.5 },
        { kind: "header", x: 12.7, y: -2, w: 2.54, d: 12.7, h: 2.5 },
      ],
      color: "#c3262a",
    },
    price_usd: 11,
    buy: [{ vendor: "Core Electronics (AU)", url: "https://core-electronics.com.au/sparkfun-load-cell-amplifier-hx711.html" }],
    source: "https://www.sparkfun.com/products/13879",
    notes: ["Board size and holes are typical for this breakout: check yours before printing a mount."],
  },
  {
    id: "tal221_500g",
    kind: "sensor",
    name: "TAL221 mini load cell 500 g (straight bar)",
    mpn: "SEN-14728",
    generic: true,
    summary: "Aluminium bending-beam load cell, 0 to 500 g (about 5 N), full bridge with four leads. Bolt one end down and pull or push on the other.",
    specs: { iface: "bridge", capacity_g: 500, rated_mv_per_v: 0.6, bridge_ohm: 1000, mass_g: 6 },
    pins: [
      pwrIn("EXC_P", 2, 10, { label: "red (E+)", draw: 0.0043 }),
      gnd("EXC_N", "black (E−)"),
      { id: "SIG_P", type: "term", label: "green (S+)" },
      { id: "SIG_N", type: "term", label: "white (S−)" },
    ],
    geom: { g: "box", style: "load_cell", dims: { w: 47, d: 12, h: 6, r: 0.5 }, holes: [[-19.5, 0], [-12.5, 0], [12.5, 0], [19.5, 0]], hole_d: 2.5, color: "#c9ced6", material: "Aluminum 6061" },
    price_usd: 20,
    buy: [{ vendor: "Core Electronics (AU)", url: "https://core-electronics.com.au/mini-load-cell-500g-straight-bar-tal221.html" }],
    source: "https://www.sparkfun.com/products/14728",
    notes: ["The two holes at each end are tapped M3: bolt one end to the frame and load the other end, with a spacer so the bar can bend.", "Hole positions are typical for this cell: check yours."],
  },
  {
    id: "beam_cell_1kg",
    kind: "sensor",
    name: "1 kg beam load cell (straight bar, 75 mm)",
    mpn: "CE08685",
    generic: true,
    summary: "Aluminium bending-beam load cell, 0 to 1 kg (about 10 N), full bridge (1 kΩ), 1.0 mV/V, IP65, four leads about 200 mm long. Bolt one end down and push or pull across the bar at the other end.",
    specs: { iface: "bridge", capacity_g: 1000, rated_mv_per_v: 1.0, bridge_ohm: 1000, overload_pct: 150, mass_g: 28 },
    pins: [
      pwrIn("EXC_P", 3, 12, { label: "red (E+)", vabs: 15, draw: 0.0033 }),
      gnd("EXC_N", "black (E−)"),
      { id: "SIG_P", type: "term", label: "green (S+)" },
      { id: "SIG_N", type: "term", label: "white (S−)" },
    ],
    // its four fine wires, about 200 mm, with tinned ends
    conns: [{ id: "LEAD", name: "four wires", pins: ["EXC_P", "EXC_N", "SIG_N", "SIG_P"], lead: { mm: 200, gauge: 28, colors: ["red", "black", "white", "green"], end: "tinned end" } }],
    // two tapped holes at each end, through the bar (assumed M4, 10 mm apart: some 1 kg bars take M5)
    geom: { g: "box", style: "load_cell", dims: { w: 75, d: 12.7, h: 12.7, r: 0.5, hole_depth: 12.7 }, holes: [[-32.5, 0], [-22.5, 0], [22.5, 0], [32.5, 0]], hole_d: 3.3, color: "#c9ced6", material: "Aluminum 6061" },
    price_usd: 3,
    buy: [{ vendor: "Core Electronics (AU)", url: "https://core-electronics.com.au/makerverse-1kg-load-cell.html" }],
    notes: ["Bolt one end to the frame and load the other, with a gap under the loaded end so the bar can bend. Keep the load under 1 kg (it survives 1.5 kg).", "The holes are assumed M4, two at each end 10 mm apart: check yours before printing a mount (some take M5)."],
  },
  {
    id: "nau7802_breakout",
    kind: "sensor",
    name: "Adafruit NAU7802 24-bit ADC for load cells (STEMMA QT)",
    maker: "Adafruit",
    mpn: "4538",
    summary: "24-bit bridge ADC with a gain of 1 to 128 for one load cell (a second input on the current revision), 10 to 320 samples a second over I2C (0x2A). The load cell's four wires go in its screw terminals, which come fitted, and it plugs in with a STEMMA QT cable: nothing to solder. It makes the cell's excitation itself (2.4 to 4.5 V). 3 to 5 V. 25.3 x 23.0 mm.",
    specs: { iface: "i2c", i2c_addr: "0x2A", chip: "NAU7802", rate_sps: 80, gain: 128, avdd: 3.0, v_min: 3, v_max: 5, mass_g: 2.3 },
    pins: [
      pwrIn("VIN", 3, 5.5, { label: "VIN", vabs: 6, draw: 0.003 }),
      gnd(),
      { id: "SCL", type: "in", vmax: 5.5, vih: 2.0, bus: "i2c_scl", required: true },
      { id: "SDA", type: "in", vmax: 5.5, vih: 2.0, bus: "i2c_sda", required: true },
      { id: "DRDY", type: "out", v: 3.3, vref: "VIN", label: "DRDY", note: "High when a sample is ready (the firmware can also ask over I2C)" },
      pwrOut("E_PLUS", 3, 0.01, { label: "E+", note: "Bridge excitation from the chip's own regulator, set by the firmware (3.0 V): the load cell's red wire" }),
      gnd("E_MINUS", "E−"),
      { id: "A_MINUS", type: "term", label: "A−", note: "Bridge signal −: the load cell's white wire" },
      { id: "A_PLUS", type: "term", label: "A+", note: "Bridge signal +: the load cell's green wire" },
      { id: "B_MINUS", type: "term", label: "B−", note: "Second input − (current revision)" },
      { id: "B_PLUS", type: "term", label: "B+", note: "Second input +" },
    ],
    spots: [...IMU_QT1.spots, ...IMU_QT2.spots],
    conns: [
      IMU_QT1.conn,
      IMU_QT2.conn,
      { id: "CELL", name: "load cell terminals", pins: ["E_PLUS", "E_MINUS", "A_MINUS", "A_PLUS"], how: "Loosen each screw, push the wire's tinned end in under its clamp and tighten. The names are printed by the terminals." },
    ],
    // the board's size is Adafruit's; the hole positions and the order of the six terminals are assumed (follow the
    // names printed by the terminals, and check the holes before printing a mount)
    geom: {
      g: "board",
      dims: { w: 25.3, d: 23, t: 1.6 },
      holes: [
        [-10.16, -8.96],
        [10.16, -8.96],
      ],
      hole_d: 2.5,
      features: [
        { kind: "chip", x: 0, y: -1.2, w: 4, d: 5, h: 1.5 },
        { kind: "socket", x: -10.55, y: 0.6, w: 4.2, d: 6, h: 3 },
        { kind: "socket", x: 10.55, y: 0.6, w: 4.2, d: 6, h: 3 },
        { kind: "terminal", x: 0, y: 7.9, w: 21, d: 7.2, h: 8.5 },
      ],
      color: "#16181b",
    },
    price_usd: 5.95,
    buy: [{ vendor: "Core Electronics (AU)", url: "https://core-electronics.com.au/adafruit-nau7802-24-bit-adc-stemma-qt-qwiic.html" }, { vendor: "Adafruit", url: "https://www.adafruit.com/product/4538" }],
    source: "https://learn.adafruit.com/adafruit-nau7802-24-bit-adc-stemma-qt-qwiic/pinouts",
    notes: [
      "The terminal block has come fitted since January 2024, with six terminals since June 2025 (E+, E−, A−, A+ and the second input B−, B+); older ones have four.",
      "The pin header comes loose: leave it off and plug the board in with a STEMMA QT cable.",
      "After power-up the firmware runs its offset calibration once and waits for it, then reads 80 samples a second.",
    ],
  },
  {
    id: "makerverse_load_cell_amp",
    kind: "sensor",
    name: "Makerverse Load Cell Amplifier (HX710)",
    maker: "Core Electronics",
    mpn: "CE08248",
    summary: "24-bit bridge ADC (HX710) for one load cell at gain 128, 10 or 40 samples a second over a two-wire serial link (DOUT, SCK) read the same way as an HX711 on channel A. 2.6 to 5.5 V; the bridge runs off the same supply.",
    specs: { iface: "hx711", chip: "HX710", rate_sps: 10, gain: 128, v_min: 2.6, v_max: 5.5, mass_g: 2 },
    pins: [
      pwrIn("VCC", 2.6, 5.5, { label: "3V3", vabs: 5.5, draw: 0.0015, note: "Supply and bridge excitation: run it from the controller's 3.3 V so DOUT is at its logic level" }),
      gnd(),
      { id: "DOUT", type: "out", v: 3.3, vref: "VCC", label: "DAT", required: true, note: "Goes low when a sample is ready" },
      input("SCK", 5.5, 2.0, { label: "CLK", required: true, note: "25 pulses read one sample; held high over 60 µs it powers the chip down" }),
      pwrOut("E_PLUS", 3.3, 0.02, { label: "E+ (red)", note: "Bridge excitation, tied to VCC on the board" }),
      gnd("E_MINUS", "E− (black)"),
      { id: "A_PLUS", type: "term", label: "A+ (green)", note: "Bridge signal +" },
      { id: "A_MINUS", type: "term", label: "A− (white)", note: "Bridge signal −" },
    ],
    // board size and holes assumed (not published): check yours before printing a mount
    geom: {
      g: "board",
      dims: { w: 25.4, d: 20.3, t: 1.6 },
      holes: [
        [-9.4, 6.4],
        [9.4, 6.4],
      ],
      hole_d: 3.2,
      features: [
        { kind: "chip", x: 0, y: -1.5, w: 5, d: 4.4, h: 1.5 },
        { kind: "header", x: -10.9, y: -4, w: 2.54, d: 10.2, h: 2.5 },
        { kind: "header", x: 10.9, y: -4, w: 2.54, d: 10.2, h: 2.5 },
      ],
      color: "#1f5fbf",
    },
    price_usd: 2.4,
    buy: [{ vendor: "Core Electronics (AU)", url: "https://core-electronics.com.au/makerverse-load-cell-amplifier.html" }],
    notes: ["Board size and mounting holes are assumed (Core does not list them): check yours before printing a mount.", "Firmware written for an HX711 at gain 128 (25 clock pulses a sample) reads it unchanged."],
  },
  {
    id: "mpu6050",
    kind: "sensor",
    name: "MPU-6050 6-axis IMU breakout (GY-521)",
    generic: true,
    summary: "3-axis gyro + accelerometer over I2C (0x68). Tilt and heading changes. 3.3 to 5 V supply.",
    specs: { iface: "i2c", i2c_addr: "0x68", measures: "rotation rate, acceleration, tilt", v_min: 3, v_max: 5.5 },
    pins: [pwrIn("VCC", 3, 5.5, { vabs: 6, draw: 0.005 }), gnd(), { id: "SCL", type: "in", vmax: 5.5, vih: 2.3, bus: "i2c_scl", required: true }, { id: "SDA", type: "in", vmax: 5.5, vih: 2.3, bus: "i2c_sda", required: true }, { id: "INT", type: "out", v: 3.3 }],
    geom: { g: "board", dims: { w: 21, d: 16, t: 1.6 }, holes: [[-8, 5.5], [8, 5.5]], hole_d: 3, color: "#1d4fa0", features: [{ kind: "chip", x: 0, y: -1, w: 4, d: 4, h: 0.9 }, { kind: "header", x: 0, y: -6.5, w: 20, d: 2.5, h: 8.5 }] },
    price_usd: 4,
    buy: [{ vendor: "Marketplace", search: "GY-521 MPU-6050 module" }],
    notes: ["Integrated yaw drifts over minutes: re-zero heading at the start of each run."],
  },
  {
    id: "bno055",
    kind: "sensor",
    name: "Adafruit BNO055 absolute orientation sensor",
    maker: "Adafruit",
    mpn: "2472",
    summary: "9-axis IMU with onboard sensor fusion: heading, roll and pitch in degrees over I2C (0x28). 3.3 to 5 V.",
    specs: { iface: "i2c", i2c_addr: "0x28", measures: "heading, roll, pitch", v_min: 3.3, v_max: 5 },
    pins: [pwrIn("VIN", 3.3, 5, { vabs: 5.5, draw: 0.012 }), gnd(), { id: "SCL", type: "in", vmax: 5.5, vih: 2.3, bus: "i2c_scl", required: true }, { id: "SDA", type: "in", vmax: 5.5, vih: 2.3, bus: "i2c_sda", required: true }],
    geom: { g: "board", dims: { w: 26.7, d: 20.3, t: 1.6 }, holes: [[-10.8, -7.62], [-10.8, 7.62], [10.8, -7.62], [10.8, 7.62]], hole_d: 2.5, color: "#1a1a1a", features: [{ kind: "chip", x: 0, y: -1, w: 5.2, d: 3.8, h: 1.1 }] },
    price_usd: 34.95,
    buy: [{ vendor: "Adafruit", url: "https://www.adafruit.com/product/2472" }],
    source: "https://www.adafruit.com/product/2472",
    notes: ["Use IMU mode (no magnetometer) near motors, steel or underground: the compass reading is unreliable there."],
  },
  {
    id: "voltage_sensor_25v",
    kind: "sensor",
    name: "0 to 25 V voltage sensor module (5:1 divider)",
    generic: true,
    summary: "Resistor divider (30 kΩ / 7.5 kΩ) that scales up to 25 V down to 5 V for an analog pin. Used to watch battery voltage.",
    specs: { iface: "analog", ratio: 5, v_in_max: 25 },
    pins: [
      pwrIn("VCC_IN", 0, 25, { label: "VCC (measured +)", draw: 0.0007, vabs: 25, required: true, note: "Connect to the voltage being measured" }),
      gnd("GND_IN", "GND (measured −)"),
      { id: "S", type: "analog_out", v: 5, label: "S", required: true, note: "Divided voltage: needs an ADC pin" },
      { id: "MINUS", type: "gnd", label: "−" },
      { id: "PLUS", type: "passive", label: "+", note: "Not connected on the module" },
    ],
    geom: { g: "board", dims: { w: 28, d: 14, t: 1.6 }, holes: [[-10.5, 0]], hole_d: 3, color: "#b3261e", features: [{ kind: "terminal", x: 6, y: 0, w: 8, d: 10, h: 10 }] },
    price_usd: 2,
    buy: [{ vendor: "Marketplace", search: "voltage sensor module 0-25V arduino" }],
    notes: ["On a 3.3 V controller the S pin can exceed 3.3 V above 16.5 V input: keep the measured voltage below that or add a resistor."],
  },
  {
    id: "joystick_ky023",
    kind: "sensor",
    name: "Thumb joystick module KY-023 (two 10 kΩ pots and a push switch)",
    mpn: "KY-023",
    generic: true,
    summary: "Two-axis analog thumb stick on a 34 x 26 mm board: each axis is a 10 kΩ pot across +5V and GND, about half the supply when centred; pressing the stick down closes SW to GND. Jogging a robot arm or a camera head.",
    // iface joystick: the simulator centres VRX and VRY at half the supply; a scenario moves them with sim.signal(on: "stick.VRX", volts: [...])
    specs: { iface: "joystick", pot_ohm: 10000, v_min: 3.3, v_max: 5.5, mass_g: 12 },
    pins: [
      gnd("GND", "GND"),
      pwrIn("VCC", 3.3, 5.5, { label: "+5V", draw: 0.001, note: "Feed it from the controller's own supply so the readings scale with its ADC reference" }),
      { id: "VRX", type: "analog_out", v: 5, label: "VRx", required: true, note: "X axis wiper: about half the supply centred, needs an ADC pin" },
      { id: "VRY", type: "analog_out", v: 5, label: "VRy", required: true, note: "Y axis wiper: about half the supply centred, needs an ADC pin" },
      { id: "SW", type: "out", v: 5, label: "SW", note: "Closes to GND while the stick is pressed down: read it on a pin with INPUT_PULLUP (the board has no pull-up)" },
    ],
    // the pot cage and stick stand on the board; the five right-angle header pins point out of the -X end (their
    // plugs: harness/plugs.ts)
    geom: { g: "board", dims: { w: 34, d: 26, t: 1.6 }, holes: [[-13.3, -10.2], [13.3, -10.2], [-13.3, 10.2], [13.3, 10.2]], hole_d: 3.2, color: "#1d3f8f", features: [{ kind: "module", x: 2, y: 0, w: 25, d: 25, h: 13 }, { kind: "module", x: 2, y: 0, w: 8, d: 8, h: 28 }, { kind: "header", x: -15.5, y: 0, w: 2.54, d: 12.7, h: 2.5 }] },
    price_usd: 3,
    buy: [{ vendor: "Marketplace", search: "KY-023 joystick module" }],
    notes: ["Screw it to the panel from behind through its four 3.2 mm holes on M3 standoffs, so the cage sits just under the panel and the stick comes up through a 26 mm hole.", "Centre readings vary a little from stick to stick: the firmware zeroes them at power-up."],
  },
  {
    id: "hc_sr04",
    kind: "sensor",
    name: "HC-SR04 ultrasonic distance sensor",
    generic: true,
    summary: "2 cm to 4 m distance in air. 5 V. Useless in sand or water.",
    specs: { iface: "pulse", range_mm: 4000, v_min: 4.5, v_max: 5.5 },
    pins: [pwrIn("VCC", 4.5, 5.5, { draw: 0.015 }), gnd(), input("TRIG", 5.5, 2.4, { required: true }), { id: "ECHO", type: "out", v: 5, required: true }],
    geom: { g: "board", dims: { w: 45, d: 20, t: 1.6 }, holes: [[-20.5, 8], [20.5, -8]], hole_d: 2, color: "#1d4fa0", features: [{ kind: "module", x: -13, y: 0, w: 16, d: 16, h: 12 }, { kind: "module", x: 13, y: 0, w: 16, d: 16, h: 12 }] },
    price_usd: 3,
    buy: [{ vendor: "Marketplace", search: "HC-SR04 ultrasonic sensor" }],
  },
  {
    id: "endstop_mech",
    kind: "sensor",
    name: "Mechanical endstop switch board (3-pin)",
    generic: true,
    summary: "Microswitch on a small board with a 3-pin plug. Homing for 3D printers and CNC.",
    specs: { iface: "digital" },
    pins: [port("PLUG", "endstop3", "sink")],
    geom: { g: "board", dims: { w: 40, d: 16, t: 1.6 }, holes: [[-9.5, -5], [9.5, -5]], hole_d: 2.8, color: "#b3261e", features: [{ kind: "module", x: 4, y: 2, w: 13, d: 6, h: 6 }] },
    price_usd: 2,
    buy: [{ vendor: "Marketplace", search: "mechanical endstop switch 3 pin 3D printer" }],
  },
  {
    id: "bltouch",
    kind: "sensor",
    name: "BLTouch Smart V3.1 bed probe",
    maker: "ANTCLABS",
    summary: "Touch probe for automatic bed levelling and Z homing. 5-wire servo-style plug.",
    specs: { iface: "probe", accuracy_mm: 0.005, v_min: 4.8, v_max: 5.1, i_peak: 0.3, mass_g: 10, stroke_mm: 6 },
    pins: [port("PLUG", "probe5", "sink")],
    geom: { g: "box", dims: { w: 26, d: 11.5, h: 36.3, r: 1 }, color: "#f2f2f2", material: "ABS", holes: [[-9, 0], [9, 0]], hole_d: 3.2 },
    price_usd: 40,
    buy: [{ vendor: "ANTCLABS", url: "https://www.antclabs.com/bltouch-v3" }, { vendor: "Marketplace", search: "BLTouch V3.1" }],
    source: "https://www.antclabs.com/bltouch-v3",
  },
];
