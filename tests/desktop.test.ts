import { describe, expect, it } from "vitest";
import { cardName, isSoftwareRenderer } from "../src/app/desktop";
import { materialFor, nearestZoom, stepZoom, ZOOMS } from "../desktop/settings";

describe("graphics card name", () => {
  it("reads the card from ANGLE's renderer strings", () => {
    expect(cardName("ANGLE (AMD, AMD Radeon RX 7800 XT (0x0000747E) Direct3D11 vs_5_0 ps_5_0, D3D11)")).toBe("AMD Radeon RX 7800 XT");
    expect(cardName("ANGLE (AMD, Vulkan 1.3.260 (AMD Radeon RX 7800 XT (0x0000747E)), AMD proprietary driver)")).toBe("AMD Radeon RX 7800 XT");
    expect(cardName("ANGLE (AMD, AMD Radeon RX 7800 XT OpenGL 4.6.0 Core Profile Context 24.8.1, OpenGL 4.6)")).toBe("AMD Radeon RX 7800 XT");
    expect(cardName("ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 (0x00002786) Direct3D11 vs_5_0 ps_5_0, D3D11)")).toBe("NVIDIA GeForce RTX 4070");
    expect(cardName("ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)")).toBe("SwiftShader Device (Subzero)");
  });
  it("leaves other strings alone", () => {
    expect(cardName("Apple M2")).toBe("Apple M2");
  });
});

describe("software rendering", () => {
  it("spots renderers that draw on the CPU, as full strings or card names", () => {
    expect(isSoftwareRenderer("ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)")).toBe(true);
    expect(isSoftwareRenderer("SwiftShader Device (Subzero)")).toBe(true);
    expect(isSoftwareRenderer("ANGLE (Microsoft, Microsoft Basic Render Driver (0x0000008C) Direct3D11 vs_5_0 ps_5_0, D3D11)")).toBe(true);
    expect(isSoftwareRenderer("llvmpipe (LLVM 17.0.6, 256 bits)")).toBe(true);
  });
  it("leaves real graphics cards alone", () => {
    expect(isSoftwareRenderer("ANGLE (AMD, AMD Radeon RX 7800 XT (0x0000747E) Direct3D11 vs_5_0 ps_5_0, D3D11)")).toBe(false);
    expect(isSoftwareRenderer("AMD Radeon RX 7800 XT")).toBe(false);
    expect(isSoftwareRenderer("Apple M2")).toBe(false);
  });
});

describe("window material", () => {
  it("is Mica on Windows 11 from 22H2 and vibrancy on a Mac", () => {
    expect(materialFor("win32", "10.0.22621", "auto")).toBe("mica");
    expect(materialFor("win32", "10.0.26100", "auto")).toBe("mica");
    expect(materialFor("darwin", "24.1.0", "auto")).toBe("vibrancy");
  });
  it("is none on Windows 10 and older Windows 11, on Linux, and when turned off", () => {
    expect(materialFor("win32", "10.0.19045", "auto")).toBe(null);
    expect(materialFor("win32", "10.0.22000", "auto")).toBe(null);
    expect(materialFor("linux", "6.8.0", "auto")).toBe(null);
    expect(materialFor("win32", "10.0.26100", "none")).toBe(null);
    expect(materialFor("darwin", "24.1.0", "none")).toBe(null);
    expect(materialFor("win32", "garbage", "auto")).toBe(null);
  });
});

describe("interface size", () => {
  it("steps through the sizes on offer and stops at the ends", () => {
    expect(stepZoom(1, 1)).toBe(1.1);
    expect(stepZoom(1.1, 1)).toBe(1.25);
    expect(stepZoom(1.5, 1)).toBe(1.5);
    expect(stepZoom(0.8, -1)).toBe(0.8);
    expect(stepZoom(1, -1)).toBe(0.9);
  });

  it("takes an old or odd size to the nearest one on offer", () => {
    expect(nearestZoom(1.2)).toBe(1.25);
    expect(nearestZoom(3)).toBe(1.5);
    expect(nearestZoom(Number.NaN)).toBe(1);
    expect(nearestZoom(-2)).toBe(1);
    expect(ZOOMS).toContain(1);
  });
});
