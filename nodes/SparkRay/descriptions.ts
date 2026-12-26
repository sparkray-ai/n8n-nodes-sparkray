import type { INodeProperties } from 'n8n-workflow';

import {
	DEFAULT_CONCURRENCY,
	DEFAULT_MAX_COST_USD,
	MAX_CONCURRENCY,
	MIN_CONCURRENCY,
} from './shared/constants';

const MEDIA_RESOURCES = ['image', 'video', 'audio'];

const TASK_STATE_OPTIONS = [
	{ name: 'Canceled', value: 'canceled' },
	{ name: 'Expired', value: 'expired' },
	{ name: 'Failed', value: 'failed' },
	{ name: 'Queued', value: 'queued' },
	{ name: 'Running', value: 'running' },
	{ name: 'Succeeded', value: 'succeeded' },
];

const showForGenerate = { resource: MEDIA_RESOURCES, operation: ['generate'] };
/** Paid operations that run the spend guard. */
const showForPaid = { resource: [...MEDIA_RESOURCES, 'task'], operation: ['generate', 'retry'] };
/** Generate, plus Model > Get Quote, which prices the same input without running it. */
const showForInput = {
	resource: [...MEDIA_RESOURCES, 'model'],
	operation: ['generate', 'getQuote'],
};

export const resourceProperty: INodeProperties = {
	displayName: 'Resource',
	name: 'resource',
	type: 'options',
	noDataExpression: true,
	options: [
		{ name: 'Account', value: 'account' },
		{ name: 'Asset', value: 'asset' },
		{ name: 'Audio', value: 'audio' },
		{ name: 'Character (Cast)', value: 'character' },
		{ name: 'Chat', value: 'chat' },
		{ name: 'File', value: 'file' },
		{ name: 'Image', value: 'image' },
		{ name: 'Model', value: 'model' },
		{ name: 'Prompt', value: 'prompt' },
		{ name: 'Task', value: 'task' },
		{ name: 'Video', value: 'video' },
	],
	default: 'image',
};

const generateOperation = (resource: string, noun: string): INodeProperties => ({
	displayName: 'Operation',
	name: 'operation',
	type: 'options',
	noDataExpression: true,
	displayOptions: { show: { resource: [resource] } },
	options: [
		{
			name: 'Generate',
			value: 'generate',
			description: `Generate ${noun} with a model, after checking its price`,
			action: `Generate ${noun}`,
		},
	],
	default: 'generate',
});

