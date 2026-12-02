export interface AsyncStateViolation {
  file: string;
  line: number;
  rule: "nested-set-state-in-updater" | "render-phase-set-state" | "settimeout-zero-nav-rollback";
  symbol: string;
  message: string;
}

export interface StaleAllowlistEntry {
  key: string;
  allowedCount: number;
  actualCount: number;
}

export interface AuditWorkspaceResult {
  scannedFiles: number;
  allViolations: AsyncStateViolation[];
  unexpected: AsyncStateViolation[];
  staleAllowlist: StaleAllowlistEntry[];
}

export declare const WEB_ROOT: string;
export declare const SRC_ROOT: string;
export declare const LEGACY_ALLOWLIST: Map<string, number>;
export declare function scanSourceText(relPath: string, content: string): AsyncStateViolation[];
export declare function discoverTargetFiles(srcRoot?: string): string[];
export declare function violationKey(v: AsyncStateViolation): string;
export declare function auditWorkspace(
  srcRoot?: string,
  allowlist?: Map<string, number>,
): AuditWorkspaceResult;
