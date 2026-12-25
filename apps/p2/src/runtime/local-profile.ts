export type BusinessProfile = {
	readonly epoch: string;
	readonly roots: readonly string[];
	readonly rootIds: readonly string[];
	readonly daemon: string;
	readonly network: "none";
};

export type LocalProfile = {
	readonly control: string;
	readonly data: string;
	readonly app: string;
	readonly epoch: string;
	readonly web: boolean;
	readonly business: BusinessProfile;
	readonly stats: {
		readonly backend: "single-process";
		readonly memory: number;
		readonly cpuSeconds: number;
		readonly scratch: number;
		readonly timeoutMs: number;
	};
};

export type LocalGate =
	| { kind: "off" }
	| { kind: "observe"; reasons: string[] }
	| { kind: "local"; epoch: string; active: boolean; web: boolean; profile: LocalProfile };

export type LocalAdmission = {
	readonly lost: AbortSignal;
	readonly business?: BusinessProfile;
	current(): LocalGate;
	check(): Promise<LocalGate>;
	invalidate(reason: string): Promise<void>;
	close(): Promise<void>;
};