export const operationProperties: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['account'] } },
		options: [
			{
				name: 'Get Balance',
				value: 'getBalance',
				description: 'Get the available and held balance in US dollars',
				action: 'Get the account balance',
			},
			{
				name: 'Get Usage',
				value: 'getUsage',
				description: 'Get calls and spend of this API key by day, model and origin',
				action: 'Get API key usage',
			},
		],
		default: 'getBalance',
	},
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['asset'] } },
		options: [
			{
				name: 'Delete',
				value: 'delete',
				description: 'Permanently delete a saved asset',
				action: 'Delete an asset',
			},
			{
				name: 'Get',
				value: 'get',
				description: 'Read one library record and its stable references',
				action: 'Get a library record',
			},
			{
				name: 'Get Many',
				value: 'getAll',
				description: 'List library records, one per output item',
				action: 'Get many library records',
			},
			{
				name: 'Get Usage',
				value: 'usage',
				description: 'Check file counts, storage used and library limits',
				action: 'Get asset storage usage',
			},
		],
		default: 'getAll',
	},
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['character'] } },
		options: [
			{
				name: 'Get',
				value: 'get',
				description: 'Read one library record and its stable references',
				action: 'Get a library record',
			},
			{
				name: 'Get Many',
				value: 'getAll',
				description: 'List library records, one per output item',
				action: 'Get many library records',
			},
		],
		default: 'getAll',
	},
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['prompt'] } },
		options: [
			{
				name: 'Enhance',
				value: 'enhance',
				description: 'Rewrite a prompt for a separate USD charge',
				action: 'Enhance a prompt',
			},
		],
		default: 'enhance',
	},
	generateOperation('audio', 'audio'),
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['chat'] } },
		options: [
			{
				name: 'Message a Model',
				value: 'message',
				description: 'Send a prompt to a text model and get its answer',
				action: 'Message a model',
			},
		],
		default: 'message',
	},
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['file'] } },
		options: [
			{
				name: 'Import URL',
				value: 'import',
				description: 'Import remote media or LoRA weights for temporary use',
				action: 'Import a file from a URL',
			},
			{
				name: 'Upload',
				value: 'upload',
				description: 'Upload a binary file and get a sparkray:// URI to use as model input',
				action: 'Upload a file',
			},
		],
		default: 'upload',
	},
	generateOperation('image', 'an image'),
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['model'] } },
		options: [
			{
				name: 'Get',
				value: 'get',
				description: 'Get a model with its input schema, examples and prices',
				action: 'Get a model',
			},
			{
				name: 'Get Many',
				value: 'getAll',
				description: 'Get many models from the catalogue',
				action: 'Get many models',
			},
			{
				name: 'Get Quote',
				value: 'getQuote',
				description:
					'Get the amount a request would reserve, without running it or reserving anything',
				action: 'Get a price quote',
			},
		],
		default: 'getAll',
	},
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['task'] } },
		options: [
			{
				name: 'Delete Content',
				value: 'purge',
				description:
					"Permanently delete a finished task's input and output files. Billing records stay. This does not cancel a task.",
				action: 'Delete the content of a task',
			},
			{
				name: 'Download Output',
				value: 'downloadOutput',
				description: 'Download the output files of a succeeded task as binary data',
				action: 'Download the output of a task',
			},
			{
				name: 'Get',
				value: 'get',
				description: 'Get a task, optionally waiting for it and downloading its files',
				action: 'Get a task',
			},
			{
				name: 'Get Many',
				value: 'getAll',
				description: 'Get many tasks created by this API key, newest first',
				action: 'Get many tasks',
			},
			{
				name: 'Retry',
				value: 'retry',
				description:
					"Create a new paid task from a task's stored request, after checking its price",
				action: 'Retry a task',
			},
		],
		default: 'get',
	},
	generateOperation('video', 'a video'),
];

export const modelProperty: INodeProperties = {
	displayName: 'Model',
	name: 'model',
	type: 'resourceLocator',
	default: { mode: 'list', value: '' },
	required: true,
	description:
		'The model to use. The list shows the models of the selected resource with their starting price.',
	displayOptions: {
		show: {
			resource: [...MEDIA_RESOURCES, 'chat', 'model'],
			operation: ['generate', 'message', 'get', 'getQuote'],
		},
	},
	modes: [
		{
			displayName: 'From List',
			name: 'list',
			type: 'list',
			typeOptions: {
				searchListMethod: 'searchModels',
				searchable: true,
			},
		},
		{
			displayName: 'ID',
			name: 'id',
			type: 'string',
			placeholder: 'e.g. alibaba/z-image-turbo/text-to-image',
			validation: [
				{
					type: 'regex',
					properties: {
						regex: '^[A-Za-z0-9][A-Za-z0-9._-]*(/[A-Za-z0-9][A-Za-z0-9._-]*){1,4}$',
						errorMessage: 'Use a model ID such as alibaba/z-image-turbo/text-to-image',
					},
				},
			],
		},
	],
};

