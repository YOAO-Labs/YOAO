import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canUseSharedArrayBuffer,
  probeCrossOriginIsolation,
  resolveBufferTransferMode,
} from "./crossOriginIsolation";

describe("crossOriginIsolation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("enables SharedArrayBuffer only when crossOriginIsolated, SharedArrayBuffer, and Atomics are all available", () => {
    const result = probeCrossOriginIsolation({
      crossOriginIsolated: true,
      SharedArrayBuffer,
      Atomics,
    });
    expect(result).toEqual({
      crossOriginIsolated: true,
      hasSharedArrayBuffer: true,
      hasAtomics: true,
      sharedArrayBufferAvailable: true,
      preferredTransferMode: "shared-array-buffer",
    });
    expect(
      canUseSharedArrayBuffer({
        crossOriginIsolated: true,
        SharedArrayBuffer,
        Atomics,
      }),
    ).toBe(true);
    expect(
      resolveBufferTransferMode({
        crossOriginIsolated: true,
        SharedArrayBuffer,
        Atomics,
      }),
    ).toBe("shared-array-buffer");
  });

  it("falls back to transferable when crossOriginIsolated is false or missing (Team Web default)", () => {
    for (const isolated of [false, undefined, null, "true"]) {
      const result = probeCrossOriginIsolation({
        crossOriginIsolated: isolated,
        SharedArrayBuffer,
        Atomics,
      });
      expect(result.crossOriginIsolated).toBe(false);
      expect(result.sharedArrayBufferAvailable).toBe(false);
      expect(result.preferredTransferMode).toBe("transferable");
      expect(
        canUseSharedArrayBuffer({
          crossOriginIsolated: isolated,
          SharedArrayBuffer,
          Atomics,
        }),
      ).toBe(false);
    }
  });

  it("falls back to transferable when SharedArrayBuffer is unavailable or throws on construction", () => {
    class BlockedSharedArrayBuffer {
      constructor() {
        throw new Error("blocked");
      }
    }
    expect(
      probeCrossOriginIsolation({
        crossOriginIsolated: true,
        SharedArrayBuffer: undefined,
        Atomics,
      }),
    ).toMatchObject({
      crossOriginIsolated: true,
      hasSharedArrayBuffer: false,
      sharedArrayBufferAvailable: false,
      preferredTransferMode: "transferable",
    });
    expect(
      probeCrossOriginIsolation({
        crossOriginIsolated: true,
        SharedArrayBuffer: BlockedSharedArrayBuffer,
        Atomics,
      }),
    ).toMatchObject({
      crossOriginIsolated: true,
      hasSharedArrayBuffer: false,
      sharedArrayBufferAvailable: false,
      preferredTransferMode: "transferable",
    });
  });

  it("falls back to transferable when Atomics is missing or incomplete", () => {
    expect(
      probeCrossOriginIsolation({
        crossOriginIsolated: true,
        SharedArrayBuffer,
        Atomics: undefined,
      }),
    ).toMatchObject({
      crossOriginIsolated: true,
      hasAtomics: false,
      sharedArrayBufferAvailable: false,
      preferredTransferMode: "transferable",
    });
    expect(
      probeCrossOriginIsolation({
        crossOriginIsolated: true,
        SharedArrayBuffer,
        Atomics: { load: () => 0 },
      }),
    ).toMatchObject({
      hasAtomics: false,
      sharedArrayBufferAvailable: false,
      preferredTransferMode: "transferable",
    });
  });

  it("probes globalThis cleanly when no custom scope is passed", () => {
    vi.stubGlobal("crossOriginIsolated", false);
    expect(canUseSharedArrayBuffer()).toBe(false);
    expect(resolveBufferTransferMode()).toBe("transferable");

    vi.stubGlobal("crossOriginIsolated", true);
    expect(canUseSharedArrayBuffer()).toBe(true);
    expect(resolveBufferTransferMode()).toBe("shared-array-buffer");
  });
});
