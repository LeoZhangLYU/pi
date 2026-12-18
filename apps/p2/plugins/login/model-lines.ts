import type { CustomProviderModel } from "../models/custom-providers.ts";

export function modelsText(models: readonly CustomProviderModel[], current = ""): string {
	const edits = new Map(parseModels(current).map((model) => [model.id, model]));
	const escapeField = (value: string) => value.replace(/[\\=|]/g, "\\$&");
	return models
		.map((model) => {
			const { id, name, reasoning } = edits.get(model.id) ?? model;
			const label = name ? `${escapeField(id)} = ${escapeField(name)}` : escapeField(id);
			return reasoning ? `${label} | reasoning` : label;
		})
		.join("\n");
}

export function parseModels(text: string): CustomProviderModel[] {
	const models: CustomProviderModel[] = [];
	const seen = new Set<string>();
	for (const line of text.split("\n")) {
		let id = "";
		let name = "";
		let label = false;
		let reasoning = false;
		for (let i = 0; i < line.length; i++) {
			let char = line[i]!;
			if (char === "\\" && /[\\=|]/.test(line[i + 1] ?? "")) char = line[++i]!;
			else if (char === "=" && !label) {
				label = true;
				continue;
			} else if (char === "|" && /^\s*reasoning\s*$/i.test(line.slice(i + 1))) {
				reasoning = true;
				break;
			}
			if (label) name += char;
			else id += char;
		}
		id = id.trim();
		name = name.trim();
		if (!id || seen.has(id)) continue;
		seen.add(id);
		models.push({ id, ...(name && name !== id ? { name } : {}), reasoning });
	}
	return models;
}