export const inputProperties: INodeProperties[] = [
	{
		displayName: 'Prompt',
		name: 'prompt',
		type: 'string',
		typeOptions: { rows: 4 },
		default: '',
		placeholder: 'e.g. A lighthouse on a cliff at dusk, cinematic light',
		description:
			"The model's main text input: the prompt for most models, the text to speak for speech models. Leave it empty for models that take none, such as upscalers.",
		displayOptions: { show: showForInput },
	},
	{
		displayName: 'Media Inputs',
		name: 'mediaInputs',
		type: 'fixedCollection',
		placeholder: 'Add Media Input',
		typeOptions: { multipleValues: true },
		default: {},
		description:
			'Images, videos or audio the model reads. Binary files are uploaded to SparkRay automatically. Add several inputs with the same field for list fields such as reference images.',
		displayOptions: { show: showForInput },
		options: [
			{
				displayName: 'Input',
				name: 'input',
				values: [
					{
						displayName: 'Field Name or ID',
						name: 'field',
						type: 'options',
						typeOptions: {
							loadOptionsMethod: 'getMediaFields',
							loadOptionsDependsOn: ['model.value'],
						},
						default: '',
						description:
							'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>',
					},
					{
						displayName: 'Source',
						name: 'source',
						type: 'options',
						options: [
							{
								name: 'Binary File',
								value: 'binary',
								description: 'A binary field of the incoming item',
							},
							{ name: 'URL', value: 'url', description: 'A public link or a sparkray:// URI' },
						],
						default: 'binary',
					},
					{
						displayName: 'Input Binary Field',
						name: 'binaryProperty',
						type: 'string',
						default: 'data',
						hint: 'The name of the input binary field containing the file',
						displayOptions: { show: { source: ['binary'] } },
					},
					{
						displayName: 'URL',
						name: 'url',
						type: 'string',
						default: '',
						placeholder: 'e.g. https://example.com/photo.jpg',
						description: 'A public https:// link, or a sparkray:// URI from File > Upload',
						displayOptions: { show: { source: ['url'] } },
					},
				],
			},
		],
	},
	{
		displayName: 'Model Parameters',
		name: 'modelParameters',
		type: 'resourceMapper',
		noDataExpression: true,
		default: { mappingMode: 'defineBelow', value: null },
		description:
			"The selected model's other parameters, generated from its schema. Fields left empty are not sent, so the model uses its own default.",
		displayOptions: { show: showForInput },
		typeOptions: {
			loadOptionsDependsOn: ['model.value'],
			resourceMapper: {
				resourceMapperMethod: 'getModelParameters',
				mode: 'add',
				valuesLabel: 'Parameters',
				fieldWords: { singular: 'parameter', plural: 'parameters' },
				addAllFields: true,
				supportAutoMap: false,
				multiKeyMatch: false,
				hideNoDataError: true,
				refreshStaleSchemaOnOpen: true,
			},
		},
	},
	{
		displayName: 'Additional Parameters (JSON)',
		name: 'additionalParameters',
		type: 'json',
		default: '{}',
		description:
			"Extra input fields as a JSON object. They override the fields above. Every field is listed on the model's page and in Model > Get.",
		displayOptions: { show: showForInput },
	},
	{
		displayName: 'Options',
		name: 'generateOptions',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: { show: showForGenerate },
		options: [
			{
				displayName: 'Concurrency',
				name: 'concurrency',
				type: 'number',
				typeOptions: { minValue: MIN_CONCURRENCY, maxValue: MAX_CONCURRENCY },
				default: DEFAULT_CONCURRENCY,
				description:
					'Maximum number of input items processed at the same time (1 to 8). Output order always matches the input order.',
			},
			{
				displayName: 'Custom Idempotency Key',
				name: 'idempotencyKey',
				type: 'string',
				default: '',
				placeholder: 'e.g. {{ $json.orderId }}',
				description:
					'Leave empty to derive a key from the execution, node, item and request. Set a stable value per item (at most 255 characters) to make re-running a whole workflow return the tasks already created instead of creating new ones. A changed request needs a new key.',
			},
			{
				displayName: 'Download Output',
				name: 'downloadOutput',
				type: 'boolean',
				default: true,
				description:
					'Whether to download the result files into binary fields. Without it only the links are returned, and they expire after about 20 minutes.',
			},
			{
				displayName: 'Max Wait Time (Seconds)',
				name: 'maxWaitTime',
				type: 'number',
				typeOptions: { minValue: 0 },
				default: 0,
				description:
					"How long to wait for the result. 0 waits until the task's own deadline plus one minute. The task keeps running after the node stops waiting.",
			},
			{
				displayName: 'Put Output in Field',
				name: 'binaryPropertyName',
				type: 'string',
				default: 'data',
				hint: 'The name of the output binary field. More files go to data_1, data_2 and so on.',
			},
			{
				displayName: 'Wait for Completion',
				name: 'waitForCompletion',
				type: 'boolean',
				default: true,
				description:
					'Whether to wait for the result. When off, the node returns the task ID at once; fetch the result later with Task > Get.',
			},
			{
				displayName: 'Webhook URL',
				name: 'callbackUrl',
				type: 'string',
				default: '',
				placeholder: 'e.g. https://example.com/webhook',
				description:
					'Public HTTPS URL that SparkRay notifies when the task finishes, for example the URL of a SparkRay Trigger node. Usually combined with Wait for Completion turned off.',
			},
		],
	},
];

