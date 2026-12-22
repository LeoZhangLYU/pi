import { Component, type ReactNode } from "react";
import { Slots, useRegistry } from "../runtime/web.tsx";

class SlotBoundary extends Component<{ children: ReactNode }> {
	override state = { failed: false };
	static getDerivedStateFromError() {
		return { failed: true };
	}
	override render() {
		return this.state.failed ? null : this.props.children;
	}
}

export function PluginSlots({ prefix }: { prefix: string }) {
	const slots = useRegistry(Slots);
	return [...slots]
		.filter(([key]) => key.startsWith(`${prefix}:`))
		.map(([key, Entry]) => (
			<SlotBoundary key={key}>
				<Entry />
			</SlotBoundary>
		));
}
