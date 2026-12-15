export declare const EXIT_ACTIONS: readonly string[];
export declare const RETAINED_PINS: readonly string[];
export declare function pinList(value: unknown, what?: string): string[];
export declare function pinConfig(input: {
  current?: string;
  reviewedLegacy?: string;
  approvedLegacy?: string;
  retained?: readonly string[];
}): { current: string; legacy: string[] };
export declare function checkDist(dir: string, pins: { current: string; legacy: string[] }): true;
export declare function deploymentDigest(d: Record<string, unknown>): string;
export declare function verifyLegacy(context: Record<string, unknown>, legacy: string[]): true;