export const spendProperties: INodeProperties[] = [
	{
		displayName: 'Allow Any Price',
		name: 'allowAnyPrice',
		type: 'boolean',
		default: false,
		description:
			'Whether to run at whatever price SparkRay quotes, without a per-item limit. A usable quote is still required, and the task is still created with the quoted amount as its upper bound.',
		displayOptions: { show: showForPaid },
	},
	{
		displayName: 'Max Cost per Item (USD)',
		name: 'maxCost',
		type: 'number',
		required: true,
		typeOptions: { minValue: 0, numberPrecision: 4 },
		default: DEFAULT_MAX_COST_USD,
		description:
			'Every item is quoted before it runs. When the quote (its worst case, if the model reports one) is above this, or no usable quote comes back, the item stops with an error and nothing is created or charged. Must be above 0.',
		displayOptions: { show: { ...showForPaid, allowAnyPrice: [false] } },
	},
];

export const taskProperties: INodeProperties[] = [
	{
		displayName: 'Task ID',
		name: 'taskId',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'e.g. sr_0123456789abcdef',
		description: 'The ID returned when the task was created',
		displayOptions: {
			show: { resource: ['task'], operation: ['get', 'retry', 'purge', 'downloadOutput'] },
		},
	},
	{
		displayName: 'Options',
		name: 'taskOptions',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: { show: { resource: ['task'], operation: ['get', 'retry'] } },
		options: [
			{
				displayName: 'Concurrency',
				name: 'concurrency',
				type: 'number',
				typeOptions: { minValue: MIN_CONCURRENCY, maxValue: MAX_CONCURRENCY },
				default: DEFAULT_CONCURRENCY,
				description:
					'Maximum number of input items processed at the same time (1 to 8). Output order always matches the input order.',
			},
			{
				displayName: 'Custom Idempotency Key',
				name: 'idempotencyKey',
				type: 'string',
				default: '',
				description:
					'Leave empty to derive a key from the execution, node, item and request. At most 200 characters.',
				displayOptions: { show: { '/operation': ['retry'] } },
			},
			{
				displayName: 'Download Output',
				name: 'downloadOutput',
				type: 'boolean',
				default: true,
				description: 'Whether to download the files of a succeeded task into binary fields',
			},
			{
				displayName: 'Max Wait Time (Seconds)',
				name: 'maxWaitTime',
				type: 'number',
				typeOptions: { minValue: 0 },
				default: 0,
				description:
					"How long to wait when Wait for Completion is on. 0 waits until the task's own deadline plus one minute.",
			},
			{
				displayName: 'Put Output in Field',
				name: 'binaryPropertyName',
				type: 'string',
				default: 'data',
				hint: 'The name of the output binary field. More files go to data_1, data_2 and so on.',
			},
			{
				displayName: 'Wait for Completion',
				name: 'waitForCompletion',
				type: 'boolean',
				default: false,
				description:
					'Whether to wait until the task has finished instead of returning its current state',
			},
		],
	},
];

