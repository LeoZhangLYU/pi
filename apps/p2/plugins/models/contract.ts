import { arr, bool, nul, num, obj, opt, type Static, str, union, unknown } from "@earendil-works/pi-schema";
import { defineRegistry, evolve, local, method, remote, serverHost, unsafe } from "@p2/app/v1";
import type { MobileSettings } from "@p2/app/v1/node";
import type { ResourceSnapshot, Resources } from "./resources.ts";

export type { ResourceSnapshot, Resources } from "./resources.ts";

export const ModelInfoSchema = obj({
	provider: str(),
	modelId: str(),
	name: str(),
	thinkingLevels: arr(str()),
	contextWindow: num(),
});
export type ModelInfo = Static<typeof ModelInfoSchema>;

export const ModelChoiceSchema = obj({
	provider: str({ minLength: 1 }),
	modelId: str({ minLength: 1 }),
	thinkingLevel: str({ minLength: 1 }),
});
export type ModelChoice = Static<typeof ModelChoiceSchema>;

export const ScopedModelSchema = obj({
	provider: str(),
	modelId: str(),
	thinkingLevel: opt(str()),
});
export const EnabledModelsSchema = arr(str({ minLength: 1, maxLength: 300 }), { maxItems: 500 });

/** Provider models for the picker and the default for new sessions (owner only). */
export const Models = remote("p2.models", {
	/** 2: `enabledModels`, `scopedModels` and `setEnabledModels` (pi's model scope for cycling). */
	version: 2,
	params: {},
	hostAddress: serverHost,
	variants: {
		owner: {
			state: {
				models: arr(ModelInfoSchema),
				/** Non-secret resource state for the faithful mobile picker and sign-in hint. */
				resources: unsafe<ResourceSnapshot>(unknown()),
				defaultModel: union([ModelChoiceSchema, nul()]),
				errors: arr(str()),
				/** settings.json `enabledModels` patterns (empty: no scope, cycling uses every model). */
				enabledModels: EnabledModelsSchema,
				/** The patterns resolved against `models`, in pattern order (plugins/models/scope.ts). */
				scopedModels: arr(ScopedModelSchema),
			},
			methods: {
				setDefault: method(ModelChoiceSchema),
				/** Saves the patterns to settings.json (an empty list removes the scope). */
				setEnabledModels: method(obj({ patterns: EnabledModelsSchema })),
			},
		},
	},
});

export const ModelSummarySchema = obj({
	models: arr(ModelInfoSchema),
	defaultModel: union([ModelChoiceSchema, nul()]),
	errors: arr(str()),
});

/**
 * The server's configuration resources (host-internal): `settings.json`, `models.json`, `auth.json`, watched and
 * hot-reloaded (p2's Resources). `summary` is what the model picker needs, `snapshot` everything without
 * secrets (settings, signed-in providers, login methods, errors). The observer itself, for plugins that change the
 * configuration (provider login), is `ModelResources`.
 */
export const ModelConfig = local("p2.model-config", {
	version: 2,
	params: {},
	members: {
		summary: ModelSummarySchema,
		snapshot: unsafe<ResourceSnapshot>(unknown()),
		setDefault: method(ModelChoiceSchema),
		setEnabledModels: method(obj({ patterns: EnabledModelsSchema })),
	},
});

/** The server's configuration observer (`ModelConfig` contributes it once open): read `.value?.resources` at each use. */
export const ModelResources = defineRegistry<
	{ readonly resources: Resources },
	{ readonly resources: Resources } | undefined
>("p2.model-resources", { version: 1 });

/** A custom provider's model, as models.json defines it. */
export const CustomProviderModelSchema = obj({
	id: str({ minLength: 1, maxLength: 300 }),
	name: opt(str({ minLength: 1, maxLength: 128 })),
	/** Whether the model thinks (models.json `reasoning`); undefined keeps the stored value. */
	reasoning: opt(bool()),
});

/** The provider compat fields the custom provider form manages. */
export const CustomProviderCompatSchema = obj({ allowEmptySignature: opt(bool()) });

