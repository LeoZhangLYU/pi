import type { BoundaryEvidence } from "@p2/app/v1/server";

export function evaluateBoundary(evidence: BoundaryEvidence | undefined): {
	mode: "observe" | "protected";
	reasons: string[];
} {
	if (!evidence) return { mode: "observe", reasons: ["no-isolated-executor"] };
	const checks = ["independentKernel", "privateWorkspace", "hostFilesDenied", "toolsRestricted", "online"] as const;
	const reasons = checks.filter((key) => evidence[key] !== true);
	return { mode: reasons.length ? "observe" : "protected", reasons };
}