export const taskListProperties: INodeProperties[] = [
	{
		displayName: 'Return All',
		name: 'returnAll',
		type: 'boolean',
		default: false,
		description: 'Whether to return all results or only up to a given limit',
		displayOptions: { show: { resource: ['task', 'asset', 'character'], operation: ['getAll'] } },
	},
	{
		displayName: 'Limit',
		name: 'limit',
		type: 'number',
		typeOptions: { minValue: 1 },
		default: 50,
		description: 'Max number of results to return',
		displayOptions: {
			show: { resource: ['task', 'asset', 'character'], operation: ['getAll'], returnAll: [false] },
		},
	},
	{
		displayName: 'Filters',
		name: 'taskFilters',
		type: 'collection',
		placeholder: 'Add Filter',
		default: {},
		displayOptions: { show: { resource: ['task'], operation: ['getAll'] } },
		options: [
			{
				displayName: 'Created From',
				name: 'from',
				type: 'string',
				default: '',
				placeholder: 'e.g. 2026-12-01',
				description: 'Inclusive. An RFC 3339 time or a UTC date (YYYY-MM-DD).',
			},
			{
				displayName: 'Created Before',
				name: 'to',
				type: 'string',
				default: '',
				placeholder: 'e.g. 2026-12-31',
				description: 'Exclusive. An RFC 3339 time or a UTC date (YYYY-MM-DD).',
			},
			{
				displayName: 'Model IDs',
				name: 'model',
				type: 'string',
				default: '',
				placeholder: 'e.g. alibaba/z-image-turbo/text-to-image',
				description: 'Comma-separated model IDs',
			},
			{
				displayName: 'States',
				name: 'state',
				type: 'multiOptions',
				options: TASK_STATE_OPTIONS,
				default: [],
			},
		],
	},
	{
		displayName: 'Put Output in Field',
		name: 'outputBinaryPropertyName',
		type: 'string',
		default: 'data',
		hint: 'The name of the output binary field. More files go to data_1, data_2 and so on.',
		displayOptions: { show: { resource: ['task'], operation: ['downloadOutput'] } },
	},
];

export const usageProperties: INodeProperties[] = [
	{
		displayName: 'Filters',
		name: 'usageFilters',
		type: 'collection',
		placeholder: 'Add Filter',
		default: {},
		description: 'Without dates, the last 30 days (UTC) are returned',
		displayOptions: { show: { resource: ['account'], operation: ['getUsage'] } },
		options: [
			{
				displayName: 'From',
				name: 'from',
				type: 'string',
				default: '',
				placeholder: 'e.g. 2026-12-01',
				description: 'First UTC day (YYYY-MM-DD), inclusive',
			},
			{
				displayName: 'Model IDs',
				name: 'model',
				type: 'string',
				default: '',
				description: 'Comma-separated model IDs',
			},
			{
				displayName: 'Origin',
				name: 'origin',
				type: 'string',
				default: '',
				description: 'Only tasks with this origin, as reported in the origins list of the result',
			},
			{
				displayName: 'States',
				name: 'state',
				type: 'multiOptions',
				options: TASK_STATE_OPTIONS,
				default: [],
			},
			{
				displayName: 'To',
				name: 'to',
				type: 'string',
				default: '',
				placeholder: 'e.g. 2026-12-31',
				description: 'Last UTC day (YYYY-MM-DD), inclusive',
			},
		],
	},
];