/** A custom provider without its API key: never send a secret to the page. */
export const CustomProviderSchema = obj({
	id: str(),
	name: str(),
	baseUrl: str(),
	api: str(),
	compat: opt(CustomProviderCompatSchema),
	models: arr(CustomProviderModelSchema),
	/** An auth.json credential is stored for it. */
	storedKey: bool(),
	/** Its models.json entry carries an API key (literal, `$ENV` or `!command`). */
	configuredKey: bool(),
});
export type CustomProvider = Static<typeof CustomProviderSchema>;

/** What the custom provider form saves; the ID is immutable after creation. */
export const CustomProviderInputSchema = obj({
	id: str({ minLength: 1 }),
	name: opt(str({ minLength: 1, maxLength: 128 })),
	baseUrl: str({ minLength: 1 }),
	api: str({ minLength: 1 }),
	compat: opt(CustomProviderCompatSchema),
	models: arr(CustomProviderModelSchema, { minItems: 1, maxItems: 500 }),
});

/** Version 1, as released before the form edited compat and reasoning: models with only id and name. */
const CustomProviderModelSchemaV1 = obj({
	id: str({ minLength: 1, maxLength: 300 }),
	name: opt(str({ minLength: 1, maxLength: 128 })),
});
const CustomProviderSchemaV1 = obj({
	id: str(),
	name: str(),
	baseUrl: str(),
	api: str(),
	models: arr(CustomProviderModelSchemaV1),
	storedKey: bool(),
	configuredKey: bool(),
});
const CustomProviderInputSchemaV1 = obj({
	id: str({ minLength: 1 }),
	name: opt(str({ minLength: 1, maxLength: 128 })),
	baseUrl: str({ minLength: 1 }),
	api: str({ minLength: 1 }),
	models: arr(CustomProviderModelSchemaV1, { minItems: 1, maxItems: 500 }),
});
const CustomProvidersV1 = remote("p2.custom-providers", {
	version: 1,
	params: {},
	hostAddress: serverHost,
	variants: {
		owner: {
			state: { providers: arr(CustomProviderSchemaV1) },
			methods: {
				add: method(
					obj({
						provider: CustomProviderInputSchemaV1,
						apiKey: opt(str({ minLength: 1, maxLength: 10_000 })),
					}),
				),
				update: method(
					obj({
						provider: CustomProviderInputSchemaV1,
						apiKey: opt(str({ minLength: 1, maxLength: 10_000 })),
						clearKey: opt(bool()),
					}),
				),
				remove: method(obj({ id: str({ minLength: 1 }) })),
				/** Best effort: the models an endpoint lists, using `apiKey` for this request only. */
				discover: method(
					obj({
						baseUrl: str({ minLength: 1 }),
						api: str({ minLength: 1 }),
						apiKey: opt(str({ maxLength: 10_000 })),
					}),
					obj({ models: arr(CustomProviderModelSchemaV1) }),
				),
			},
		},
	},
});

/**
 * models.json's custom providers, added, edited and removed from the Providers sheet (the owner only). 2: the
 * form's `compat.allowEmptySignature` and each model's `reasoning`. The provider still serves 1 (its `accepts`).
 */
export const CustomProviders = evolve(CustomProvidersV1, (e) =>
	e
		.state("owner", "providers", arr(CustomProviderSchema))
		.args("add", obj({ provider: CustomProviderInputSchema, apiKey: opt(str({ minLength: 1, maxLength: 10_000 })) }))
		.args(
			"update",
			obj({
				provider: CustomProviderInputSchema,
				apiKey: opt(str({ minLength: 1, maxLength: 10_000 })),
				clearKey: opt(bool()),
			}),
		)
		.result("discover", obj({ models: arr(CustomProviderModelSchema) })),
);

/** The worker's own configuration observer (host-internal): its current, valid `settings.json`, hot-reloaded. */
export const WorkerModels = local("p2.worker-models", {
	version: 1,
	params: {},
	members: { settings: unsafe<MobileSettings>(unknown()) },
});
