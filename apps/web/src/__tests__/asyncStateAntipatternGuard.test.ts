import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  auditWorkspace,
  LEGACY_ALLOWLIST,
  scanSourceText,
  SRC_ROOT,
  violationKey,
} from "../../scripts/check-async-state-antipatterns.mjs";

describe("frontend async-state anti-pattern static guard (#231 §6)", () => {
  it("reports zero unexpected violations and zero stale allowlist entries in the workspace", () => {
    const result = auditWorkspace(SRC_ROOT, LEGACY_ALLOWLIST);
    expect(result.scannedFiles).toBeGreaterThan(20);
    expect(result.unexpected).toEqual([]);
    expect(result.staleAllowlist).toEqual([]);
  });

  it("enforces ratchet protection when an allowlist entry is stale or exceeded", () => {
    const withStale = new Map(LEGACY_ALLOWLIST);
    withStale.set("hooks/useAuth.ts::render-phase-set-state::useAuth:setState", 1);
    const staleResult = auditWorkspace(SRC_ROOT, withStale);
    expect(staleResult.staleAllowlist).toEqual([
      {
        key: "hooks/useAuth.ts::render-phase-set-state::useAuth:setState",
        allowedCount: 1,
        actualCount: 0,
      },
    ]);

    const tempSrc = mkdtempSync(join(tmpdir(), "ism-async-guard-"));
    try {
      mkdirSync(join(tempSrc, "hooks"), { recursive: true });
      writeFileSync(
        join(tempSrc, "hooks", "useDoubleRenderSet.ts"),
        `import { useState } from "react";
export function useDoubleRenderSet(a: boolean, b: boolean) {
  const [v, setV] = useState(0);
  if (a) setV(1);
  if (b) setV(2);
  return v;
}
`,
      );
      const allowlist = new Map([
        ["hooks/useDoubleRenderSet.ts::render-phase-set-state::useDoubleRenderSet:setV", 1],
      ]);
      const growthResult = auditWorkspace(tempSrc, allowlist);
      expect(
        growthResult.unexpected.some((v) => v.message.includes("ratchet forbids growth")),
      ).toBe(true);
    } finally {
      rmSync(tempSrc, { recursive: true, force: true });
    }
  });

  it("detects nested setState calls inside React state updater callbacks", () => {
    const bad = `
      import { useState } from "react";
      export function useBadHook() {
        const [items, setItems] = useState<string[]>([]);
        const [selected, setSelected] = useState<string | null>(null);
        const remove = (id: string) => {
          setItems((prev) => {
            setSelected((cur) => (cur === id ? null : cur));
            return prev.filter((x) => x !== id);
          });
        };
        return { items, selected, remove };
      }
    `;
    const violations = scanSourceText("hooks/useBadHook.ts", bad);
    expect(violations).toHaveLength(1);
    expect(violationKey(violations[0])).toBe(
      "hooks/useBadHook.ts::nested-set-state-in-updater::setItems->setSelected",
    );

    const good = `
      import { useState } from "react";
      export function useGoodHook() {
        const [items, setItems] = useState<string[]>([]);
        const [selected, setSelected] = useState<string | null>(null);
        const remove = (id: string) => {
          const cache = new Map<string, number>();
          setItems((prev) => {
            cache.set(id, 1);
            return prev.filter((x) => x !== id);
          });
          setSelected((cur) => (cur === id ? null : cur));
        };
        return { items, selected, remove };
      }
    `;
    expect(scanSourceText("hooks/useGoodHook.ts", good)).toEqual([]);
  });

  it("detects synchronous render-phase setState calls while allowing effects and callbacks", () => {
    const bad = `
      import { useState } from "react";
      export function useRenderSetState(key: string) {
        const [state, setState] = useState({ key, count: 0 });
        if (state.key !== key) {
          setState({ key, count: 0 });
        }
        return state;
      }
    `;
    const violations = scanSourceText("hooks/useRenderSetState.ts", bad);
    expect(violations).toHaveLength(1);
    expect(violations[0].rule).toBe("render-phase-set-state");

    const good = `
      import { useCallback, useEffect, useState } from "react";
      export function useSafeHook(key: string) {
        const [state, setState] = useState({ key, count: 0 });
        useEffect(() => {
          setState({ key, count: 0 });
        }, [key]);
        const inc = useCallback(() => setState((prev) => ({ ...prev, count: prev.count + 1 })), []);
        return { state, inc };
      }
    `;
    expect(scanSourceText("hooks/useSafeHook.ts", good)).toEqual([]);
  });

  it("detects setTimeout(..., 0) navigation rollback patterns while allowing benign timers", () => {
    const badDirect = `
      export function useBadRollback(navigate: (to: string) => void) {
        return () => {
          setTimeout(() => {
            navigate("/previous");
          }, 0);
        };
      }
    `;
    const badPromise = `
      export function useBadPromiseRollback(navigate: (to: string) => void) {
        return async () => {
          navigate("/previous");
          await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
        };
      }
    `;
    const goodTimer = `
      export function useGoodTimer(navigate: (to: string) => void, el: HTMLElement | null) {
        return () => {
          setTimeout(() => el?.focus(), 0);
          setTimeout(() => navigate("/delayed"), 300);
        };
      }
    `;
    expect(scanSourceText("hooks/badDirect.ts", badDirect)).toHaveLength(1);
    expect(scanSourceText("hooks/badDirect.ts", badDirect)[0].rule).toBe(
      "settimeout-zero-nav-rollback",
    );
    expect(scanSourceText("hooks/badPromise.ts", badPromise)).toHaveLength(1);
    expect(scanSourceText("hooks/badPromise.ts", badPromise)[0].rule).toBe(
      "settimeout-zero-nav-rollback",
    );
    expect(scanSourceText("hooks/goodTimer.ts", goodTimer)).toEqual([]);
  });
});