const enhance = { show: { resource: ['prompt'], operation: ['enhance'] } };
export const fileProperties: INodeProperties[] = [
	{
		displayName: 'Asset Filters',
		name: 'assetFilters',
		type: 'collection',
		placeholder: 'Add Filter',
		default: {},
		displayOptions: { show: { resource: ['asset'], operation: ['getAll'] } },
		options: [
			{
				displayName: 'Favorite',
				name: 'favorite',
				type: 'boolean',
				default: true,
				description: 'Whether to list favorites. Omit this filter to include all files.',
			},
			{
				displayName: 'Kind',
				name: 'kind',
				type: 'options',
				options: [
					{ name: 'Audio', value: 'audio' },
					{ name: 'Image', value: 'image' },
					{ name: 'Video', value: 'video' },
				],
				default: 'image',
			},
			{ displayName: 'Model ID', name: 'model', type: 'string', default: '' },
			{
				displayName: 'Sort',
				name: 'sort',
				type: 'options',
				options: [
					{ name: 'Name', value: 'name' },
					{ name: 'Oldest', value: 'oldest' },
					{ name: 'Recent', value: 'recent' },
					{ name: 'Size', value: 'size' },
				],
				default: 'recent',
			},
			{
				displayName: 'Source',
				name: 'source',
				type: 'options',
				options: [
					{ name: 'Task Output', value: 'task_output' },
					{ name: 'Upload', value: 'upload' },
				],
				default: 'upload',
			},
			{ displayName: 'Tag', name: 'tag', type: 'string', default: '' },
		],
	},
	{
		displayName: 'File URL',
		name: 'fileUrl',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'https://example.com/image.png',
		description: 'Direct public HTTPS link to media or LoRA weights',
		displayOptions: { show: { resource: ['file'], operation: ['import'] } },
	},
	{
		displayName: 'Asset ID',
		name: 'assetId',
		type: 'string',
		required: true,
		default: '',
		description: 'Saved asset ID or sparkray://a/ reference',
		displayOptions: { show: { resource: ['asset'], operation: ['get', 'delete'] } },
	},
	{
		displayName: 'Character ID',
		name: 'entityId',
		type: 'string',
		required: true,
		default: '',
		displayOptions: { show: { resource: ['character'], operation: ['get'] } },
	},
	{
		displayName: 'Search',
		name: 'assetQuery',
		type: 'string',
		default: '',
		description: 'Filter saved assets by name, model or tag',
		displayOptions: { show: { resource: ['asset'], operation: ['getAll'] } },
	},
	{
		displayName: 'Prompt',
		name: 'enhancePrompt',
		type: 'string',
		typeOptions: { rows: 4 },
		required: true,
		default: '',
		displayOptions: enhance,
	},
	{
		displayName: 'Task Type',
		name: 'enhanceTask',
		type: 'options',
		options: [
			{ name: 'Character Animation', value: 'character-animation' },
			{ name: 'Chat', value: 'chat' },
			{ name: 'Image Edit', value: 'image-edit' },
			{ name: 'Image to Image', value: 'image-to-image' },
			{ name: 'Image to Video', value: 'image-to-video' },
			{ name: 'Reference to Video', value: 'reference-to-video' },
			{ name: 'Text to Image', value: 'text-to-image' },
			{ name: 'Text to Video', value: 'text-to-video' },
			{ name: 'Video Edit', value: 'video-edit' },
			{ name: 'Video Extend', value: 'video-extend' },
		],
		default: 'text-to-image',
		displayOptions: enhance,
	},
	{
		displayName: 'Enhancement Options',
		name: 'enhanceOptions',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: enhance,
		options: [
			{
				displayName: 'Approach',
				name: 'approach',
				type: 'options',
				options: [
					{ name: 'Balanced', value: 'balanced' },
					{ name: 'Expand', value: 'expand' },
					{ name: 'Polish', value: 'polish' },
					{ name: 'Structure', value: 'structure' },
					{ name: 'Tighten', value: 'tighten' },
				],
				default: 'balanced',
			},
			{ displayName: 'Direction', name: 'direction', type: 'string', default: '' },
			{
				displayName: 'Language',
				name: 'language',
				type: 'options',
				options: [
					{ name: 'English', value: 'en' },
					{ name: 'Same as Prompt', value: 'same' },
				],
				default: 'same',
			},
			{ displayName: 'Locale', name: 'locale', type: 'string', default: '', placeholder: 'en-US' },
			{
				displayName: 'Look',
				name: 'look',
				type: 'options',
				options: [
					{ name: '3D Render', value: '3d-render' },
					{ name: 'Anime', value: 'anime' },
					{ name: 'Cinematic', value: 'cinematic' },
					{ name: 'Illustration', value: 'illustration' },
					{ name: 'Photoreal', value: 'photoreal' },
					{ name: 'Product Shot', value: 'product-shot' },
				],
				default: 'cinematic',
			},
			{ displayName: 'Model ID', name: 'model', type: 'string', default: '' },
		],
	},
	{
		displayName: 'Approve Paid Rewrite',
		name: 'approveEnhance',
		type: 'boolean',
		default: false,
		description:
			'Whether to pay for this rewrite within the per-item limit. Generation is separate.',
		displayOptions: enhance,
	},
	{
		displayName: 'Max Cost per Item (USD)',
		name: 'enhanceMaxCost',
		type: 'number',
		required: true,
		typeOptions: { minValue: 0, numberPrecision: 6 },
		default: 0,
		description: 'Stop if the maximum USD reservation exceeds this limit or is unavailable',
		displayOptions: enhance,
	},

	{
		displayName: 'Input Binary Field',
		name: 'binaryPropertyName',
		type: 'string',
		required: true,
		default: 'data',
		hint: 'The name of the input binary field containing the file to upload',
		displayOptions: { show: { resource: ['file'], operation: ['upload'] } },
	},
	{
		displayName: 'Options',
		name: 'fileOptions',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: { show: { resource: ['file'], operation: ['upload'] } },
		options: [
			{
				displayName: 'Content Type',
				name: 'contentType',
				type: 'string',
				default: '',
				placeholder: 'e.g. image/png',
				description:
					'Overrides the MIME type of the binary. By default it comes from the binary data and its file name.',
			},
		],
	},
];

