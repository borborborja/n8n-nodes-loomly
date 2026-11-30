import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';
import type { INodeExecutionData, INodeType, INodeTypeDescription, IPollFunctions } from 'n8n-workflow';
import { loomlyClient, positiveId } from './client';
import {
	customChannelPublishRequired,
	defaultEventTypes,
	eventOptions,
	isEventType,
	normalizeCustomChannelName,
	normalizeState,
	pollLoomly,
	sampleLoomly,
	serviceOptions,
	stateOptions,
} from './events';
import type { PollOptions } from './events';

const activePolls = new Set<string>();

function splitValues(value: unknown): string[] {
	if (typeof value !== 'string') throw new Error('Enter comma-separated values.');
	return value.split(/[,\n]/u).map((value) => value.trim()).filter(Boolean);
}

function boundedInteger(value: unknown, min: number, max: number, label: string): number {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
		throw new Error(`${label} must be a whole number between ${min} and ${max}.`);
	}
	return value;
}

function readOptions(context: IPollFunctions): PollOptions {
	const selectedEvents: unknown = context.getNodeParameter('eventTypes', defaultEventTypes);
	if (!Array.isArray(selectedEvents) || selectedEvents.length === 0 || !selectedEvents.every(isEventType)) {
		throw new Error('Select at least one valid Loomly event.');
	}
	const calendarIds = splitValues(context.getNodeParameter('calendarIds', '')).map((id) => positiveId(id, 'Calendar ID'));
	const labelRefs = splitValues(context.getNodeParameter('labelRefs', '')).map((value) => {
		const match = /^(\d+):(\d+)$/u.exec(value);
		if (!match) throw new Error('Enter label references in calendar_id:label_id format.');
		const calendarId = positiveId(match[1], 'Label calendar ID');
		if (!calendarIds.includes(calendarId)) throw new Error('Include every label calendar in Calendar IDs.');
		const labelId = positiveId(match[2], 'Label ID');
		return `${calendarId}:${labelId}`;
	});
	const getSelected = (key: string, values: readonly string[], label: string): string[] => {
		const selected = context.getNodeParameter(key, []);
		if (!Array.isArray(selected) || selected.some((value) => typeof value !== 'string' || !values.includes(value))) {
			throw new Error(`Select valid ${label}.`);
		}
		return selected as string[];
	};
	const states = stateOptions.map(({ value }) => value);
	const toStates = getSelected('toStates', [...states, 'pending'], 'destination states').map((state) => normalizeState(state) ?? state);
	const postStates = getSelected('postStates', [...states, 'pending'], 'post states').map((state) => normalizeState(state) ?? state);
	const services = getSelected('services', serviceOptions.map(({ value }) => value), 'social channels');
	const names = context.getNodeParameter('customChannelNames', '');
	if (typeof names !== 'string') throw new Error('Enter one custom channel name per line.');
	const customChannelMatch = context.getNodeParameter('customChannelMatch', 'exact');
	if (customChannelMatch !== 'exact' && customChannelMatch !== 'contains') throw new Error('Select a custom channel match mode.');
	return {
		eventTypes: selectedEvents,
		calendarIds,
		toStates,
		postStates,
		services,
		labelRefs,
		customChannelNames: names.split('\n').map(normalizeCustomChannelName).filter(Boolean),
		customChannelMatch,
		includePrivate: context.getNodeParameter('includePrivate', false) === true,
		includeImageUrls: context.getNodeParameter('includeImageUrls', false) === true,
		monthsBack: boundedInteger(context.getNodeParameter('monthsBack', 1), 0, 24, 'Previous Months'),
		monthsAhead: boundedInteger(context.getNodeParameter('monthsAhead', 1), 0, 12, 'Future Months'),
		maxPages: boundedInteger(context.getNodeParameter('maxPages', 20), 2, 100, 'Max Pages Per Month'),
		maxPosts: boundedInteger(context.getNodeParameter('maxPosts', 150), 1, 2000, 'Max Posts'),
		timezone: context.getTimezone(),
		credentialId: context.getNode().credentials?.loomlySessionApi?.id ?? undefined,
	};
}

