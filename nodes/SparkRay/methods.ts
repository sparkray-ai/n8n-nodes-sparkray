import type {
	IDataObject,
	ILoadOptionsFunctions,
	INodeListSearchItems,
	INodeListSearchResult,
	INodePropertyOptions,
	JsonObject,
	ResourceMapperFields,
} from 'n8n-workflow';
import { NodeApiError } from 'n8n-workflow';

import { MODALITY_BY_RESOURCE } from './shared/constants';
import { formatUsd } from './shared/quote';
import type { ModelSchema } from './shared/schema';
import { mapperFields, mediaFields, promptFieldOf } from './shared/schema';
import { getCatalogCached, getModelDetailCached } from './transport/api';

const UNIT_LABELS: Record<string, string> = {
	per_image: '/image',
	per_second: '/s',
	per_minute: '/min',
	per_request: '/request',
	per_video: '/video',
	per_1k_tokens: '/1K tokens',
	per_1k_characters: '/1K chars',
};

function unitLabel(unit: unknown): string {
	if (typeof unit !== 'string' || !unit) {
		return '';
	}
	return UNIT_LABELS[unit] ?? ` ${unit.replace(/^per_/, 'per ').replace(/_/g, ' ')}`;
}

/** "from $0.012/image" for the model picker. */
export function startingPriceText(model: IDataObject): string {
	const price = model.startingPrice as IDataObject | undefined;
	if (!price || price.price === undefined) {
		return '';
	}
	return `from ${formatUsd(price.price)}${unitLabel(price.unit)}`;
}

function modelPage(model: IDataObject): string | undefined {
	const slug = model.familyPageSlug;
	return typeof slug === 'string' && slug ? `https://sparkray.ai/models/${slug}` : undefined;
}

function matches(model: IDataObject, needle: string): boolean {
	if (!needle) {
		return true;
	}
	const haystack = [model.model, model.displayName, model.familyDisplayName, model.provider]
		.filter((value) => typeof value === 'string')
		.join(' ')
		.toLowerCase();
	return needle
		.toLowerCase()
		.split(/\s+/)
		.filter(Boolean)
		.every((word) => haystack.includes(word));
}

function currentModelId(context: ILoadOptionsFunctions): string {
	const value = context.getCurrentNodeParameter('model', { extractValue: true });
	return typeof value === 'string' ? value.trim() : '';
}

/**
 * The selected model's input schema, or undefined while no valid model is chosen. Lookups run
 * while the user is still typing a model ID, so a miss is not an error worth showing.
 */
async function currentSchema(context: ILoadOptionsFunctions): Promise<ModelSchema | undefined> {
	const modelId = currentModelId(context);
	if (!modelId) {
		return undefined;
	}
	try {
		const data = await getModelDetailCached.call(context, modelId, { retry: 'none' });
		return data.inputSchema as ModelSchema | undefined;
	} catch (error) {
		const status = Number((error as NodeApiError)?.context?.httpStatus ?? 0);
		if (status === 404 || status === 400) {
			return undefined;
		}
		throw new NodeApiError(context.getNode(), error as unknown as JsonObject);
	}
}

export const listSearch = {
	/** Models of the selected resource's modality, searchable by name, ID or maker. */
	async searchModels(this: ILoadOptionsFunctions, filter?: string): Promise<INodeListSearchResult> {
		const resource = String(this.getCurrentNodeParameter('resource') ?? '');
		const modality = MODALITY_BY_RESOURCE[resource];
		// Cached for 5 minutes per credential scope so search keystrokes filter locally.
		const data = await getCatalogCached.call(this, modality ? { modality } : {});
		const items = Array.isArray(data.items) ? (data.items as IDataObject[]) : [];
		const needle = (filter ?? '').trim();
		const results: INodeListSearchItems[] = items
			.filter((model) => model && model.enabled !== false && typeof model.model === 'string')
			.filter((model) => matches(model, needle))
			.map((model) => {
				const id = model.model as string;
				const price = startingPriceText(model);
				// The list only shows names, so the starting price goes into the name.
				const name = String(model.displayName || id);
				const item: INodeListSearchItems = {
					name: price ? `${name} (${price})` : name,
					value: id,
					description: id,
				};
				const url = modelPage(model);
				if (url) {
					item.url = url;
				}
				return item;
			});
		return { results };
	},
};

export const loadOptions = {
	/** The selected model's file inputs, for the Media Inputs "Field" list. */
	async getMediaFields(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
		const schema = await currentSchema(this);
		return mediaFields(schema).map((field) => {
			const kind = field.multiple ? `${field.kind} list` : field.kind;
			const required = field.required ? ', required' : '';
			return {
				name: `${field.label} (${kind}${required})`,
				value: field.name,
				description: field.description || field.name,
			};
		});
	},
};

export const resourceMapping = {
	/** Every other parameter of the selected model, as a form generated from its schema. */
	async getModelParameters(this: ILoadOptionsFunctions): Promise<ResourceMapperFields> {
		const schema = await currentSchema(this);
		if (!schema) {
			return {
				fields: [],
				emptyFieldsNotice: 'Choose an existing model to see its parameters',
			};
		}
		const promptField = promptFieldOf(schema);
		const fields = mapperFields(schema, promptField ? [promptField] : []);
		return {
			fields,
			emptyFieldsNotice: 'This model has no parameters besides the prompt and media inputs',
		};
	},
};
