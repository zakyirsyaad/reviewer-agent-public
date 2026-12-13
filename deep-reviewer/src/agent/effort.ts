// How far the agent looks. These are starting points, tuned on the benchmark's tuning set.

export type Effort = "low" | "medium" | "high" | "max";

export interface EffortLevel {
  /** Tool calls each verifier may make before it must give its verdict. */
  verifyToolCalls: number;
  /** Whether unconfirmed findings are reported. */
  reportPlausible: boolean;
}

export const EFFORT: Record<Effort, EffortLevel> = {
  low: { verifyToolCalls: 4, reportPlausible: false },
  medium: { verifyToolCalls: 6, reportPlausible: false },
  high: { verifyToolCalls: 8, reportPlausible: true },
  max: { verifyToolCalls: 12, reportPlausible: true },
};
