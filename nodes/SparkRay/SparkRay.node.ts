import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import type { RunContext } from './actions/common';
import { newRunContext } from './actions/common';
import { generate, getQuote } from './actions/media';
import {
	library,
	enhancePrompt,
	importFile,
	downloadTaskOutput,
	getBalance,
	getManyModels,
	getManyTasks,
	getModel,
	getTask,
	getUsage,
	messageModel,
	purgeTask,
	retryTask,
	uploadBinary,
} from './actions/resources';
import {
	chatProperties,
	fileProperties,
	inputProperties,
	modelListProperties,
	modelProperty,
	operationProperties,
	resourceProperty,
	spendProperties,
	taskListProperties,
	taskProperties,
	usageProperties,
} from './descriptions';
import { listSearch, loadOptions, resourceMapping } from './methods';
import { CREDENTIAL_NAME } from './shared/constants';

type Operation = (
	this: IExecuteFunctions,
	itemIndex: number,
	run: RunContext,
) => Promise<INodeExecutionData[]>;

const OPERATIONS: Record<string, Operation> = {
	'image:generate': generate,
	'video:generate': generate,
	'audio:generate': generate,
	'task:get': getTask,
	'task:getAll': getManyTasks,
	'task:retry': retryTask,
	'task:purge': purgeTask,
	'task:downloadOutput': downloadTaskOutput,
	'asset:getAll': library,
	'asset:get': library,
	'asset:delete': library,
	'asset:usage': library,
	'character:getAll': library,
	'character:get': library,
	'prompt:enhance': enhancePrompt,
	'file:import': importFile,
	'file:upload': uploadBinary,
	'model:getAll': getManyModels,
	'model:get': getModel,
	'model:getQuote': getQuote,
	'account:getBalance': getBalance,
	'account:getUsage': getUsage,
	'chat:message': messageModel,
};

const ERROR_CONTEXT_FIELDS = [
	'taskId',
	'httpStatus',
	'sparkrayCode',
	'errorCode',
	'errorType',
	'reason',
	'requestId',
	'spendRefusal',
	'state',
	'settled',
	'cost',
] as const;

/** The output item of a failed item under Continue On Fail: the message and every identifier. */
export function failedItemJson(error: unknown): IDataObject {
	const context = ((error as NodeApiError)?.context ?? {}) as IDataObject;
	const json: IDataObject = {
		error: error instanceof Error ? error.message : String(error),
		description: (error as NodeApiError)?.description ?? null,
		taskId: (context.taskId as string) ?? null,
	};
	for (const field of ERROR_CONTEXT_FIELDS) {
		const value = context[field];
		if (value !== undefined && value !== null && value !== '' && json[field] === undefined) {
			json[field] = value;
		}
	}
	return json;
}

export class SparkRay implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'SparkRay',
		name: 'sparkRay',
		icon: { light: 'file:sparkray.svg', dark: 'file:sparkray.dark.svg' },
		group: ['transform'],
		version: [1],
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description:
			'Generate images, video and audio and chat with AI models through SparkRay (sparkray.ai)',
		defaults: {
			name: 'SparkRay',
		},
		usableAsTool: true,
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: CREDENTIAL_NAME,
				required: true,
			},
		],
		properties: [
			resourceProperty,
			...operationProperties,
			modelProperty,
			...inputProperties,
			...spendProperties,
			...taskProperties,
			...taskListProperties,
			...fileProperties,
			...modelListProperties,
			...chatProperties,
			...usageProperties,
		],
	};

	methods = { listSearch, loadOptions, resourceMapping };

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];
		const run = newRunContext();

		for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
			try {
				const resource = this.getNodeParameter('resource', itemIndex) as string;
				const operation = this.getNodeParameter('operation', itemIndex) as string;
				const handler = OPERATIONS[`${resource}:${operation}`];
				if (!handler) {
					throw new NodeOperationError(
						this.getNode(),
						`The operation "${operation}" is not supported for "${resource}"`,
						{ itemIndex },
					);
				}
				const results = await handler.call(this, itemIndex, run);
				for (const result of results) {
					returnData.push({ ...result, pairedItem: { item: itemIndex } });
				}
			} catch (error) {
				if (this.continueOnFail()) {
					returnData.push({
						json: failedItemJson(error),
						pairedItem: { item: itemIndex },
					});
					continue;
				}
				if (error instanceof NodeApiError) {
					error.context.itemIndex = itemIndex;
					// Re-wrapping a NodeApiError hands back the same instance, context included.
					throw new NodeApiError(this.getNode(), error as unknown as JsonObject, { itemIndex });
				}
				if (error instanceof NodeOperationError) {
					error.context.itemIndex = itemIndex;
					throw new NodeOperationError(this.getNode(), error, { itemIndex });
				}
				throw new NodeOperationError(this.getNode(), error as Error, { itemIndex });
			}
		}

		return [returnData];
	}
}