export const modelListProperties: INodeProperties[] = [
	{
		displayName: 'Modality',
		name: 'modality',
		type: 'options',
		options: [
			{ name: 'All', value: 'all' },
			{ name: 'Audio', value: 'audio' },
			{ name: 'Image', value: 'image' },
			{ name: 'Text', value: 'text' },
			{ name: 'Video', value: 'video' },
		],
		default: 'all',
		description: 'Only return models of this kind',
		displayOptions: { show: { resource: ['model'], operation: ['getAll'] } },
	},
	{
		displayName: 'Search',
		name: 'search',
		type: 'string',
		default: '',
		placeholder: 'e.g. seedance',
		description: 'Only return models whose name or ID contains this text',
		displayOptions: { show: { resource: ['model'], operation: ['getAll'] } },
	},
	{
		displayName: 'Return All',
		name: 'returnAll',
		type: 'boolean',
		default: false,
		description: 'Whether to return all results or only up to a given limit',
		displayOptions: { show: { resource: ['model'], operation: ['getAll'] } },
	},
	{
		displayName: 'Limit',
		name: 'limit',
		type: 'number',
		typeOptions: { minValue: 1 },
		default: 50,
		description: 'Max number of results to return',
		displayOptions: { show: { resource: ['model'], operation: ['getAll'], returnAll: [false] } },
	},
];

export const chatProperties: INodeProperties[] = [
	{
		displayName: 'Prompt',
		name: 'chatPrompt',
		type: 'string',
		typeOptions: { rows: 4 },
		required: true,
		default: '',
		placeholder: 'e.g. Write three taglines for a coffee shop',
		description: 'The user message to send',
		displayOptions: { show: { resource: ['chat'], operation: ['message'] } },
	},
	{
		displayName: 'Simplify',
		name: 'simplifyOutput',
		type: 'boolean',
		default: true,
		description: 'Whether to return a simplified version of the response instead of the raw data',
		displayOptions: { show: { resource: ['chat'], operation: ['message'] } },
	},
	{
		displayName: 'Options',
		name: 'chatOptions',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: { show: { resource: ['chat'], operation: ['message'] } },
		options: [
			{
				displayName: 'Additional Body Fields (JSON)',
				name: 'additionalBody',
				type: 'json',
				default: '{}',
				description:
					'Extra OpenAI-compatible request fields, such as "messages" for a whole conversation or "tools". They override the fields above.',
			},
			{
				displayName: 'JSON Output',
				name: 'jsonOutput',
				type: 'boolean',
				default: false,
				description: 'Whether to ask the model for a JSON object (only for models that support it)',
			},
			{
				displayName: 'Maximum Number of Tokens',
				name: 'maxTokens',
				type: 'number',
				typeOptions: { minValue: 1 },
				default: 1024,
				description: 'Upper bound on the length of the answer, reasoning included',
			},
			{
				displayName: 'Sampling Temperature',
				name: 'temperature',
				type: 'number',
				typeOptions: { minValue: 0, maxValue: 2, numberPrecision: 2 },
				default: 0.7,
				description:
					'Higher values give more varied answers. Models that do not support it ignore it.',
			},
			{
				displayName: 'System Message',
				name: 'systemMessage',
				type: 'string',
				typeOptions: { rows: 3 },
				default: '',
				description: 'Instructions for the model, sent before the prompt',
			},
		],
	},
];