export class LoomlyTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Loomly Trigger',
		name: 'loomlyTrigger',
		icon: 'file:loomly.svg',
		group: ['trigger'],
		version: 1,
		description: 'Starts a workflow from Loomly post history or when a scheduled Custom Channel is due',
		defaults: { name: 'Loomly Trigger' },
		polling: true,
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [{ name: 'loomlySessionApi', required: true }],
		properties: [
			{
				displayName: 'Events',
				name: 'eventTypes',
				type: 'multiOptions',
				options: [...eventOptions],
				default: defaultEventTypes,
				required: true,
				description: 'Events that start this workflow. The Custom Channel due event runs only in an active workflow.',
			},
			{
				displayName: 'Calendar IDs',
				name: 'calendarIds',
				type: 'string',
				default: '',
				placeholder: '123, 456',
				description: 'Comma-separated calendar IDs. Leave blank to scan all visible calendars.',
			},
			{
				displayName: 'Current Post States',
				name: 'postStates',
				type: 'multiOptions',
				options: stateOptions,
				default: [],
				description: 'Match any selected current post state',
			},
			{
				displayName: 'Destination States',
				name: 'toStates',
				type: 'multiOptions',
				options: stateOptions,
				default: [],
				description: 'Match state transitions into any selected state. Other events are unaffected.',
			},
			{
				displayName: 'Social Channels',
				name: 'services',
				type: 'multiOptions',
				options: serviceOptions,
				default: [],
				description: 'Match posts that use any selected channel',
			},
			{
				displayName: 'Label References',
				name: 'labelRefs',
				type: 'string',
				default: '',
				placeholder: '123:10, 456:20',
				description: 'Comma-separated calendar ID and label ID pairs. Each calendar must also be selected in Calendar IDs.',
			},
			{
				displayName: 'Custom Channel Names',
				name: 'customChannelNames',
				type: 'string',
				typeOptions: { rows: 3 },
				default: '',
				description: 'Match a post with the custom channel selected. Enter one name or fragment per line.',
			},
			{
				displayName: 'Custom Channel Match',
				name: 'customChannelMatch',
				type: 'options',
				options: [
					{ name: 'Contains', value: 'contains' },
					{ name: 'Exact', value: 'exact' },
				],
				default: 'exact',
			},
			{
				displayName: 'Include Private Comments',
				name: 'includePrivate',
				type: 'boolean',
				default: false,
				description: 'Whether to emit explicitly private internal comments. Comments with unknown visibility are always excluded.',
			},
			{
				displayName: 'Include Image URLs',
				name: 'includeImageUrls',
				type: 'boolean',
				default: false,
				displayOptions: { show: { eventTypes: [customChannelPublishRequired] } },
				description: 'Whether to include temporary image URLs in Custom Channel events',
			},
			{
				displayName: 'Previous Months',
				name: 'monthsBack',
				type: 'number',
				typeOptions: { minValue: 0, maxValue: 24, numberPrecision: 0 },
				default: 1,
				description: 'Number of earlier calendar months to scan in addition to the current month',
			},
			{
				displayName: 'Future Months',
				name: 'monthsAhead',
				type: 'number',
				typeOptions: { minValue: 0, maxValue: 12, numberPrecision: 0 },
				default: 1,
				description: 'Number of upcoming calendar months to scan in addition to the current month',
			},
			{
				displayName: 'Max Pages Per Month',
				name: 'maxPages',
				type: 'number',
				typeOptions: { minValue: 2, maxValue: 100, numberPrecision: 0 },
				default: 20,
				description: 'Maximum pages per calendar and month, including the final empty page',
			},
			{
				displayName: 'Max Posts',
				name: 'maxPosts',
				type: 'number',
				typeOptions: { minValue: 1, maxValue: 2000, numberPrecision: 0 },
				default: 150,
				description: 'Maximum posts inspected per poll. A poll that exceeds the limit keeps its previous checkpoint.',
			},
		],
	};

	async poll(this: IPollFunctions): Promise<INodeExecutionData[][] | null> {
		const manual = this.getMode() === 'manual';
		const key = `${this.getWorkflow().id}:${this.getNode().id}`;
		if (!manual && activePolls.has(key)) return null;
		if (!manual) activePolls.add(key);
		try {
			const deadline = Date.now() + this.getPollBudgetMs();
			const options = readOptions(this);
			const client = await loomlyClient(this, undefined, deadline);
			const events = manual
				? await sampleLoomly(client, options, undefined, deadline)
				: await pollLoomly(client, options, this.getWorkflowStaticData('node'), undefined, deadline);
			return events.length > 0 ? [events.map((json) => ({ json }))] : null;
		} catch (error) {
			throw new NodeOperationError(this.getNode(), error instanceof Error ? error.message : 'Loomly polling failed.');
		} finally {
			if (!manual) activePolls.delete(key);
		}
	}
}
